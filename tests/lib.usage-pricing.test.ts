import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The one row-pricing helper and its accumulator, exercised against a pinned
 * synthetic snapshot.
 *
 * Every pipeline prices a row through `priceUsageRow`, so these cases are the
 * declaration of what each status means: a fully priced row, a row whose cache
 * hits fell back to the input rate (an upper bound), a partly priced row (a
 * lower bound), a route the snapshot knows without rates, a route it does not
 * know at all, and the opt-in recorded-cost fallback Analytics alone uses.
 */
vi.mock("../src/lib/modelsdev-pricing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/modelsdev-pricing.js")>();
  const PROVIDER = "usage-pricing-labs";
  const COSTS: Record<string, Record<string, number>> = {
    // Its own cache-read and cache-write rates: a complete, exact price.
    "cache-priced": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
    // No cache-read rate: prompt-cache hits are charged at the input rate.
    "cache-fallback": { input: 2, output: 4 },
    // A cache-read rate but no cache-write rate: the owner's rule says that is
    // not a marker, because those providers bill cache writes at input.
    "write-uncatalogued": { input: 2, output: 4, cache_read: 0.2 },
    // Input only, so output tokens have no applicable rate: a partial price.
    "input-only": { input: 2 },
    // Known model, no numeric rate at all: unpriced.
    "no-rates": {},
  };
  const key = (providerID: string, modelID: string) => `${providerID}\u0000${modelID}`;
  const known = new Set(Object.keys(COSTS).map((modelID) => key(PROVIDER, modelID)));
  const priced = new Set(
    Object.entries(COSTS)
      .filter(([, rates]) => Object.keys(rates).length > 0)
      .map(([modelID]) => key(PROVIDER, modelID)),
  );
  return {
    ...actual,
    hasProvider: (providerID: string) => providerID === PROVIDER || actual.hasProvider(providerID),
    isModelsDevProviderId: (providerID: string) =>
      providerID === PROVIDER || actual.isModelsDevProviderId(providerID),
    hasModel: (providerID: string, modelID: string) =>
      known.has(key(providerID, modelID)) || actual.hasModel(providerID, modelID),
    hasCost: (providerID: string, modelID: string) =>
      priced.has(key(providerID, modelID)) || actual.hasCost(providerID, modelID),
    lookupCost: (providerID: string, modelID: string) => {
      if (providerID !== PROVIDER) return actual.lookupCost(providerID, modelID);
      const rates = COSTS[modelID];
      return rates === undefined ? null : { ...rates };
    },
  };
});

import type { TokenBuckets } from "../src/lib/token-buckets.js";
import { calculateUsdFromTokenBuckets } from "../src/lib/token-cost.js";
import {
  addPricedUsageRow,
  createUsageCostAccumulator,
  finalizeUsageCost,
  mergeUsageCost,
  priceUsageRow,
  removePricedUsageRow,
  type UsageCostContribution,
} from "../src/lib/usage-pricing.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const PROVIDER = "usage-pricing-labs";

function tokens(counts: Partial<TokenBuckets>): TokenBuckets {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_write: 0,
    ...counts,
  };
}

describe("priceUsageRow statuses", () => {
  it("prices every token from the catalog and reports a complete price", () => {
    const priced = priceUsageRow({
      providerID: PROVIDER,
      modelID: "cache-priced",
      tokens: tokens({ input: 1_000, output: 100, cache_read: 10_000 }),
    });

    // 1,000 × $3 + 100 × $15 + 10,000 × $0.30, per million tokens.
    expect(priced.status).toBe("priced");
    expect(priced.pricedAny).toBe(true);
    expect(priced.costUsd).toBeCloseTo(0.0075, 10);
    expect(priced.total).toBe(11_100);
    expect(priced.unpricedTokens).toBe(0);
    expect(priced.unknownTokens).toBe(0);
    expect(priced.recordedCostUsd).toBe(0);
    expect(priced.upperBound).toBe(false);
  });

  it("reports a partly priced row with the token count it could not price", () => {
    const priced = priceUsageRow({
      providerID: PROVIDER,
      modelID: "input-only",
      tokens: tokens({ input: 1_000_000, output: 1_000_000 }),
    });

    expect(priced.status).toBe("partial");
    expect(priced.pricedAny).toBe(true);
    expect(priced.costUsd).toBe(2);
    expect(priced.unpricedTokens).toBe(1_000_000);
    expect(priced.upperBound).toBe(false);
  });

  it("reports a known route with no rates as unpriced, counting every token", () => {
    const priced = priceUsageRow({
      providerID: PROVIDER,
      modelID: "no-rates",
      tokens: tokens({ input: 400, output: 600 }),
    });

    expect(priced.status).toBe("unpriced");
    expect(priced.pricedAny).toBe(false);
    expect(priced.costUsd).toBe(0);
    expect(priced.unpricedTokens).toBe(1_000);
    expect(priced.unknownTokens).toBe(0);
  });

  it("reports an unresolvable route as unknown, counting every token", () => {
    const priced = priceUsageRow({
      providerID: PROVIDER,
      modelID: "not-in-the-snapshot",
      tokens: tokens({ input: 300, output: 200 }),
    });

    expect(priced.status).toBe("unknown");
    expect(priced.pricedAny).toBe(false);
    expect(priced.costUsd).toBe(0);
    expect(priced.unpricedTokens).toBe(0);
    expect(priced.unknownTokens).toBe(500);
  });
});

