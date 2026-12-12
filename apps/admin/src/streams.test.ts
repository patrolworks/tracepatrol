/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { type Deps, run } from "./cli";

function cli(extra: Record<string, unknown> = {}, profile: "standard" | "scale" = "scale") {
  const calls: unknown[][] = [];
  const out: string[] = [];
  const errors: string[] = [];
  let closed = 0;
  const bus = {
    status: async () => [
      { id: "telemetry", pending: 2, oldestSeconds: 5 },
      { id: "memory", pending: 0, oldestSeconds: null },
    ],
    deadLetters: async () => [
      {
        id: "7",
        consumer: "memory",
        reason: "SQLSTATE 22021",
        scope: "repo-a",
        at: "2026-11-28T00:00:00Z",
      },
    ],
    replay: async (id: string) => {
      calls.push(["replay", id]);
    },
    close: async () => {
      closed++;
    },
    ...extra,
  };
  const deps: Deps = {
    actor: "operator",
    profile,
    postgres: async () => {
      throw new Error("no database in this test");
    },
    bus: async () => bus as never,
    out: (line) => out.push(line),
    note: (line) => errors.push(line),
  };
  return {
    calls,
    out,
    errors,
    closed: () => closed,
    run: (...argv: string[]) => run(argv, deps),
  };
}

describe("admin streams", () => {
  test("status and dead letters, one per line, closing the connection", async () => {
    const c = cli();
    expect(await c.run("streams", "status")).toBe(0);
    expect(await c.run("streams", "dead")).toBe(0);
    expect(c.out.map((line) => JSON.parse(line).id)).toEqual(["telemetry", "memory", "7"]);
    expect(c.closed()).toBe(2);
  });

  test("replays one; a letter that cannot be replayed exits 1 with the reason", async () => {
    const c = cli();
    expect(await c.run("streams", "replay", "7")).toBe(0);
    expect(c.calls).toEqual([["replay", "7"]]);
    for (const reason of ["dead letter not found", "not a telemetry message"]) {
      const bad = cli({
        replay: async () => {
          throw new Error(reason);
        },
      });
      expect(await bad.run("streams", "replay", "9")).toBe(1);
      expect(bad.errors.join()).toContain(reason);
      expect(bad.closed()).toBe(1);
    }
  });

  test("typed wrong exits 2 without connecting", async () => {
    for (const argv of [["streams"], ["streams", "replay"], ["streams", "dead", "x"], ["streams", "purge"]]) {
      const c = cli();
      expect([argv, await c.run(...argv), c.closed()]).toEqual([argv, 2, 0]);
    }
  });

  test("not available in the standard profile, and the queue is not opened", async () => {
    const c = cli({}, "standard");
    expect(await c.run("streams", "status")).toBe(1);
    expect(c.errors.join()).toContain("streams: not available in the standard profile");
    expect(c.closed()).toBe(0);
  });
});
