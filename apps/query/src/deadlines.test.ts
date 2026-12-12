/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { DEADLINES } from "./deadlines";

/** Measured on the installed index with the producer's real questions: 6.8 to 8.4 s when it is cold, 0.5 s warm. */
const SLOWEST_SEEN_MS = 8_400;
/** What the producer waits for an answer before it gives up. */
const CALLER_WAITS_MS = 15_000;

describe("query deadlines", () => {
  test("a cold index still answers", () => {
    expect(DEADLINES.indexMs).toBeGreaterThan(SLOWEST_SEEN_MS + 1_000);
  });

  test("the documents still have time to answer when the index does not", () => {
    expect(DEADLINES.requestMs - DEADLINES.indexMs).toBeGreaterThanOrEqual(2_000);
  });

  test("the answer leaves before the caller gives up, and before the server drops the connection", () => {
    expect(DEADLINES.requestMs).toBeLessThan(CALLER_WAITS_MS);
    expect(DEADLINES.idleSeconds * 1000).toBeGreaterThan(DEADLINES.requestMs);
  });
});
