/**
 * `tracepatrol.yaml`: everything the installation decides, validated and closed. A key the file does not expect is an
 * error, so a typo never silently falls back to a default. Passwords and the database URL are not here: they live in
 * `tracepatrol-secrets.env`, which is private.
 */
import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const whole = (fallback: number, min: number, max: number) => z.int().min(min).max(max).default(fallback);
const host = z.string().trim().min(1).default("127.0.0.1");

const address = z.strictObject({
  /** Where the store answers, from inside the installation's network. */
  url: z.url(),
  user: z.string().trim().min(1),
});

const stores = z.strictObject({
  nats: address,
  clickhouse: address.extend({ database: z.string().trim().min(1) }),
});

const settings = z.strictObject({
  profile: z.enum(["standard", "scale"]).default("standard"),
  retention_days: whole(90, 1, 3650),
  gateway: z
    .strictObject({
      host,
      port: whole(4318, 1, 65535),
      max_body_bytes: whole(4 * 1024 * 1024, 1024, 64 * 1024 * 1024),
      retry_after_seconds: whole(5, 1, 3600),
    })
    .prefault({}),
  ingester: z
    .strictObject({
      batch_size: whole(500, 1, 10_000),
      batch_wait_ms: whole(1000, 1000, 60_000),
    })
    .prefault({}),
  /** Only the `scale` profile uses them; there they are required. */
  stores: stores.optional(),
});

const file = z.strictObject({ tracepatrol: settings });

export type TracepatrolSettings = z.infer<typeof settings>;
export type TracepatrolStores = z.infer<typeof stores>;

export const DEFAULT_SETTINGS = settings.parse({});

/**
 * The path of each refused key, whole: `tracepatrol.gateway.port`. A key the schema does not know leaves the value out
 * of `issue.path` (zod names the object), so the `unrecognized_keys` issue is read from its own `keys`.
 */
function names(error: z.ZodError): string {
  const paths = error.issues.flatMap((issue) => {
    if (issue.code === "unrecognized_keys") return issue.keys.map((key) => [...issue.path, key].join("."));
    return [issue.path.join(".")];
  });
  return [...new Set(paths.filter((path) => path !== ""))].join(", ");
}

/**
 * One document, checked whole. A store section in `standard` is refused, and a `scale` document without one too: nobody
 * should think the queue or ClickHouse is in use when it is not.
 */
export function parseSettings(raw: unknown): TracepatrolSettings {
  const parsed = file.safeParse(raw);
  if (!parsed.success) throw new Error(`tracepatrol.yaml: ${names(parsed.error)}`);
  const value = parsed.data.tracepatrol;
  if (value.profile === "standard" && value.stores !== undefined)
    throw new Error("tracepatrol.yaml: stores is set but profile is standard");
  if (value.profile === "scale" && value.stores === undefined)
    throw new Error("tracepatrol.yaml: profile scale needs stores");
  return value;
}

export function loadSettings(path: string): TracepatrolSettings {
  if (!existsSync(path)) throw new Error(`missing ${path}: run install first`);
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : "unreadable"}`);
  }
  return parseSettings(raw);
}
