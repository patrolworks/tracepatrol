/**
 * OTLP/HTTP: authenticate, decode, publish. 200 only once every record is stored in the queue; what is refused is
 * counted in `partialSuccess`, and what failed on our side is a status the exporter retries.
 */
import { gunzipSync } from "node:zlib";
import {
  BodyTooLarge,
  type Envelope,
  encodeEnvelope,
  MAX_MESSAGE_BYTES,
  Refused,
  received,
  type TelemetrySink,
  within,
} from "@tracepatrol/kernel";
import { decode, encodeExportResponse, encodeStatus, readBody, type Signal } from "@tracepatrol/otlp";
import type { PostgresStore } from "@tracepatrol/store-postgres";

export type GatewayDeps = {
  authenticate: PostgresStore["authenticate"];
  /** Where an accepted batch goes: the queue in `scale`, the store itself in `standard`. */
  sink: TelemetrySink;
  /** The consumers that should exist. Empty in the standard profile, which has no queue. */
  consumers: readonly string[];
  ping(): Promise<boolean>;
  maxBodyBytes: number;
  retryAfterSeconds: number;
  /** How long a whole request may take, from its body to the queue. */
  deadlineMs: number;
  /** The most that one request may put into the queue: each record carries its resource. */
  maxPublishBytes: number;
  /** Monotonic milliseconds: a timer does not fire while the records are being prepared. */
  clock(): number;
  now(): Date;
};

const YIELD_EVERY = 100;

/** 75% of the stream's 72 hours: older than this, a consumer is about to lose messages. */
const STALE_SECONDS = 194_400;

const REJECTED_FIELD: Record<Signal, string> = {
  traces: "rejectedSpans",
  logs: "rejectedLogRecords",
  metrics: "rejectedDataPoints",
};
/** The status as `google.rpc.Status.code`, and its name in the JSON error. */
const CODES: Record<number, [number, string]> = {
  400: [3, "INVALID_REQUEST"],
  401: [16, "UNAUTHORIZED"],
  403: [7, "FORBIDDEN"],
  413: [8, "PAYLOAD_TOO_LARGE"],
  503: [14, "SERVICE_UNAVAILABLE"],
};

class Refusal extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 413 | 503,
    message: string,
  ) {
    super(message);
  }
}

const isProtobuf = (request: Request) => /application\/(x-)?protobuf/i.test(request.headers.get("content-type") ?? "");

const late = () => new Refusal(503, "the request took too long; retry later");

/** Whatever fails here is ours, and worth sending again. The log names the failure, never the data. */
async function ours<T>(what: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  try {
    return await within(signal, work);
  } catch (error) {
    // A verdict about the records, not a failure of the store: the caller counts it.
    if (error instanceof Refused) throw error;
    console.warn(
      JSON.stringify({
        event: "gateway.unavailable",
        what,
        error: (error as Error).name,
        code: (error as { code?: unknown }).code,
      }),
    );
    throw new Refusal(503, "storage unavailable; retry later");
  }
}

async function bodyOf(request: Request, max: number, signal: AbortSignal): Promise<Uint8Array> {
  const tooLarge = new Refusal(413, "the request body is too large");
  let raw: Uint8Array;
  try {
    raw = await received(request, max, signal);
  } catch (error) {
    if (error instanceof BodyTooLarge) throw tooLarge;
    if (signal.aborted) throw late();
    throw new Refusal(400, "the request body could not be read");
  }
  const encoding = (request.headers.get("content-encoding") ?? "identity").toLowerCase();
  if (encoding === "identity") return raw;
  if (encoding !== "gzip") throw new Refusal(400, "unsupported content encoding");
  try {
    // Stops at the limit: a small body cannot expand into all the memory.
    return gunzipSync(raw, { maxOutputLength: max });
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge;
    throw new Refusal(400, "invalid gzip payload");
  }
}

