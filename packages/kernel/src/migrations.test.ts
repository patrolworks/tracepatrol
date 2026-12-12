/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { MigrationError, pending, statements } from "./migrations";

const file = (version: number, sha256 = `sha-${version}`) => ({
  version,
  name: `000${version}_x.sql`,
  sha256,
  sql: "select 1",
});

describe("pending migrations", () => {
  test("those not applied, in order", () => {
    const files = [file(3), file(1), file(2)];
    expect(pending(files, [{ version: 1, sha256: "sha-1" }])).toEqual([file(2), file(3)]);
    expect(
      pending(
        files,
        files.map(({ version, sha256 }) => ({ version, sha256 })),
      ),
    ).toEqual([]);
  });

  test("an applied file that changed is refused, by name", () => {
    expect(() => pending([file(1, "other")], [{ version: 1, sha256: "sha-1" }])).toThrow(
      new MigrationError("0001_x.sql changed after it was applied"),
    );
  });

  test("a database newer than the code is left as it is", () => {
    expect(
      pending(
        [file(1)],
        [
          { version: 1, sha256: "sha-1" },
          { version: 7, sha256: "later" },
        ],
      ),
    ).toEqual([]);
  });

  test("two files with one version are refused", () => {
    expect(() => pending([file(1), file(1)], [])).toThrow(MigrationError);
  });

  test("a file is cut at the breakpoints only", () => {
    expect(
      statements("create table a (x int);\n--> statement-breakpoint\ncreate table b (y text default ';');\n"),
    ).toEqual(["create table a (x int);", "create table b (y text default ';');"]);
  });
});
