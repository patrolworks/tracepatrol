/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { afterEach, describe, expect, test } from "bun:test";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect as natsConnect } from "@nats-io/transport-node";
import type { TelemetryRecord } from "@tracepatrol/kernel";
import { engine } from "../../../scripts/machine";
import { type Bus, connectBus, type Delivery, type Envelope } from "./index";

const runtime = engine("docker");

const env = process.env;
const url = env.TRACEPATROL_TEST_NATS_URL;

const log = (id: string): TelemetryRecord => ({
  kind: "log",
  log: {
    scope: "repo-a",
    id,
    serviceName: "s",
    time: new Date("2026-11-28T00:00:00Z"),
    eventName: null,
    severityNumber: 0,
    severityText: null,
    body: id,
    traceId: null,
    spanId: null,
    sessionId: null,
    attributes: {},
    resourceAttributes: {},
  },
});
const memory = (documentId: string): TelemetryRecord => ({
  kind: "memory",
  memory: {
    scope: "repo-a",
    documentId,
    content: "c",
    context: "x",
    tags: [],
    occurredAt: new Date("2026-11-28T00:00:00Z"),
    sessionId: null,
    metadata: {},
  },
});
const envelope = (record: TelemetryRecord): Envelope => ({
  acceptedAt: new Date(),
  record,
});
const idOf = ({ envelope: e }: Delivery) =>
  e.record.kind === "log" ? e.record.log.id : e.record.kind === "memory" ? e.record.memory.documentId : "?";

