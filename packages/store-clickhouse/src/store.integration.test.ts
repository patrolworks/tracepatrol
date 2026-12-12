/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient } from "@clickhouse/client";
import { BIG, evaluation, log, point, span } from "@tracepatrol/telemetry-conformance/records";
import { type ClickHouseStore, classifyClickHouse, connectClickHouse, type Row } from "./index";

const env = process.env;
const url = env.TRACEPATROL_TEST_CLICKHOUSE_URL;
const options = {
  url: url as string,
  username: env.TRACEPATROL_TEST_CLICKHOUSE_USER as string,
  password: env.TRACEPATROL_TEST_CLICKHOUSE_PASSWORD as string,
  database: "tracepatrol",
};

describe.skipIf(!url)("ClickHouse store", () => {
  let store: ClickHouseStore;
  let reader: ReturnType<typeof createClient>;
  beforeAll(async () => {
    store = connectClickHouse(options);
    await store.migrate();
    await store.migrate();
    reader = createClient(options);
  });
  afterAll(async () => {
    await store?.close();
    await reader?.close();
  });

  const scope = () => `s${crypto.randomUUID().slice(0, 8)}`;
  const select = async (table: string, of: string, columns = "*"): Promise<Record<string, unknown>[]> =>
    (
      await reader.query({
        query: `SELECT ${columns} FROM ${table} FINAL WHERE scope = {scope:String}`,
        query_params: { scope: of },
        format: "JSONEachRow",
        clickhouse_settings: { output_format_json_quote_64bit_integers: 1 },
      })
    ).json();
  const at = (iso: string) => new Date(iso);
  const row = (record: Row["record"], acceptedAt = at("2026-11-28T00:00:00Z")): Row => ({ acceptedAt, record });

  test("every kind is stored, nulls stay null and big integers stay exact", async () => {
    const s = scope();
    await store.insert([
      row({ kind: "span", span: span(s) }),
      row({ kind: "log", log: log(s) }),
      row({ kind: "evaluation", evaluation: evaluation(s) }),
      row({ kind: "metric", point: point(s) }),
    ]);
    const [stored] = await select("spans", s);
    expect(stored).toMatchObject({
      usage_input: "10",
      usage_output: null,
      cost_usd_micros: String(BIG),
      reported_cost_usd: null,
      started_at: "2026-11-28 00:00:00.001",
      attributes: { "patrol.stage": "build", n: "3", list: '[1,"a"]' },
    });
    expect((await select("logs", s))[0]?.body).toBe('{"a":1}');
    expect((await select("evaluations", s))[0]?.score).toBe(0);
    const [metric] = await select("metric_points", s);
    expect(metric).toMatchObject({
      int_value: String(BIG),
      count: String(BIG),
      bucket_counts: [String(BIG), "0"],
      value: null,
      sum: null,
    });
    expect(String(metric?.time).endsWith("000001")).toBe(true);
    expect(JSON.parse(metric?.exemplars as string)).toMatchObject([
      { intValue: String(BIG), timeUnixNano: "1795836000000000001" },
    ]);
  });

  test("the same record twice counts once, and the latest accepted wins even if it came first", async () => {
    const s = scope();
    await store.insert([row({ kind: "span", span: span(s, { name: "new" }) }, at("2026-11-28T00:00:02Z"))]);
    await store.insert([row({ kind: "span", span: span(s, { name: "old" }) }, at("2026-11-28T00:00:01Z"))]);
    expect(await select("spans", s, "name")).toEqual([{ name: "new" }]);
  });

  test("series, gap markers and times a microsecond apart are separate points", async () => {
    const s = scope();
    const time = BigInt(Date.now()) * 1_000_000n;
    await store.insert(
      [
        point(s, { seriesId: "a", timeUnixNano: time }),
        point(s, { seriesId: "b", timeUnixNano: time }),
        point(s, {
          seriesId: "a",
          timeUnixNano: time + 1000n,
          noRecordedValue: true,
          intValue: null,
          count: null,
        }),
      ].map((p) => row({ kind: "metric", point: p })),
    );
    const rows = await select("metric_points", s, "no_recorded_value");
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.no_recorded_value)).toHaveLength(1);
  });

  test("a value a column refuses is permanent; a wrong password and a closed port are transient", async () => {
    const failure = async (promise: Promise<unknown>) =>
      promise.then(
        () => "stored",
        (error) => classifyClickHouse(error),
      );
    const bad = span(scope(), {
      usage: { ...span("x").usage, input: "many" as never },
    });
    expect(await failure(store.insert([row({ kind: "span", span: bad })]))).toBe("permanent");
    for (const extra of [{ password: "wrong" }, { url: "http://127.0.0.1:1" }]) {
      const other = connectClickHouse({ ...options, ...extra });
      expect(await failure(other.migrate())).toBe("transient");
      await other.close();
    }
    expect(await store.ping()).toBe(true);
  });
});
