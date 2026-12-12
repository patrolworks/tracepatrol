#!/usr/bin/env bun
/**
 * `lifecycle.configure`: reads one `ConfigureInput` (the deploy's JSON on stdin) and prints this module's whole
 * configuration, which the deploy writes as `~/.config/patrol/tracepatrol.yaml`. Pure: the same input gives the same
 * bytes, with no clock, network or randomness. A key the module does not use is refused, naming the key under `modules`.
 */
import { type ConfigureInput, parseConfigureInput } from "../contract/config/config.ts";
import { parseSettings, type TracepatrolSettings } from "../packages/config/src/settings";

/** A scalar as YAML reads it back: bare when it cannot be mistaken for anything else, quoted otherwise. */
function scalar(value: string | number): string {
  if (typeof value === "number") return String(value);
  const plain = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value);
  return plain ? value : JSON.stringify(value);
}

const block = (key: string, entries: [string, string | number][]): string[] => [
  `  ${key}:`,
  ...entries.map(([name, value]) => `    ${name}: ${scalar(value)}`),
];

/** The settings this module keeps, in one fixed order: what the file holds, not a copy of the defaults. */
export function document(settings: TracepatrolSettings): string {
  const lines: string[] = [
    "tracepatrol:",
    `  profile: ${scalar(settings.profile)}`,
    `  retention_days: ${scalar(settings.retention_days)}`,
    ...block("gateway", [
      ["host", settings.gateway.host],
      ["port", settings.gateway.port],
      ["max_body_bytes", settings.gateway.max_body_bytes],
      ["retry_after_seconds", settings.gateway.retry_after_seconds],
    ]),
    ...block("ingester", [
      ["batch_size", settings.ingester.batch_size],
      ["batch_wait_ms", settings.ingester.batch_wait_ms],
    ]),
  ];
  if (settings.stores !== undefined) {
    lines.push("  stores:");
    for (const store of ["nats", "clickhouse"] as const) {
      const address = settings.stores[store];
      const entries: [string, string | number][] = [
        ["url", address.url],
        ["user", address.user],
      ];
      if ("database" in address) entries.push(["database", address.database]);
      lines.push(`    ${store}:`, ...entries.map(([name, value]) => `      ${name}: ${scalar(value)}`));
    }
  }
  return `${lines.join("\n")}\n`;
}

/** The configuration of one `ConfigureInput`, validated by the schema the module's own file is read with. */
export function configure(input: ConfigureInput): string {
  // The input itself is checked against the contract first: a wrong version or a missing section never reaches settings.
  const checked = parseConfigureInput(input);
  if (checked.module !== "tracepatrol") throw new Error("module: this configure belongs to tracepatrol");
  let settings: TracepatrolSettings;
  try {
    // The schema is the one of `tracepatrol.yaml`: a section that would be refused there is refused here, before the file
    // exists. Its paths say `tracepatrol.`; what the operator wrote is under `modules.tracepatrol.`.
    settings = parseSettings({ tracepatrol: checked.settings });
  } catch (error) {
    // The schema names `tracepatrol.<key>`; what the operator wrote is under `modules.tracepatrol.<key>`.
    const message = (error instanceof Error ? error.message : String(error)).replace(/^tracepatrol\.yaml: /, "");
    // Only a path is rewritten: a sentence about a value ("profile scale needs stores") is left as it is.
    const paths = message
      .split(", ")
      .map((part) => (part === "tracepatrol" || part.startsWith("tracepatrol.") ? `modules.${part}` : part));
    throw new Error(paths.join(", "));
  }
  return document(settings);
}

export async function main(): Promise<number> {
  try {
    const text = await new Response(Bun.stdin.stream()).text();
    process.stdout.write(configure(parseConfigureInput(JSON.parse(text))));
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