describe("the recorded-cost fallback option", () => {
  it("keeps an unpriced row unpriced unless the caller opts in", () => {
    const row = {
      providerID: PROVIDER,
      modelID: "no-rates",
      tokens: tokens({ input: 400, output: 600 }),
      recordedCostUsd: 0.5,
    };

    expect(priceUsageRow(row).status).toBe("unpriced");
    expect(priceUsageRow(row, { recordedCostFallback: true })).toMatchObject({
      status: "recorded_cost",
      costUsd: 0.5,
      pricedAny: true,
      recordedCostUsd: 0.5,
      recordedCostTokens: 1_000,
      // The recorded figure is the host's own money, not a rate calculation.
      upperBound: false,
    });
  });

  it("never adopts a recorded cost when the catalog priced the route", () => {
    const priced = priceUsageRow(
      {
        providerID: PROVIDER,
        modelID: "cache-priced",
        tokens: tokens({ input: 1_000 }),
        recordedCostUsd: 9,
      },
      { recordedCostFallback: true },
    );

    expect(priced.status).toBe("priced");
    expect(priced.costUsd).toBeCloseTo(0.003, 10);
    expect(priced.recordedCostUsd).toBe(0);
    expect(priced.recordedCostTokens).toBe(0);
  });

  it("treats a non-positive recorded cost as no evidence", () => {
    for (const recordedCostUsd of [0, -1, Number.NaN]) {
      expect(
        priceUsageRow(
          {
            providerID: PROVIDER,
            modelID: "no-rates",
            tokens: tokens({ input: 10 }),
            recordedCostUsd,
          },
          { recordedCostFallback: true },
        ).status,
      ).toBe("unpriced");
    }
  });
});

describe("the upper-bound marker", () => {
  it("marks a price whose cache hits were charged at the input rate", () => {
    const row = {
      providerID: PROVIDER,
      modelID: "cache-fallback",
      tokens: tokens({ input: 1_000, cache_read: 5_000 }),
    };

    const priced = priceUsageRow(row);
    expect(priced.status).toBe("priced");
    expect(priced.upperBound).toBe(true);
    // The marker never changes the number: 1,000 + 5,000 tokens at $2/M.
    expect(priced.costUsd).toBeCloseTo(0.012, 10);
    expect(priced.costUsd).toBeCloseTo(
      calculateUsdFromTokenBuckets(
        { input: 2, output: 4 },
        tokens({ input: 1_000, cache_read: 5_000 }),
      ),
      10,
    );
  });

  it("leaves a price exact when the model carries its own cache-read rate", () => {
    expect(
      priceUsageRow({
        providerID: PROVIDER,
        modelID: "cache-priced",
        tokens: tokens({ cache_read: 1_000 }),
      }).upperBound,
    ).toBe(false);
  });

  it("leaves cache writes charged at the input rate unmarked", () => {
    const priced = priceUsageRow({
      providerID: PROVIDER,
      modelID: "write-uncatalogued",
      tokens: tokens({ cache_read: 500, cache_write: 1_000 }),
    });

    // Only the missing cache-read rate is a marker; this row has one.
    expect(priced.upperBound).toBe(false);
    expect(priced.costUsd).toBeCloseTo((500 * 0.2 + 1_000 * 2) / 1_000_000, 10);
  });

  it("marks nothing when no cache-read token was recorded", () => {
    expect(
      priceUsageRow({
        providerID: PROVIDER,
        modelID: "cache-fallback",
        tokens: tokens({ input: 1_000 }),
      }).upperBound,
    ).toBe(false);
  });
});

