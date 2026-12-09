/**
 * Prices the same token total by how it was served. The owner reported these by
 * hand: a prompt cache read is far cheaper than fresh input, so a run that is
 * 99% reads must not cost what a run that is 0% reads costs, and a one-hour
 * cache write costs 2× the base input rate rather than the catalog's
 * five-minute `cache_write`.
 *
 * The expectations pin models.dev `anthropic/claude-sonnet-4-5` (3.00 input,
 * 15.00 output, 0.30 cache read, 3.75 cache write, USD per million). A pricing
 * refresh that changes those rates has to update this file with them.
 */
import { describe, expect, it } from "vitest";

import { lookupCost } from "../src/lib/modelsdev-pricing.js";
import { calculateUsdFromTokenBuckets } from "../src/lib/token-cost.js";

function sonnetRates() {
  const rates = lookupCost("anthropic", "claude-sonnet-4-5");
  if (rates === null) throw new Error("models.dev has no price for claude-sonnet-4-5");
  return rates;
}

/** 100k prompt tokens, of which `share` were served from the prompt cache. */
function promptAtCacheReadShare(share: number) {
  const cacheRead = 100_000 * share;
  return {
    input: 100_000 - cacheRead,
    output: 0,
    reasoning: 0,
    cache_read: cacheRead,
    cache_write: 0,
  };
}

describe("token cost by cache-read share", () => {
  it("pins the catalog rates the expectations below are computed from", () => {
    const rates = sonnetRates();
    expect({
      input: rates.input,
      cache_read: rates.cache_read,
      cache_write: rates.cache_write,
    }).toEqual({ input: 3, cache_read: 0.3, cache_write: 3.75 });
  });

  it("gives distinct costs for the same total at 0%, 90% and 99% cache reads", () => {
    const rates = sonnetRates();
    const none = calculateUsdFromTokenBuckets(rates, promptAtCacheReadShare(0));
    const ninety = calculateUsdFromTokenBuckets(rates, promptAtCacheReadShare(0.9));
    const ninetyNine = calculateUsdFromTokenBuckets(rates, promptAtCacheReadShare(0.99));

    expect(none).toBeCloseTo(0.3, 10);
    expect(ninety).toBeCloseTo(0.057, 10);
    expect(ninetyNine).toBeCloseTo(0.0327, 10);
    expect(new Set([none, ninety, ninetyNine]).size).toBe(3);
    expect(none).toBeGreaterThan(ninety);
    expect(ninety).toBeGreaterThan(ninetyNine);
  });

  it("keeps 99.99% and 0% cache reads apart at the same total", () => {
    const rates = sonnetRates();
    const none = calculateUsdFromTokenBuckets(rates, promptAtCacheReadShare(0));
    const almostAll = calculateUsdFromTokenBuckets(rates, promptAtCacheReadShare(0.9999));

    expect(none).toBeCloseTo(0.3, 10);
    expect(almostAll).toBeCloseTo(0.030027, 10);
    expect(none - almostAll).toBeGreaterThan(0.26);
  });
});

describe("one-hour cache writes", () => {
  it("prices a 1h write at twice the base input rate, not the 5m rate", () => {
    const rates = sonnetRates();
    const write = (bucket: "cache_write" | "cache_write_1h") =>
      calculateUsdFromTokenBuckets(rates, {
        input: 0,
        output: 0,
        reasoning: 0,
        cache_read: 0,
        cache_write: 0,
        [bucket]: 1_000_000,
      });

    // 1M five-minute cache-write tokens keep the catalog's 3.75; the same 1M
    // one-hour tokens bill at 2 × 3.00.
    expect(write("cache_write")).toBeCloseTo(3.75, 10);
    expect(write("cache_write_1h")).toBeCloseTo(6, 10);
  });

  it("leaves a 1h write unpriced when the model has no base input rate", () => {
    const unpriced = calculateUsdFromTokenBuckets(
      { output: 10 },
      { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, cache_write_1h: 1_000 },
    );
    expect(unpriced).toBe(0);
  });
});
