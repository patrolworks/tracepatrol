import { describe, expect, test } from "bun:test";
import { sessionOf } from "./session";

describe("sessionOf", () => {
  test("conversation id, then session.id, then the trace id", () => {
    const both = { "gen_ai.conversation.id": "o/r#1", "session.id": "s-1" };
    expect(sessionOf(both, "t1")).toBe("o/r#1");
    expect(sessionOf({ "session.id": "s-1" }, "t1")).toBe("s-1");
    expect(sessionOf({}, "t1")).toBe("t1");
  });

  test("blank or non-string values do not count, and there may be none at all", () => {
    expect(sessionOf({ "gen_ai.conversation.id": "  ", "session.id": 7 }, "t1")).toBe("t1");
    expect(sessionOf({}, null)).toBeNull();
  });
});
