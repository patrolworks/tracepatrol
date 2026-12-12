/**
 * The gateway prices every span that has a model and token counts. The conventions have no cost attribute.
 *
 * Rules:
 * - Every price is a provider's published API list price in USD per 1M tokens, with its source and the date it
 *   was read. No price is estimated or converted. A model that is not here has no cost (null), never zero.
 * - Token counts follow the conventions: input already includes cache reads and writes, and output already
 *   includes reasoning. Uncached input = input − cache read − cache write.
 * - The price is the list price even when the caller pays through a subscription: it is the equivalent API cost.
 *
 * Bump `PRICING.version` whenever a price changes; spans keep the version they were priced with.
 */

import type { Cost, Usage } from "./records";

export type Prices = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** A write kept for one hour, where the provider prices it apart. */
  cacheWrite1h?: number;
  /** Reasoning tokens when billed apart from output; absent means billed as output. */
  reasoning?: number;
};

export type PriceEntry = {
  provider: string;
  /** Exact model ids; an id ending in `*` matches by prefix (dated snapshots). */
  models: readonly string[];
  prices: Prices;
  /** Prices for a request whose input is above `aboveInputTokens`. */
  longContext?: { aboveInputTokens: number; prices: Prices };
  /** Prices in the provider's peak window (UTC); outside it, `prices`. */
  peak?: { isPeak(at: Date): boolean; prices: Prices };
  source: string;
  readOn: string;
};

/** DeepSeek peak: 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday. Chinese public holidays (off-peak there) are not modelled. */
function deepseekPeak(at: Date): boolean {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = at.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export const PRICING: { version: string; entries: readonly PriceEntry[] } = {
  version: "2026-11-28",
  entries: [
    {
      provider: "anthropic",
      models: ["claude-opus-5-5", "claude-opus-5-5-*"],
      prices: {
        input: 4,
        output: 20,
        cacheRead: 0.2,
        cacheWrite: 5,
        cacheWrite1h: 8,
      },
      source: "https://platform.claude.com/docs/en/about-claude/pricing",
      readOn: "2026-11-28",
    },
    {
      provider: "openai",
      models: ["gpt-6.2-sol", "gpt-6.2-sol-*"],
      // Cache write: the 30-minute retention ($2.50); 12-hour retention costs $5.
      prices: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
      longContext: {
        aboveInputTokens: 272_000,
        prices: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
      },
      source: "https://developers.openai.com/api/docs/pricing",
      readOn: "2026-11-27",
    },
    {
      provider: "deepseek",
      // `deepseek-flash` is the API id; the V4 Flash names route to the same model at the same price.
      // `opencode-go/` is how OpenCode names it: priced as the model's list price, like every other here.
      models: ["deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4-flash", "opencode-go/deepseek-v4.1-flash"],
      prices: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0.15 },
      peak: {
        isPeak: deepseekPeak,
        prices: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
      },
      source: "https://api-docs.deepseek.com/quick_start/pricing/",
      readOn: "2026-11-27",
    },
    // Not priced: moonshot_ai kimi-k3.1-pro. Its official price is in CNY only (platform.kimi.com, read
    // 2026-11-27); converting it would invent a USD price.
  ],
};

const matches = (pattern: string, model: string) =>
  pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : pattern === model;

/** The entry for a provider and model. Without a provider, only a model that one entry alone lists. */
export function findPrice(providerName: string | null, model: string | null, table = PRICING): PriceEntry | null {
  if (!model) return null;
  const candidates = table.entries.filter((e) => e.models.some((p) => matches(p, model)));
  if (providerName) {
    return candidates.find((e) => e.provider === providerName) ?? null;
  }
  return candidates.length === 1 ? (candidates[0] as PriceEntry) : null;
}

export type Priced = {
  providerName: string | null;
  model: string | null;
  usage: Usage;
  endedAt: Date;
};

const UNKNOWN: Cost = { usdMicros: null, pricingVersion: null };

/** Unknown without both totals, without any token, or without a price for the model. */
export function priceUsage({ providerName, model, usage, endedAt }: Priced, table = PRICING): Cost {
  const { input, output } = usage;
  if (input === null || output === null || input + output <= 0) return UNKNOWN;
  const entry = findPrice(providerName, model, table);
  if (!entry) return UNKNOWN;
  const prices =
    entry.longContext && input > entry.longContext.aboveInputTokens
      ? entry.longContext.prices
      : entry.peak?.isPeak(endedAt)
        ? entry.peak.prices
        : entry.prices;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  // The input includes the cache: counts that do not fit in it cannot be priced.
  if (cacheRead + cacheWrite > input) return UNKNOWN;
  const longWrite = Math.min(usage.cacheWrite1h ?? 0, cacheWrite);
  const uncached = input - cacheRead - cacheWrite;
  const reasoning = Math.min(usage.reasoning ?? 0, output);
  // USD per 1M tokens × tokens = micro-USD.
  const micros =
    uncached * prices.input +
    cacheRead * prices.cacheRead +
    (cacheWrite - longWrite) * prices.cacheWrite +
    longWrite * (prices.cacheWrite1h ?? prices.cacheWrite) +
    (prices.reasoning === undefined ? output : output - reasoning) * prices.output +
    (prices.reasoning === undefined ? 0 : reasoning * prices.reasoning);
  return {
    usdMicros: BigInt(Math.round(micros)),
    pricingVersion: table.version,
  };
}
