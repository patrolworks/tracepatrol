/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import type { Delivery } from "@tracepatrol/bus";
import type { Failure } from "@tracepatrol/kernel";
import { MigrationError } from "@tracepatrol/kernel";
import { untilReady, writeBatch } from "./consumer";

type Done = { acked: number[]; retried: number[]; dead: [number, string][] };

function batch(size: number, attempt = 1) {
  const done: Done = { acked: [], retried: [], dead: [] };
  const items: Delivery[] = Array.from({ length: size }, (_, index) => ({
    envelope: {
      acceptedAt: new Date(),
      record: {
        kind: "log",
        log: { id: String(index), body: "private-content" },
      },
    } as never,
    attempt,
    ack: async () => {
      done.acked.push(index);
    },
    retry: () => {
      done.retried.push(index);
    },
    dead: async (reason) => {
      done.dead.push([index, reason]);
    },
  }));
  return { items, done };
}
const idOf = (d: Delivery) => (d.envelope.record as { log: { id: string } }).log.id;

class Refused extends Error {
  code = "ERR";
  errno = "22021";
  constructor(readonly kind: Failure) {
    super("refused: private-content");
  }
}
const classify = (error: unknown) => (error as Refused).kind;

/** Fails every write that holds one of the bad ids. */
const rejecting = (kind: Failure, bad: string[]) => {
  const writes: number[] = [];
  return {
    writes,
    write: async (items: Delivery[]) => {
      writes.push(items.length);
      if (items.some((item) => bad.includes(idOf(item)))) throw new Refused(kind);
    },
  };
};

describe("writeBatch", () => {
  test("a batch that is written is confirmed, in one write", async () => {
    const { items, done } = batch(3);
    const store = rejecting("permanent", []);
    await writeBatch(items, store.write, classify, () => {});
    expect(done).toEqual({ acked: [0, 1, 2], retried: [], dead: [] });
    expect(store.writes).toEqual([3]);
  });

  test("a store that is down gets nothing confirmed and no one-by-one", async () => {
    const { items, done } = batch(3, 40);
    const store = rejecting("transient", ["0"]);
    await writeBatch(items, store.write, classify, () => {});
    expect(done).toEqual({ acked: [], retried: [0, 1, 2], dead: [] });
    expect(store.writes).toEqual([3]);
  });

  test("one refused row in 500 goes to DEAD and the 499 are confirmed", async () => {
    const { items, done } = batch(500);
    const store = rejecting("permanent", ["250"]);
    const lines: object[] = [];
    await writeBatch(items, store.write, classify, (line) => lines.push(line));
    expect(done.acked).toHaveLength(499);
    expect(done.dead).toEqual([[250, "22021"]]);
    expect(done.retried).toEqual([]);
    expect(JSON.stringify([lines, done.dead])).not.toContain("private-content");
  });

  test("an unknown failure is retried, and given up on the tenth attempt", async () => {
    for (const [attempt, dead] of [
      [9, 0],
      [10, 1],
    ]) {
      const { items, done } = batch(1, attempt);
      await writeBatch(items, rejecting("unknown", ["0"]).write, classify, () => {});
      expect([done.dead.length, done.retried.length]).toEqual([dead as number, 1 - (dead as number)]);
    }
  });

  test("an empty batch writes nothing", async () => {
    const store = rejecting("permanent", []);
    await writeBatch([], store.write, classify, () => {});
    expect(store.writes).toEqual([]);
  });

  test("a message that cannot be set aside or confirmed does not hold the others", async () => {
    for (const broken of ["dead", "ack"] as const) {
      const { items, done } = batch(5);
      const item = items[broken === "dead" ? 2 : 1] as Delivery;
      item[broken] = async () => {
        throw new Error("queue away");
      };
      const lines: object[] = [];
      await writeBatch(items, rejecting("permanent", ["2"]).write, classify, (line) => lines.push(line));
      expect(done.acked).toEqual(broken === "dead" ? [0, 1, 3, 4] : [0, 3, 4]);
      expect(JSON.stringify(lines)).toContain("ingester.delivery_failed");
    }
  });
});

describe("untilReady", () => {
  test("a migration that cannot be applied is not waited for", async () => {
    let calls = 0;
    await expect(
      untilReady(
        async () => {
          calls++;
          throw new MigrationError("0001_init.sql changed after it was applied");
        },
        new AbortController().signal,
        () => {},
        1,
      ),
    ).rejects.toThrow("0001_init.sql");
    expect(calls).toBe(1);
  });

  test("tries until the store answers, or until told to stop", async () => {
    let calls = 0;
    const ready = await untilReady(
      async () => {
        if (++calls < 3) throw new Error("not yet");
      },
      new AbortController().signal,
      () => {},
      1,
    );
    expect([ready, calls]).toEqual([true, 3]);
    const stop = new AbortController();
    const never = untilReady(
      async () => {
        throw new Error("down");
      },
      stop.signal,
      () => {},
      1,
    );
    stop.abort();
    expect(await never).toBe(false);
  });
});
