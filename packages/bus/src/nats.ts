/**
 * The bus on NATS JetStream. One stream is a work queue: a message stays until the one consumer of its kind confirms
 * it, even while that consumer does not exist, so an accepted record is never dropped for lack of a listener. Each
 * store is a durable consumer that takes its own kinds, which no other consumer takes, in batches. What a consumer gives up on goes to a
 * second stream.
 */
import {
  AckPolicy,
  DeliverPolicy,
  DiscardPolicy,
  type JetStreamClient,
  type JetStreamManager,
  type JsMsg,
  jetstream,
  jetstreamManager,
  type MsgRequest,
  RetentionPolicy,
} from "@nats-io/jetstream";
import { connect, headers, type NatsConnection, nanos } from "@nats-io/transport-node";
import type { ConsumerStatus } from "@tracepatrol/kernel";
import { decodeEnvelope, type Envelope, encodeEnvelope, messageId, subjectOf } from "./envelope";

/** What each consumer takes. */
export const CONSUMERS = {
  telemetry: ["span", "log", "evaluation", "metric"],
  memory: ["memory"],
} as const;
export type ConsumerId = keyof typeof CONSUMERS;

export type Delivery = {
  envelope: Envelope;
  attempt: number;
  ack(): Promise<void>;
  retry(delaySeconds: number): void;
  /** Sets the message aside for good. The reason is a label, never text of the record. */
  dead(reason: string): Promise<void>;
};
export type { ConsumerStatus } from "@tracepatrol/kernel";
export type DeadLetter = {
  id: string;
  consumer: string;
  reason: string;
  scope: string;
  at: string;
};