export function createGateway(deps: GatewayDeps): (request: Request) => Promise<Response> {
  async function ingest(request: Request, signal: Signal, deadline: AbortSignal) {
    const until = deps.clock() + deps.deadlineMs;
    const onTime = () => {
      if (deadline.aborted || deps.clock() > until) throw late();
    };
    const caller = await ours("authenticate", deadline, () => deps.authenticate(request.headers.get("authorization")));
    if (!caller) throw new Refusal(401, "authentication is required");
    const writable = (scope: string) => caller.roles.get(scope)?.has("write") === true;
    if (![...caller.roles.keys()].some(writable)) throw new Refusal(403, "this credential cannot write");

    const bytes = await bodyOf(request, deps.maxBodyBytes, deadline);
    let decoded: ReturnType<typeof decode>;
    try {
      const body = readBody(signal, bytes, request.headers.get("content-type") ?? "");
      decoded = decode(signal, body, {
        scopeFor: (resource) => {
          const scope = resource["service.namespace"];
          return typeof scope === "string" && writable(scope) ? scope : null;
        },
        now: deps.now(),
      });
    } catch (error) {
      throw new Refusal(
        400,
        (error as Error).message.startsWith("invalid OTLP")
          ? (error as Error).message
          : "the payload could not be read",
      );
    }

    // The first record of an item is the item; the others came out of it.
    const envelopes: { item: number; envelope: Envelope }[] = [];
    const seen = new Set<number>();
    const refused = new Set<number>();
    const lostContent = new Set<number>();
    const acceptedAt = deps.now();
    let total = 0;
    for (const [index, record] of decoded.records.entries()) {
      if (index % YIELD_EVERY === 0) {
        // Other requests and the timers get a turn.
        await new Promise((resolve) => setImmediate(resolve));
        onTime();
      }
      const item = decoded.origins[index] as number;
      const first = !seen.has(item);
      seen.add(item);
      const envelope = {
        acceptedAt,
        record,
      };
      const size = encodeEnvelope(envelope).byteLength;
      if (size <= MAX_MESSAGE_BYTES) {
        total += size;
        if (total > deps.maxPublishBytes)
          throw new Refusal(413, "the records of this request are too large together; send smaller batches");
        envelopes.push({ item, envelope });
      } else if (first) refused.add(item);
      else lostContent.add(item);
    }
    const accepted = envelopes.filter(({ item }) => !refused.has(item));
    // Nothing starts after the time is up.
    onTime();
    // Records the store refused for good are counted; the rest is stored and the request succeeds.
    let refusedByStore = 0;
    if (accepted.length)
      try {
        await ours("accept", deadline, () =>
          deps.sink.accept(
            accepted.map(({ envelope }) => envelope),
            deadline,
          ),
        );
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        refusedByStore = error.records;
      }
    const rejected = decoded.rejected + refused.size + refusedByStore;
    const message = [
      decoded.message,
      refused.size ? "a record is too large" : null,
      refusedByStore ? "the store refused a record" : null,
      [...lostContent].some((item) => !refused.has(item))
        ? "the content of an accepted record was too large and was not stored"
        : null,
    ]
      .filter(Boolean)
      .join("; ");
    const partial = rejected > 0 || message !== "";

    if (isProtobuf(request))
      return new Response(encodeExportResponse(signal, partial ? { rejected, errorMessage: message } : undefined), {
        headers: { "content-type": "application/x-protobuf" },
      });
    return Response.json(
      partial
        ? {
            partialSuccess: {
              [REJECTED_FIELD[signal]]: rejected,
              errorMessage: message,
            },
          }
        : {},
    );
  }

  /** A protobuf request gets a protobuf `google.rpc.Status`; a JSON one, the error envelope. */
  function failure(request: Request, refusal: Refusal): Response {
    const [grpc, code] = CODES[refusal.status] as [number, string];
    const headers: Record<string, string> =
      refusal.status === 503 ? { "retry-after": String(deps.retryAfterSeconds) } : {};
    if (isProtobuf(request))
      return new Response(encodeStatus({ code: grpc, message: refusal.message }), {
        status: refusal.status,
        headers: { ...headers, "content-type": "application/x-protobuf" },
      });
    return Response.json({ error: { code, message: refusal.message } }, { status: refusal.status, headers });
  }

  async function health(): Promise<Response> {
    const deadline = AbortSignal.timeout(deps.deadlineMs);
    const [database, consumers] = await Promise.all([
      within(deadline, deps.ping).catch(() => false),
      within(deadline, () => deps.sink.status()).catch(() => null),
    ]);
    const up = database && consumers !== null;
    // Nothing is lost while one is gone (the queue keeps its messages), but nothing of its kinds is stored.
    const missing = consumers ? deps.consumers.filter((id) => !consumers.some((row) => row.id === id)) : [];
    const behind = consumers?.some((row) => (row.oldestSeconds ?? 0) > STALE_SECONDS);
    return Response.json(
      {
        status: up && !behind && !missing.length ? "ok" : "degraded",
        database: { status: database ? "up" : "down" },
        nats: { status: consumers ? "up" : "down" },
        consumers: consumers ?? [],
        missing,
      },
      { status: up ? 200 : 503 },
    );
  }

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health/live") return Response.json({ status: "live" });
    if (request.method === "GET" && pathname === "/health") return health();
    const signal = /^\/v1\/(traces|logs|metrics)$/.exec(pathname)?.[1] as Signal | undefined;
    if (request.method !== "POST" || !signal)
      return Response.json({ error: { code: "NOT_FOUND", message: "no such route" } }, { status: 404 });
    // One deadline for all of it: reading the body, the database and the queue.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), deps.deadlineMs);
    try {
      return await ingest(request, signal, deadline.signal);
    } catch (error) {
      if (error instanceof Refusal) return failure(request, error);
      console.warn(
        JSON.stringify({
          event: "gateway.error",
          error: (error as Error).name,
        }),
      );
      return failure(request, new Refusal(503, "internal error; retry later"));
    } finally {
      clearTimeout(timer);
    }
  };
}
