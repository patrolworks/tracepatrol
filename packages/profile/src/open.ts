/** The one place that knows both sides of `TRACEPATROL_PROFILE`. */
import { CONSUMERS, connectBus } from "@tracepatrol/bus";
import type { Profile, TelemetrySink, TelemetryStore } from "@tracepatrol/kernel";
import { type ClickHouseOptions, connectClickHouseTelemetry } from "@tracepatrol/store-clickhouse";
import type { PostgresStore } from "@tracepatrol/store-postgres";
import { connectPostgresTelemetry } from "@tracepatrol/store-telemetry-postgres";
import { directSink } from "./direct";
import { natsSink } from "./nats";

export type NatsOptions = { url: string; user: string; password: string };

/** What the profile needs of the environment it came from. */
export type TelemetryConfig = {
  profile: Profile;
  postgresUrl: string;
  nats?: NatsOptions;
  clickhouse?: ClickHouseOptions;
};

const natsOf = (config: TelemetryConfig): NatsOptions => {
  if (!config.nats) throw new Error("the scale profile needs the queue");
  return config.nats;
};

const clickhouseOf = (config: TelemetryConfig): ClickHouseOptions => {
  if (!config.clickhouse) throw new Error("the scale profile needs ClickHouse");
  return config.clickhouse;
};

/** PostgreSQL alone in `standard`, ClickHouse in `scale`. */
export function openTelemetryStore(config: TelemetryConfig): TelemetryStore {
  return config.profile === "standard"
    ? connectPostgresTelemetry(config.postgresUrl)
    : connectClickHouseTelemetry(clickhouseOf(config));
}

/** The queue in `scale`; the request itself writes the store in `standard`. */
export async function openSink(
  config: TelemetryConfig,
  store: TelemetryStore | null,
  postgres: Pick<PostgresStore, "saveMemory">,
): Promise<TelemetrySink> {
  if (config.profile === "scale") return natsSink(await connectBus(natsOf(config)));
  if (!store) throw new Error("the standard profile needs its store");
  return directSink({ telemetry: store, memory: postgres.saveMemory });
}

/** The consumers that should exist: the queue's two, or none in the standard profile. */
export function expectedConsumers(profile: Profile): readonly string[] {
  return profile === "scale" ? Object.keys(CONSUMERS) : [];
}
