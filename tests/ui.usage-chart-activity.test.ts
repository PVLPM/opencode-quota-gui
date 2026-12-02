import { describe, expect, it } from "vitest";
import type { CostedTokens } from "../src/contracts/dashboard.js";
import type { UsageActivityIntervalTotals } from "../src/contracts/usage.js";
import { mergeUsageIntervalActivity } from "../src/ui/usage-chart-activity.js";

/**
 * A step's recorded activity is the sum of the intervals that close inside it.
 * The totals are recorded quantities added to recorded quantities: a partial
 * price stays a lower bound, a model is never printed twice, and a step with no
 * interval has no totals at all instead of a measured zero.
 */

function tokens(total: number, costUsd: number | null, unpricedTokens = 0): CostedTokens {
  return {
    input: total,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    total,
    apiEquivalentCostUsd: costUsd,
    unpricedTokens,
    unknownTokens: 0,
  };
}

function entry(input: {
  index: number;
  tokens: CostedTokens;
  stepCount?: number;
  incomplete?: boolean;
  unidentifiedTokens?: number;
  models?: UsageActivityIntervalTotals["models"];
}): UsageActivityIntervalTotals {
  return {
    index: input.index,
    startMs: input.index * 1_000,
    endMs: (input.index + 1) * 1_000,
    tokens: input.tokens,
    stepCount: input.stepCount ?? 1,
    incomplete: input.incomplete ?? false,
    ...(input.unidentifiedTokens === undefined
      ? {}
      : { unidentifiedTokens: input.unidentifiedTokens }),
    ...(input.models === undefined ? {} : { models: input.models }),
  };
}

const SPAN = { startMs: 0, endMs: 4_000 };

describe("usage step activity", () => {
  it("has no totals at all when no interval closed inside the step", () => {
    expect(mergeUsageIntervalActivity({ entries: [], span: SPAN, index: 2 })).toBeUndefined();
  });

  it("adds the step's intervals and keeps the step's own span", () => {
    const merged = mergeUsageIntervalActivity({
      entries: [
        entry({ index: 3, tokens: tokens(1_000, 0.5) }),
        entry({ index: 4, tokens: tokens(2_000, 1) }),
      ],
      span: SPAN,
      index: 2,
    });

    expect(merged?.startMs).toBe(SPAN.startMs);
    expect(merged?.endMs).toBe(SPAN.endMs);
    expect(merged?.index).toBe(2);
    expect(merged?.tokens.total).toBe(3_000);
    expect(merged?.tokens.apiEquivalentCostUsd).toBe(1.5);
    expect(merged?.stepCount).toBe(2);
    expect(merged?.incomplete).toBe(false);
  });

  it("keeps a partly unpriced sum a lower bound", () => {
    const merged = mergeUsageIntervalActivity({
      entries: [
        entry({ index: 0, tokens: tokens(1_000, 0.5) }),
        entry({ index: 1, tokens: tokens(2_000, null), incomplete: true, unidentifiedTokens: 200 }),
      ],
      span: SPAN,
      index: 0,
    });

    // One interval had no price, so the sum never claims to be complete.
    expect(merged?.tokens.apiEquivalentCostUsd).toBe(0.5);
    expect(merged?.incomplete).toBe(true);
    expect(merged?.unidentifiedTokens).toBe(200);
  });

  it("merges per-model lines by identity and keeps them heaviest first", () => {
    const model = (modelId: string, total: number, costUsd: number) => ({
      modelId,
      providerId: "openai",
      tokens: tokens(total, costUsd),
      stepCount: 1,
    });
    const merged = mergeUsageIntervalActivity({
      entries: [
        entry({
          index: 0,
          tokens: tokens(3_000, 3),
          models: [model("big", 1_000, 1), model("small", 500, 0.5)],
        }),
        entry({ index: 1, tokens: tokens(2_000, 2), models: [model("big", 1_000, 1)] }),
      ],
      span: SPAN,
      index: 0,
    });

    // `big` appears in both intervals: one line, its two contributions added.
    expect(merged?.models).toEqual([
      { modelId: "big", providerId: "openai", tokens: tokens(2_000, 2), stepCount: 2 },
      { modelId: "small", providerId: "openai", tokens: tokens(500, 0.5), stepCount: 1 },
    ]);
  });
});
