/// <reference types="bun-types" />
import { describe, expect, test } from "bun:test";
import { findPrice, PRICING, priceUsage } from "./pricing";
import type { Cost, Usage } from "./records";

type Overrides = Partial<Usage> & {
  providerName?: string | null;
  model?: string | null;
  endedAt?: Date;
};
const price = ({ providerName = "anthropic", model = "claude-opus-5-5", endedAt, ...counts }: Overrides) =>
  priceUsage({
    providerName,
    model,
    // A Wednesday, 12:00 UTC: off-peak for DeepSeek.
    endedAt: endedAt ?? new Date("2026-11-25T12:00:00Z"),
    usage: {
      input: 0,
      output: 0,
      cacheRead: null,
      cacheWrite: null,
      cacheWrite1h: null,
      reasoning: null,
      ...counts,
    },
  });
const usd = (cost: Cost) => (cost.usdMicros === null ? null : Number(cost.usdMicros) / 1_000_000);
const unknown = { usdMicros: null, pricingVersion: null };

describe("priceUsage", () => {
  test("known model, 1M input (0.5M of it cache read) and 1M output: the exact cost", () => {
    // 0.5M uncached × $4 + 0.5M cache read × $0.20 + 1M output × $20.
    expect(price({ input: 1_000_000, cacheRead: 500_000, output: 1_000_000 })).toEqual({
      usdMicros: 22_100_000n,
      pricingVersion: PRICING.version,
    });
  });

  test("cache writes and dated snapshots of the model", () => {
    const cost = price({
      model: "claude-opus-5-5-20261101",
      input: 300_000,
      cacheWrite: 100_000,
    });
    // 0.2M × $4 + 0.1M × $5.
    expect(usd(cost)).toBeCloseTo(1.3, 10);
  });

  test("the part written to the 1-hour cache costs its own price, the rest the 5-minute one", () => {
    const cost = price({
      input: 300_000,
      cacheWrite: 100_000,
      cacheWrite1h: 60_000,
    });
    // 0.2M × $4 + 0.04M × $5 + 0.06M × $8.
    expect(usd(cost)).toBeCloseTo(1.48, 10);
    // A 1-hour count larger than the write itself cannot be: only what was written is charged.
    expect(usd(price({ input: 100_000, cacheWrite: 100_000, cacheWrite1h: 900_000 }))).toBeCloseTo(0.8, 10);
    // A model without a 1-hour price charges it as a normal write.
    const openai = price({
      providerName: "openai",
      model: "gpt-6.2-sol",
      input: 100_000,
      cacheWrite: 100_000,
      cacheWrite1h: 100_000,
    });
    expect(usd(openai)).toBeCloseTo(0.25, 10);
  });

  test("an unknown model, missing counts or no tokens at all: the cost is unknown, never zero", () => {
    expect(price({ model: "mystery-1", input: 10, output: 5 })).toEqual(unknown);
    expect(price({ providerName: "moonshot_ai", model: "kimi-k3.1-pro", input: 10 })).toEqual(unknown);
    expect(price({ input: null, output: 5 })).toEqual(unknown);
    expect(price({ input: 10, output: null })).toEqual(unknown);
    expect(price({})).toEqual(unknown);
  });

  test("the provider must match; without a provider, the model alone decides", () => {
    expect(findPrice("openai", "claude-opus-5-5")).toBeNull();
    expect(findPrice(null, "gpt-6.2-sol")?.provider).toBe("openai");
  });

  test("OpenAI long context: above 272K input tokens the higher prices apply", () => {
    const sol = (input: number) =>
      usd(
        price({
          providerName: "openai",
          model: "gpt-6.2-sol",
          input,
          output: 1_000,
        }),
      );
    expect(sol(272_000)).toBeCloseTo(0.272 * 2 + 0.001 * 10, 10);
    expect(sol(272_001)).toBeCloseTo(0.272001 * 4 + 0.001 * 15, 10);
  });

  test("DeepSeek: peak prices on weekday peak hours, off-peak otherwise", () => {
    const flash = (at: string) =>
      usd(
        price({
          providerName: "deepseek",
          model: "deepseek-v4.1-flash",
          input: 1_000_000,
          output: 1_000_000,
          endedAt: new Date(at),
        }),
      );
    expect(flash("2026-11-25T02:30:00Z")).toBeCloseTo(1.5, 10); // Wednesday, peak
    expect(flash("2026-11-25T12:00:00Z")).toBeCloseTo(0.75, 10); // Wednesday, off-peak
    expect(flash("2026-11-28T02:30:00Z")).toBeCloseTo(0.75, 10); // Saturday
  });

  test("a model reached through OpenCode Go has the model's list price", () => {
    const flash = (model: string) => price({ providerName: "deepseek", model, input: 1_000, output: 100 });
    expect(usd(flash("opencode-go/deepseek-v4.1-flash"))).toBe(usd(flash("deepseek-v4.1-flash")));
    // Only the names listed: another route is another price until someone reads it.
    expect(flash("elsewhere/deepseek-v4.1-flash")).toEqual(unknown);
  });

  test("every price entry names its source and the date it was read", () => {
    for (const entry of PRICING.entries) {
      expect(entry.source).toMatch(/^https:\/\//);
      expect(entry.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test("cache counts that do not fit in the input make the cost unknown", () => {
    expect(price({ input: 10, output: 0, cacheWrite: 20 })).toEqual(unknown);
    expect(price({ input: 10, output: 1, cacheRead: 6, cacheWrite: 6 })).toEqual(unknown);
  });
});