describe.skipIf(!url)("NATS bus", () => {
  const open: Bus[] = [];
  const connect = async (extra: Record<string, unknown> = {}) => {
    const bus = await connectBus({
      url: url as string,
      user: env.TRACEPATROL_TEST_NATS_USER as string,
      password: env.TRACEPATROL_TEST_NATS_PASSWORD as string,
      prefix: `t${crypto.randomUUID().slice(0, 8)}`,
      maxBytes: 32 * 1024 * 1024,
      ...extra,
    });
    open.push(bus);
    return bus;
  };
  afterEach(async () => {
    while (open.length) await open.pop()?.close();
  });

  /** Consumes until `count` deliveries were seen, handling each with `handle`. */
  async function take(
    bus: Bus,
    consumer: "telemetry" | "memory",
    count: number,
    handle: (delivery: Delivery) => Promise<void> | void = (d) => d.ack(),
  ) {
    const seen: { id: string; attempt: number }[] = [];
    const stop = new AbortController();
    const timeout = setTimeout(() => stop.abort(), 20_000);
    await bus.consume(
      consumer,
      { size: 10, waitMs: 1000 },
      async (batch) => {
        for (const delivery of batch) {
          seen.push({ id: idOf(delivery), attempt: delivery.attempt });
          await handle(delivery);
        }
        if (seen.length >= count) stop.abort();
      },
      stop.signal,
    );
    clearTimeout(timeout);
    return seen;
  }

  test("what is published before anyone consumes waits, each consumer with its kinds", async () => {
    const bus = await connect();
    await bus.publish([envelope(log("a")), envelope(memory("m"))]);
    expect((await bus.status()).map((c) => [c.id, c.pending]).sort()).toEqual([
      ["memory", 1],
      ["telemetry", 1],
    ]);
    expect((await take(bus, "telemetry", 1)).map((d) => d.id)).toEqual(["a"]);
    expect((await take(bus, "memory", 1)).map((d) => d.id)).toEqual(["m"]);
    expect((await bus.status()).every((c) => c.pending === 0)).toBe(true);
  });

  test("a retry comes again, with a higher attempt", async () => {
    const bus = await connect();
    await bus.publish([envelope(log("a"))]);
    let first = true;
    const seen = await take(bus, "telemetry", 2, async (delivery) => {
      if (first) delivery.retry(1);
      else await delivery.ack();
      first = false;
    });
    expect(seen.map((d) => d.attempt)).toEqual([1, 2]);
  });

  test("a dead letter is listed and replayed only to who gave up", async () => {
    const bus = await connect();
    await bus.publish([envelope(memory("m"))]);
    await take(bus, "memory", 1, (d) => d.dead("SQLSTATE 22021"));
    const [letter] = await bus.deadLetters();
    expect(letter).toMatchObject({
      consumer: "memory",
      reason: "SQLSTATE 22021",
      scope: "repo-a",
    });
    await bus.replay(letter?.id as string);
    expect((await take(bus, "memory", 1)).map((d) => d.id)).toEqual(["m"]);
    expect((await bus.status()).find((c) => c.id === "telemetry")?.pending).toBe(0);
  });

  test("a full stream refuses the publish", async () => {
    const bus = await connect({ maxBytes: 2048 });
    const many = Array.from({ length: 50 }, (_, i) => envelope(log(`l${i}`)));
    expect(bus.publish(many)).rejects.toThrow("could not be stored");
  });

  test("a restart of the server between publish and consume loses nothing", async () => {
    const bus = await connect();
    await bus.publish([envelope(log("a")), envelope(log("b"))]);
    await runtime.stop(env.TRACEPATROL_TEST_NATS_CONTAINER as string);
    await runtime.start(env.TRACEPATROL_TEST_NATS_CONTAINER as string);
    for (let i = 0; i < 100 && !(await bus.ping()); i++) await Bun.sleep(200);
    expect((await take(bus, "telemetry", 2)).map((d) => d.id).sort()).toEqual(["a", "b"]);
  });

  test("a wrong password does not connect", async () => {
    expect(connect({ password: "wrong" })).rejects.toThrow();
  });

  async function remove(prefix: string, consumer: string) {
    const nc = await natsConnect({
      servers: url as string,
      user: env.TRACEPATROL_TEST_NATS_USER,
      pass: env.TRACEPATROL_TEST_NATS_PASSWORD,
    });
    const jsm = await jetstreamManager(nc);
    await jsm.consumers.delete(`${prefix}_TELEMETRY`, consumer);
    await nc.close();
  }

  test("what is accepted while a consumer is gone is kept for it", async () => {
    const prefix = `t${crypto.randomUUID().slice(0, 8)}`;
    const bus = await connect({ prefix });
    await remove(prefix, "telemetry");
    await bus.publish([envelope(log("kept"))]);
    expect((await bus.status()).map((c) => c.id)).toEqual(["memory"]);
    // The consumer loop brings it back.
    expect((await take(bus, "telemetry", 1)).map((d) => d.id)).toEqual(["kept"]);
  });

  test("a consumer removed while it runs comes back and gets what waited", async () => {
    const prefix = `t${crypto.randomUUID().slice(0, 8)}`;
    const bus = await connect({ prefix });
    const running = take(bus, "telemetry", 1);
    await Bun.sleep(200);
    await remove(prefix, "telemetry");
    await bus.publish([envelope(log("late"))]);
    expect((await running).map((d) => d.id)).toEqual(["late"]);
  });

  test("a dead letter leaves nothing waiting", async () => {
    const bus = await connect();
    await bus.publish([envelope(memory("m"))]);
    await take(bus, "memory", 1, (d) => d.dead("x"));
    await Bun.sleep(200);
    expect((await bus.status()).every((c) => c.pending === 0)).toBe(true);
  });

  test("each memory goes to one consumer", async () => {
    const bus = await connect();
    await bus.publish([envelope(memory("m"))]);
    expect((await bus.status()).map((c) => [c.id, c.pending]).sort()).toEqual([
      ["memory", 1],
      ["telemetry", 0],
    ]);
  });

  test("a publish given up starts no further group of messages", async () => {
    const bus = await connect();
    const many = Array.from({ length: 700 }, (_, i) => envelope(log(`g${i}`)));
    const pending = async () => (await bus.status()).find((c) => c.id === "telemetry")?.pending;
    await expect(bus.publish(many, AbortSignal.abort())).rejects.toThrow();
    expect(await pending()).toBe(0);
    // Given up while the first group is in flight.
    let asked = 0;
    const signal = {
      throwIfAborted() {
        if (++asked > 1) throw new Error("given up");
      },
    } as AbortSignal;
    await expect(bus.publish(many, signal)).rejects.toThrow();
    expect(await pending()).toBe(256);
  });

  test("a write that takes longer than the time to confirm is not handed to anyone else", async () => {
    const prefix = `t${crypto.randomUUID().slice(0, 8)}`;
    // Longer than a fetch takes to hand a batch over, as the real one is.
    const options = { prefix, ackWaitMs: 3000 };
    const slow = await connect(options);
    const other = await connect(options);
    await slow.publish([envelope(memory("m"))]);
    const elsewhere: string[] = [];
    const stop = new AbortController();
    let competing: Promise<void> | null = null;
    const seen = await take(slow, "memory", 1, async (delivery) => {
      competing = other.consume(
        "memory",
        { size: 1, waitMs: 1000 },
        async (batch) => {
          for (const d of batch) elsewhere.push(idOf(d));
        },
        stop.signal,
      );
      await Bun.sleep(8000);
      delivery.ack();
    });
    stop.abort();
    await competing;
    expect([seen.length, elsewhere]).toEqual([1, []]);
  });
});