export interface Bus {
  /** The consumers that should exist. */
  consumers(): ConsumerId[];
  /**
   * Resolves only when every message is confirmed as stored. Once the signal fires no further group is sent:
   * whoever asked has already been told to try again.
   */
  publish(envelopes: readonly Envelope[], signal?: AbortSignal): Promise<void>;
  /** Hands over batches of at most `size`, closed after `waitMs`, until the signal aborts. */
  consume(
    id: ConsumerId,
    batch: { size: number; waitMs: number },
    handle: (batch: Delivery[]) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void>;
  status(): Promise<ConsumerStatus[]>;
  deadLetters(): Promise<DeadLetter[]>;
  /** Delivers a dead letter again, only to the consumer that gave up on it. */
  replay(id: string): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export type BusOptions = {
  url: string;
  user: string;
  password: string;
  /** Isolates streams and subjects, for tests. */
  prefix?: string;
  maxAgeSeconds?: number;
  /** How long a delivery may stay unconfirmed and unannounced before it is handed out again. */
  ackWaitMs?: number;
  maxBytes?: number;
};

const DAY = 86_400;
const IN_FLIGHT = 256;
const MAX_UNCONFIRMED = 2000;
const ACK_WAIT_MS = 120_000;
const DEAD_LISTED = 100;

class NatsBus implements Bus {
  private readonly stream: string;
  private readonly deadStream: string;
  private readonly root: string;

  constructor(
    private readonly nc: NatsConnection,
    private readonly js: JetStreamClient,
    private readonly jsm: JetStreamManager,
    private readonly options: BusOptions,
  ) {
    const prefix = options.prefix ?? "";
    this.stream = prefix ? `${prefix}_TELEMETRY` : "TELEMETRY";
    this.deadStream = prefix ? `${prefix}_DEAD` : "DEAD";
    this.root = prefix ? `${prefix}.` : "";
  }

  consumers(): ConsumerId[] {
    return Object.keys(CONSUMERS) as ConsumerId[];
  }

  /** Streams and consumers; safe to run again. */
  async setUp(): Promise<void> {
    const streams = [
      {
        name: this.stream,
        subjects: [`${this.root}telemetry.>`, `${this.root}replay.>`],
        retention: RetentionPolicy.Workqueue,
        discard: DiscardPolicy.New,
        max_age: nanos((this.options.maxAgeSeconds ?? 3 * DAY) * 1000),
        max_bytes: this.options.maxBytes ?? 2 * 1024 ** 3,
      },
      {
        name: this.deadStream,
        subjects: [`${this.root}dead.>`],
        retention: RetentionPolicy.Limits,
        discard: DiscardPolicy.Old,
        max_age: nanos(30 * DAY * 1000),
        max_bytes: Math.min(512 * 1024 ** 2, this.options.maxBytes ?? 2 ** 40),
      },
    ];
    for (const config of streams) {
      const exists = await this.jsm.streams.info(config.name).then(
        () => true,
        () => false,
      );
      if (!exists) await this.jsm.streams.add(config);
    }
    await this.ensureConsumers();
  }

  /** Creates what is missing. In a work queue a new consumer gets everything still waiting for it. */
  private async ensureConsumers(): Promise<void> {
    const existing = await this.consumerNames();
    for (const id of this.consumers()) {
      const kinds: readonly string[] = CONSUMERS[id];
      const filter_subjects = [...kinds.map((kind) => `${this.root}telemetry.${kind}.*`), `${this.root}replay.${id}.>`];
      if (existing.includes(id)) await this.jsm.consumers.update(this.stream, id, { filter_subjects });
      else
        await this.jsm.consumers.add(this.stream, {
          durable_name: id,
          ack_policy: AckPolicy.Explicit,
          deliver_policy: DeliverPolicy.All,
          max_ack_pending: MAX_UNCONFIRMED,
          max_deliver: -1,
          ack_wait: nanos(this.options.ackWaitMs ?? ACK_WAIT_MS),
          filter_subjects,
        });
    }
  }

  private async consumerNames(): Promise<string[]> {
    const names: string[] = [];
    for await (const info of this.jsm.consumers.list(this.stream)) names.push(info.name);
    return names;
  }

  private message(envelope: Envelope) {
    const data = encodeEnvelope(envelope);
    const msgID = messageId(envelope.record);
    return {
      subject: `${this.root}${subjectOf(envelope.record)}`,
      data,
      msgID,
    };
  }

  async publish(envelopes: readonly Envelope[], signal?: AbortSignal): Promise<void> {
    try {
      const messages = envelopes.map((envelope) => this.message(envelope));
      for (let start = 0; start < messages.length; start += IN_FLIGHT) {
        signal?.throwIfAborted();
        await Promise.all(
          messages
            .slice(start, start + IN_FLIGHT)
            .map(({ subject, data, msgID }) => this.js.publish(subject, data, { msgID })),
        );
      }
    } catch (cause) {
      throw new Error("telemetry could not be stored; retry later", { cause });
    }
  }

  async consume(
    id: ConsumerId,
    batch: { size: number; waitMs: number },
    handle: (batch: Delivery[]) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    while (!signal.aborted) {
      try {
        // Looked up for every batch: a consumer removed while running is noticed.
        const consumer = await this.js.consumers.get(this.stream, id);
        const received = await consumer.fetch({
          max_messages: batch.size,
          // The client takes no less than a second.
          expires: Math.max(1000, batch.waitMs),
        });
        const deliveries: Delivery[] = [];
        const held: JsMsg[] = [];
        for await (const message of received) {
          // One message that cannot be set aside does not hold the rest of the batch.
          const delivery = await this.delivery(id, message).catch((error: Error) => {
            this.warn("bus.delivery_error", id, error);
            return null;
          });
          if (delivery) {
            deliveries.push(delivery);
            held.push(message);
          }
        }
        if (deliveries.length) await this.working(held, () => handle(deliveries));
      } catch (error) {
        if (signal.aborted || this.nc.isClosed()) return;
        this.warn("bus.consume_error", id, error as Error);
        await this.ensureConsumers().catch(() => {});
        await Bun.sleep(500);
      }
    }
  }

  /**
   * Says the messages are still in hand while they are handled, so that a slow write is not given to someone else.
   * After a message is confirmed, saying so changes nothing.
   */
  private async working(messages: readonly JsMsg[], run: () => Promise<void>): Promise<void> {
    const every = (this.options.ackWaitMs ?? ACK_WAIT_MS) / 4;
    const beat = setInterval(() => {
      for (const message of messages) message.working();
    }, every);
    try {
      await run();
    } finally {
      clearInterval(beat);
    }
  }

  private warn(event: string, consumer: string, error: Error): void {
    console.warn(JSON.stringify({ event, consumer, error: error.name }));
  }

  private async delivery(consumer: string, message: JsMsg): Promise<Delivery | null> {
    const dead = async (reason: string) => {
      const about = headers();
      about.set("Consumer", consumer);
      about.set("Reason", reason);
      about.set("Scope", message.subject.split(".").at(-1) as string);
      about.set("At", new Date().toISOString());
      // Set aside first: a message is given up only once its dead letter is stored.
      await this.js.publish(`${this.root}dead.${consumer}`, message.data, {
        headers: about,
      });
      message.term(reason);
    };
    let envelope: Envelope;
    try {
      envelope = decodeEnvelope(message.data);
    } catch {
      await dead("unreadable message");
      return null;
    }
    return {
      envelope,
      attempt: message.info.deliveryCount,
      ack: async () => {
        await message.ackAck();
      },
      retry: (delaySeconds) => message.nak(delaySeconds * 1000),
      dead,
    };
  }

  async status(): Promise<ConsumerStatus[]> {
    const { state } = await this.jsm.streams.info(this.stream);
    const rows: ConsumerStatus[] = [];
    for await (const info of this.jsm.consumers.list(this.stream)) {
      const pending = info.num_pending + info.num_ack_pending;
      let oldestSeconds: number | null = null;
      if (pending > 0) {
        // The next message of each of this consumer's subjects after what it confirmed. A plain sequence read
        // would miss when that position holds nothing of its own, or nothing at all.
        const from = Math.max(info.ack_floor.stream_seq + 1, state.first_seq);
        const next = await Promise.all(
          // The server's message get takes `next_by_subj`; the client's type only has it on direct gets.
          (info.config.filter_subjects ?? []).map((subject) =>
            this.jsm.streams
              .getMessage(this.stream, {
                seq: from,
                next_by_subj: subject,
              } as unknown as MsgRequest)
              .catch(() => null),
          ),
        );
        const times = next.flatMap((stored) => (stored ? [stored.time.getTime()] : []));
        if (times.length) oldestSeconds = Math.max(0, Math.floor((Date.now() - Math.min(...times)) / 1000));
      }
      rows.push({ id: info.name, pending, oldestSeconds });
    }
    return rows;
  }

  private stored(seq: number) {
    return this.jsm.streams.getMessage(this.deadStream, { seq }).catch(() => null);
  }

  async deadLetters(): Promise<DeadLetter[]> {
    const { state } = await this.jsm.streams.info(this.deadStream);
    const letters: DeadLetter[] = [];
    const first = Math.max(state.first_seq, state.last_seq - DEAD_LISTED + 1);
    for (let seq = first; state.messages && seq <= state.last_seq; seq++) {
      const letter = await this.stored(seq);
      if (!letter) continue;
      letters.push({
        id: String(seq),
        consumer: letter.header.get("Consumer"),
        reason: letter.header.get("Reason"),
        scope: letter.header.get("Scope"),
        at: letter.header.get("At"),
      });
    }
    return letters;
  }

  async replay(id: string): Promise<void> {
    const letter = await this.stored(Number(id));
    const consumer = letter?.header.get("Consumer");
    if (!letter || !consumer || !Object.hasOwn(CONSUMERS, consumer)) throw new Error("dead letter not found");
    const { record } = decodeEnvelope(letter.data);
    await this.js.publish(
      `${this.root}replay.${consumer}.${subjectOf(record).slice("telemetry.".length)}`,
      letter.data,
    );
  }

  async ping(): Promise<boolean> {
    try {
      await this.jsm.streams.info(this.stream);
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.nc.close();
  }
}

export async function connectBus(options: BusOptions): Promise<Bus> {
  const nc = await connect({
    servers: options.url,
    user: options.user,
    pass: options.password,
    maxReconnectAttempts: -1,
  });
  const bus = new NatsBus(nc, jetstream(nc), await jetstreamManager(nc), options);
  await bus.setUp();
  return bus;
}
