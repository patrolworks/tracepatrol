import { expect, test } from "bun:test";
import type { Recalled } from "@tracepatrol/kernel";
import { budget } from "./recall";

const hit = (text: string): Recalled => ({
  scope: "a",
  documentId: text,
  text,
  kind: null,
  occurredAt: new Date(),
  tags: [],
  sessionId: null,
  proofCount: 1,
  score: 0,
});

test("budget skips an item that does not fit and keeps the next", () => {
  const items = [hit("a".repeat(30)), hit("b".repeat(20)), hit("c".repeat(8))];
  expect(budget(items, 10)).toEqual([items[0], items[2]]);
});
test("budget counts UTF-8 bytes", () => {
  const items = [hit("é".repeat(4)), hit("x")];
  expect(budget(items, 2)).toEqual([items[0]]);
});
