import { describe, expect, it } from "vitest";
import {
  activityModelLines,
  compactActivityCost,
  USAGE_MONITORED_LEGEND_TEXT,
  USAGE_TOOLTIP_MODEL_LIMIT,
  windowHeaderStats,
} from "../src/ui/usage-model";

/**
 * The window header has one line for cost, so the notation has to carry the
 * whole uncertainty: a complete price, a lower bound, an unpriced total, a
 * priced zero, or nothing recorded. These cases exist because the header used
 * to omit the cost entirely whenever the enrichment payload was absent, which
 * made "no price" look like "no cost".
 */
describe("compact window cost notation", () => {
  it("marks a complete price with the approximate sign", () => {
    expect(
      compactActivityCost({ tokens: 12_900_000, apiEquivalentCostUsd: 3.92, incomplete: false }),
    ).toBe("≈ $3.92");
  });

  it("keeps a partial total a lower bound", () => {
    expect(
      compactActivityCost({ tokens: 1_200, apiEquivalentCostUsd: 1.1, incomplete: true }),
    ).toBe("≥ $1.10");
  });

  it("says a recorded total is unpriced instead of printing a price", () => {
    expect(
      compactActivityCost({ tokens: 4_000, apiEquivalentCostUsd: undefined, incomplete: false }),
    ).toBe("Unpriced");
    expect(
      compactActivityCost({
        tokens: 4_000,
        apiEquivalentCostUsd: Number.POSITIVE_INFINITY,
        incomplete: true,
      }),
    ).toBe("Unpriced");
  });

  it("distinguishes a priced zero from nothing recorded", () => {
    expect(compactActivityCost({ tokens: 900, apiEquivalentCostUsd: 0, incomplete: false })).toBe(
      "Free",
    );
    expect(
      compactActivityCost({ tokens: 0, apiEquivalentCostUsd: undefined, incomplete: false }),
    ).toBe("—");
  });
});

/**
 * The header's right side is built from two independent reads: the monitored
 * burn comes from the stored quota history, the tokens and cost from the
 * enrichment. A card whose enrichment never answered still measured its
 * allowance, so the burn has to print on its own; a recorded zero has to stay
 * different from an absent answer.
 */
describe("window header stats", () => {
  it("prints the monitored figure with no enrichment at all", () => {
    expect(windowHeaderStats({ observedBurnPercentPoints: 38.4, recorded: undefined })).toEqual([
      "Monitored 38% usage",
    ]);
  });

  it("appends the recorded numbers to the monitored figure", () => {
    expect(
      windowHeaderStats({
        observedBurnPercentPoints: 62,
        recorded: { tokens: 12_900_000, unidentified: 0, cost: 3.92, incomplete: false },
      }),
    ).toEqual(["Monitored 62% usage", "12.9M tokens", "≈ $3.92"]);
  });

  it("keeps a recorded zero distinguishable from an absent answer", () => {
    // Zero recorded tokens and no price is a measurement, not a missing read.
    expect(
      windowHeaderStats({
        observedBurnPercentPoints: 12,
        recorded: { tokens: 0, unidentified: 0, incomplete: false },
      }),
    ).toEqual(["Monitored 12% usage", "0 tokens", "—"]);
    // No answer at all adds no number, so nothing reads as a zero.
    expect(windowHeaderStats({ observedBurnPercentPoints: 12, recorded: undefined })).toEqual([
      "Monitored 12% usage",
    ]);
  });

  it("never rounds an unproven burn down to zero", () => {
    expect(windowHeaderStats({ observedBurnPercentPoints: 0.2, recorded: undefined })).toEqual([
      "Monitored <1% usage",
    ]);
    expect(windowHeaderStats({ observedBurnPercentPoints: 0, recorded: undefined })).toEqual([
      "Monitored 0% usage",
    ]);
  });

  it("names the monitored figure without a marker glyph", () => {
    // The shared legend defines the figure and the header repeats that sentence
    // as its title, so no asterisk has to stand in for the definition.
    const stats = windowHeaderStats({ observedBurnPercentPoints: 16, recorded: undefined }) ?? [];
    expect(stats).toEqual(["Monitored 16% usage"]);
    for (const part of stats) expect(part).not.toContain("*");
    expect(USAGE_MONITORED_LEGEND_TEXT).not.toContain("*");
    expect(USAGE_MONITORED_LEGEND_TEXT).toContain("consumption observed");
  });

  it("reads a partial total as a lower bound", () => {
    expect(
      windowHeaderStats({
        observedBurnPercentPoints: null,
        recorded: { tokens: 1_000, unidentified: 200, cost: 1.1, incomplete: true },
      }),
    ).toEqual(["1.2k tokens", "≥ $1.10"]);
  });

  it("has no header at all with neither a measurement nor a recording", () => {
    expect(windowHeaderStats({ observedBurnPercentPoints: null, recorded: undefined })).toBe(
      undefined,
    );
  });
});

/**
 * The interval tooltip lists what the interval recorded per model: its token
 * count and that model's API-equivalent cost, in the same notation the window
 * header uses. The rows are counts from one read, never a share of the observed
 * change (attribution stays deferred, D7.2), and a long tail is summarised
 * instead of pushing the tooltip past the chart it belongs to.
 */
