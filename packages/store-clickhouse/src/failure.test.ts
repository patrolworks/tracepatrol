/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { classifyClickHouse } from "./index";

const server = (code: number) => Object.assign(new Error("x"), { code: String(code) });

describe("classifyClickHouse", () => {
  test("what passes with time or an operator's fix waits", () => {
    for (const error of [
      Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("x"), { code: "ECONNRESET" }),
      new Error("Timeout error."),
      server(516), // authentication
      server(60), // table missing
      server(252), // too many parts
      server(241), // memory limit
    ])
      expect(classifyClickHouse(error)).toBe("transient");
  });

  test("a value the database refuses is the record's own fault", () => {
    for (const code of [6, 27, 41, 53, 70, 72, 117]) expect(classifyClickHouse(server(code))).toBe("permanent");
  });

  test("anything else is not known", () => {
    expect(classifyClickHouse(server(999999))).toBe("unknown");
    expect(classifyClickHouse("nope")).toBe("unknown");
  });
});