function contribution(overrides: Partial<UsageCostContribution> = {}): UsageCostContribution {
  return {
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    pricedAny: true,
    costUsd: 0,
    unpricedTokens: 0,
    unknownTokens: 0,
    recordedCostUsd: 0,
    recordedCostTokens: 0,
    upperBound: false,
    ...overrides,
  };
}

describe("the shared cost accumulator", () => {
  it("sums rows into one recorded total", () => {
    const accumulator = createUsageCostAccumulator();
    addPricedUsageRow(
      accumulator,
      contribution({
        tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 100, cacheWrite: 0 },
        costUsd: 0.25,
      }),
    );
    addPricedUsageRow(
      accumulator,
      contribution({
        tokens: { input: 20, output: 1, reasoning: 2, cacheRead: 0, cacheWrite: 4 },
        costUsd: 0.75,
        unpricedTokens: 7,
        upperBound: true,
      }),
    );

    const total = finalizeUsageCost(accumulator);
    expect(total).toEqual({
      input: 30,
      output: 6,
      reasoning: 2,
      cacheRead: 100,
      cacheWrite: 4,
      total: 142,
      apiEquivalentCostUsd: 1,
      unpricedTokens: 7,
      unknownTokens: 0,
      upperBound: true,
    });
  });

  it("keeps a total with no priced row unpriced, never a measured zero", () => {
    const accumulator = createUsageCostAccumulator();
    addPricedUsageRow(
      accumulator,
      contribution({
        tokens: { input: 8, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        pricedAny: false,
        costUsd: 0,
        unknownTokens: 8,
      }),
    );

    const total = finalizeUsageCost(accumulator);
    expect(total.apiEquivalentCostUsd).toBe(null);
    expect(total.total).toBe(8);
    expect(total.unknownTokens).toBe(8);
    expect(total.upperBound).toBeUndefined();
  });

  it("removes a row exactly, including the upper-bound count", () => {
    const first = contribution({
      tokens: { input: 10, output: 0, reasoning: 0, cacheRead: 5, cacheWrite: 0 },
      costUsd: 0.5,
    });
    const second = contribution({
      tokens: { input: 3, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      costUsd: 0.25,
      upperBound: true,
    });

    const both = createUsageCostAccumulator();
    addPricedUsageRow(both, first);
    addPricedUsageRow(both, second);
    removePricedUsageRow(both, second);

    const alone = createUsageCostAccumulator();
    addPricedUsageRow(alone, first);

    const afterRemoval = finalizeUsageCost(both);
    expect(afterRemoval).toEqual(finalizeUsageCost(alone));
    // The marker is a count, so removing the only upper-bound row clears it.
    expect(afterRemoval.upperBound).toBeUndefined();
  });

  it("merges accumulators and keeps the one-hour cache-write split in the total", () => {
    const shortTtl = createUsageCostAccumulator();
    addPricedUsageRow(
      shortTtl,
      contribution({
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 100 },
        costUsd: 0.3,
      }),
    );
    const longTtl = createUsageCostAccumulator();
    addPricedUsageRow(
      longTtl,
      contribution({
        tokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 10,
          cacheWrite1h: 40,
        },
        costUsd: 0.9,
      }),
    );

    mergeUsageCost(shortTtl, longTtl);
    const total = finalizeUsageCost(shortTtl);
    // Both TTLs are cache writes in the recorded total; only pricing splits them.
    expect(total.cacheWrite).toBe(150);
    expect(total.total).toBe(150);
    expect(total.apiEquivalentCostUsd).toBeCloseTo(1.2, 10);
  });

  it("carries recorded-cost provenance only when a fallback row contributed", () => {
    const accumulator = createUsageCostAccumulator();
    addPricedUsageRow(
      accumulator,
      contribution({
        tokens: { input: 5, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        costUsd: 0.4,
      }),
    );
    expect(finalizeUsageCost(accumulator).recordedCostUsd).toBeUndefined();

    addPricedUsageRow(
      accumulator,
      contribution({
        tokens: { input: 0, output: 6, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        costUsd: 0.6,
        recordedCostUsd: 0.6,
        recordedCostTokens: 6,
      }),
    );
    expect(finalizeUsageCost(accumulator)).toMatchObject({
      apiEquivalentCostUsd: 1,
      recordedCostUsd: 0.6,
      recordedCostTokens: 6,
    });
  });
});