describe("interval per-model lines", () => {
  const tokens = (total: number, apiEquivalentCostUsd: number | null = total / 1_000_000) => ({
    input: total,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total,
    apiEquivalentCostUsd,
    unpricedTokens: 0,
    unknownTokens: 0,
  });
  const interval = (
    models: { modelId: string; tokens: ReturnType<typeof tokens>; stepCount: number }[],
    unidentifiedTokens?: number,
  ) => ({
    index: 0,
    startMs: 0,
    endMs: 1,
    tokens: tokens(
      models.reduce((sum, model) => sum + model.tokens.total, 0),
      models.reduce((sum, model) => sum + (model.tokens.apiEquivalentCostUsd ?? 0), 0),
    ),
    stepCount: models.reduce((sum, model) => sum + model.stepCount, 0),
    incomplete: false,
    ...(unidentifiedTokens === undefined ? {} : { unidentifiedTokens }),
    models,
  });

  it("prints one compact line per model with its tokens and cost, heaviest first", () => {
    expect(
      activityModelLines(
        interval([
          { modelId: "gpt-5.2-codex", tokens: tokens(21_000_000), stepCount: 26 },
          { modelId: "gpt-5.2", tokens: tokens(8_200_000), stepCount: 11 },
        ]),
      ),
    ).toEqual({
      models: ["gpt-5.2-codex · 21.0M tokens · ≈ $21.00", "gpt-5.2 · 8.2M tokens · ≈ $8.20"],
    });
  });

  it("keeps a model's own partial price a lower bound instead of a total", () => {
    const unpriced = { ...tokens(4_000, 0.4), unpricedTokens: 1_000 };
    expect(
      activityModelLines(interval([{ modelId: "claude-opus-5-5", tokens: unpriced, stepCount: 2 }]))
        .models,
    ).toEqual(["claude-opus-5-5 · 4.0k tokens · ≥ $0.40"]);
  });

  it("says a model recorded no price instead of printing a number", () => {
    expect(
      activityModelLines(
        interval([
          { modelId: "local-model", tokens: tokens(9_000, null), stepCount: 1 },
          { modelId: "free-model", tokens: tokens(1_000, 0), stepCount: 1 },
        ]),
      ).models,
    ).toEqual(["local-model · 9.0k tokens · Unpriced", "free-model · 1.0k tokens · Free"]);
  });

  it("summarises the models the limit leaves out instead of hiding them", () => {
    const models = [700_000, 600_000, 500_000, 400_000, 300_000, 200_000, 100_000].map(
      (total, index) => ({ modelId: `model-${7 - index}`, tokens: tokens(total), stepCount: 1 }),
    );
    const lines = activityModelLines(interval(models));
    expect(lines.models).toHaveLength(USAGE_TOOLTIP_MODEL_LIMIT);
    expect(lines.models.at(-1)).toBe("model-3 · 300k tokens · ≈ $0.30");
    // The summary carries the same two numbers for the models it stands in for.
    expect(lines.more).toBe("+2 more · 300k tokens · ≈ $0.30");
  });

  it("keeps a summarised tail a lower bound when one of its rows is unpriced", () => {
    const models = [700_000, 600_000, 500_000, 400_000, 300_000].map((total, index) => ({
      modelId: `model-${6 - index}`,
      tokens: tokens(total),
      stepCount: 1,
    }));
    models.push(
      { modelId: "unpriced-model", tokens: tokens(200_000, null), stepCount: 1 },
      {
        modelId: "partly-priced",
        tokens: { ...tokens(100_000, 0.05), unpricedTokens: 500 },
        stepCount: 1,
      },
    );
    // The priced part of the tail still shows; the missing price makes it `>=`.
    expect(activityModelLines(interval(models)).more).toBe("+2 more · 300k tokens · ≥ $0.05");
  });

  it("prints no summary line when every model fits", () => {
    expect(
      activityModelLines(
        interval([
          { modelId: "a", tokens: tokens(2_000), stepCount: 1 },
          { modelId: "b", tokens: tokens(1_000), stepCount: 1 },
        ]),
      ).more,
    ).toBeUndefined();
  });

  it("names tokens whose model was never recorded as their own line", () => {
    const lines = activityModelLines(
      interval(
        [{ modelId: "claude-sonnet-4-5", tokens: tokens(1_500_000), stepCount: 3 }],
        120_000,
      ),
    );
    // The unnamed tokens stay beside the rows: a model row never claims them,
    // and they carry no price because no model identity could price them.
    expect(lines.models).toEqual(["claude-sonnet-4-5 · 1.5M tokens · ≈ $1.50"]);
    expect(lines.unidentified).toBe("unidentified · 120k tokens");
  });

  it("adds nothing for an interval that lists no model", () => {
    expect(
      activityModelLines({
        index: 0,
        startMs: 0,
        endMs: 1,
        tokens: tokens(0),
        stepCount: 0,
        incomplete: false,
      }),
    ).toEqual({ models: [] });
  });
});
