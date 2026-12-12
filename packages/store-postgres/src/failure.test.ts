/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { classifyPostgres } from "./index";

const state = (errno: string) => Object.assign(new Error("x"), { code: "ERR_POSTGRES_SERVER_ERROR", errno });
const driver = (code: string) => Object.assign(new Error("x"), { code });

describe("classifyPostgres", () => {
  test("connection, resources, credentials and a missing migration wait", () => {
    for (const errno of ["08006", "53300", "57P01", "40001", "28P01", "3D000", "55P03", "42P01", "42703", "42501"])
      expect(classifyPostgres(state(errno))).toBe("transient");
    for (const code of ["ECONNREFUSED", "ERR_POSTGRES_CONNECTION_CLOSED", "ERR_POSTGRES_CONNECTION_TIMEOUT"])
      expect(classifyPostgres(driver(code))).toBe("transient");
  });

  test("data the database refuses is the record's own fault", () => {
    for (const errno of ["22021", "22P05", "23503", "23514"]) expect(classifyPostgres(state(errno))).toBe("permanent");
  });

  test("anything else is not known", () => {
    expect(classifyPostgres(state("XX000"))).toBe("unknown");
    expect(classifyPostgres(new Error("x"))).toBe("unknown");
    expect(classifyPostgres("x")).toBe("unknown");
  });
});
