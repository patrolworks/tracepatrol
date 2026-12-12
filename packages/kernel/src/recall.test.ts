/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { BodyTooLarge, received } from "./body";
import { within } from "./deadline";
import { matchScore, queryWords } from "./recall";

describe("recall rules", () => {
  test("words of three letters or more, once, whatever their case", () => {
    expect(queryWords("Como é o Teste de teste_unit? %_ 'x' CI2")).toEqual(["como", "teste", "teste_unit", "ci2"]);
  });

  test("the score is the share of the words found", () => {
    expect(matchScore(["assert", "type"], "ASSERT the value")).toBe(0.5);
    expect(matchScore(["assert"], "nothing here")).toBe(0);
    expect(matchScore([], "anything")).toBe(0);
  });
});

describe("within", () => {
  test("gives what the work gives, or gives up with the signal", async () => {
    const never = () => new Promise<never>(() => {});
    expect(await within(AbortSignal.timeout(1000), async () => 1)).toBe(1);
    await expect(within(AbortSignal.timeout(20), never)).rejects.toThrow();
    let started = false;
    await expect(
      within(AbortSignal.abort(), async () => {
        started = true;
      }),
    ).rejects.toThrow();
    expect(started).toBe(false);
  });
});

describe("received", () => {
  const request = (body: ReadableStream | string) => new Request("http://x", { method: "POST", body });

  test("reads the body, and gives up on size or time", async () => {
    const read = (r: Request, max: number, ms = 1000) => received(r, max, AbortSignal.timeout(ms));
    expect(new TextDecoder().decode(await read(request("abc"), 10))).toBe("abc");
    await expect(read(request("abcdef"), 3)).rejects.toThrow(BodyTooLarge);
    let cancelled = false;
    const endless = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    await expect(read(request(endless), 10, 30)).rejects.toThrow();
    expect(cancelled).toBe(true);
  });
});
