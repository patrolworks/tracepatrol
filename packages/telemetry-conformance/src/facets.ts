/// <reference types="bun-types" />
/** Needs the servers of `bun run test:integration`; skipped otherwise. */
import { beforeAll, describe, expect, test } from "bun:test";
import type { TelemetryRow as Row, TelemetryStore } from "@tracepatrol/kernel";
import { evaluation, point, span } from "./records";

const since = new Date("2026-11-28T00:00:00Z");
const until = new Date("2026-11-29T00:00:00Z");

export function register_facets(getStore: () => TelemetryStore) {
  describe("list facets", () => {
    let store: TelemetryStore;
    let read: TelemetryStore;
    beforeAll(() => {
      store = getStore();
      read = store;
    });

    const scope = () => `s${crypto.randomUUID().slice(0, 8)}`;

    test("discovers distinct facets strictly within requested scopes", async () => {
      const [a, b] = [scope(), scope()];
      const records: Row["record"][] = [
        {
          kind: "span",
          span: span(a, {
            agentName: "developer",
            providerName: "anthropic",
            requestModel: "claude-opus-5-5",
            responseModel: "claude-opus-5-5",
            errorType: "timeout",
            startedAt: new Date("2026-11-28T01:00:00Z"),
            endedAt: new Date("2026-11-28T01:00:10Z"),
            attributes: {
              "patrol.harness": "claude",
              "patrol.stage": "build",
              "patrol.effort": "high",
              "patrol.memory": "on",
              "patrol.ci.state": "success",
              "patrol.config_hash": "cfg1",
              "patrol.profile.sha256": "prof1",
            },
          }),
        },
        {
          kind: "span",
          span: span(a, {
            spanId: "c".repeat(16),
            operation: "execute_tool",
            startedAt: new Date("2026-11-28T01:00:02Z"),
            endedAt: new Date("2026-11-28T01:00:03Z"),
            attributes: { "gen_ai.tool.name": "Bash" },
          }),
        },
        {
          kind: "evaluation",
          evaluation: {
            ...evaluation(a),
            name: "build.tests",
            time: new Date("2026-11-28T01:00:10Z"),
          },
        },
        {
          kind: "metric",
          point: point(a, {
            name: "patrol.quota.failures",
            timeUnixNano: BigInt(Date.parse("2026-11-28T01:00:10Z")) * 1_000_000n,
          }),
        },
        {
          kind: "span",
          span: span(b, {
            attributes: { "patrol.harness": "secret-other-scope" },
            startedAt: new Date("2026-11-28T01:00:00Z"),
            endedAt: new Date("2026-11-28T01:00:10Z"),
          }),
        },
      ];
      await store.insert(records.map((record) => ({ acceptedAt: since, record })));

      const facets = await read.listFacets({ scopes: [a], since, until });
      expect(facets).toEqual({
        harnesses: ["claude"],
        providers: ["anthropic"],
        models: ["claude-opus-5-5"],
        stages: ["build"],
        agents: ["developer"],
        efforts: ["high"],
        memoryStates: ["on"],
        ciStates: ["success"],
        configHashes: ["cfg1"],
        profileHashes: ["prof1"],
        errorTypes: ["timeout"],
        evaluationNames: ["build.tests"],
        toolNames: ["Bash"],
        metricNames: ["patrol.quota.failures"],
        services: ["patrol"],
      });
    });
  });
}
