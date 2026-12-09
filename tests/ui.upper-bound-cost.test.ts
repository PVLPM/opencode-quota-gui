import { describe, expect, it } from "vitest";

import type { CostedTokens } from "../src/contracts/dashboard";
import {
  costValueTitle,
  estimateNoteTitle,
  formatCostText,
  upperBoundNote,
} from "../src/ui/model-analytics";
import {
  activityCostText,
  activityModelLines,
  compactActivityCost,
  windowHeaderStats,
} from "../src/ui/usage-model";

/**
 * The owner-approved upper-bound marker, on every surface that prints a cost.
 *
 * A model with no catalog cache-read rate has its prompt-cache hits charged at
 * the input price, which real cache reads never exceed, so the figure can only
 * be too high: it prints `≤`. Excluded tokens are the opposite direction and
 * keep `≥`; a total that is both keeps `≥` and says both things in its title.
 * A missing cache-write rate is deliberately not a marker.
 */
function costed(overrides: Partial<CostedTokens> = {}): CostedTokens {
  return {
    input: 1_000,
    output: 0,
    reasoning: 0,
    cacheRead: 400,
    cacheWrite: 0,
    total: 1_400,
    apiEquivalentCostUsd: 1.23,
    unpricedTokens: 0,
    unknownTokens: 0,
    ...overrides,
  };
}

describe("upper-bound cost text", () => {
  it("prints an upper bound as ≤ and an exact price as ≈", () => {
    expect(formatCostText(costed({ upperBound: true }))).toBe("≤ $1.23");
    expect(formatCostText(costed())).toBe("≈ $1.23");
  });

  it("keeps a total that is also a lower bound a ≥", () => {
    const both = costed({ upperBound: true, unpricedTokens: 300 });
    expect(formatCostText(both)).toBe("≥ $1.23");
    // Both reasons reach the title, so neither direction is hidden.
    const title = costValueTitle(both, "groq/llama-3.3-70b-versatile");
    expect(title).toContain("300 unpriced tokens are excluded.");
    expect(title).toContain(
      "No cache-read price for groq/llama-3.3-70b-versatile; cache hits charged at the input price.",
    );
  });

  it("never marks an unpriced or free total as an upper bound", () => {
    expect(formatCostText(costed({ upperBound: true, apiEquivalentCostUsd: null }))).toBe(
      "Unpriced",
    );
    expect(
      formatCostText(
        costed({ upperBound: true, apiEquivalentCostUsd: 0, unpricedTokens: 0, unknownTokens: 0 }),
      ),
    ).toBe("Free");
  });

  it("names the model in the title and stays generic without one", () => {
    expect(upperBoundNote("claude-x")).toBe(
      "No cache-read price for claude-x; cache hits charged at the input price.",
    );
    expect(upperBoundNote()).toContain("at least one model");
    expect(costValueTitle(costed({ upperBound: true }), "claude-x")).toContain(
      "No cache-read price for claude-x",
    );
    expect(estimateNoteTitle(costed({ upperBound: true, apiEquivalentCostUsd: null }))).toContain(
      "cache hits charged at the input price.",
    );
  });

  it("leaves an exact total's title free of the marker sentence", () => {
    expect(costValueTitle(costed(), "claude-x")).not.toContain("cache-read price");
  });
});

describe("compact usage atoms", () => {
  it("prints the window header's cost atom as ≤", () => {
    const stats = windowHeaderStats({
      observedBurnPercentPoints: 12,
      recorded: { tokens: 1_400, unidentified: 0, cost: 1.23, incomplete: false, upperBound: true },
    });
    expect(stats).toContain("≤ $1.23");
    expect(
      compactActivityCost({ tokens: 1_400, apiEquivalentCostUsd: 1.23, upperBound: true }),
    ).toBe("≤ $1.23");
  });

  it("keeps the lower bound when a window is both", () => {
    expect(
      compactActivityCost({
        tokens: 1_400,
        apiEquivalentCostUsd: 1.23,
        incomplete: true,
        upperBound: true,
      }),
    ).toBe("≥ $1.23");
  });

  it("prints a recorded interval's cost as ≤", () => {
    expect(activityCostText(costed({ upperBound: true }), false)).toBe("≤ $1.23");
    expect(activityCostText(costed({ upperBound: true }), true)).toBe("≥ $1.23, partly unpriced");
  });
});

describe("per-model tooltip lines", () => {
  it("marks the model's own cost and names it in the note", () => {
    const interval = {
      index: 0,
      startMs: 0,
      endMs: 1,
      tokens: costed({ upperBound: true }),
      stepCount: 2,
      incomplete: false,
      models: [
        {
          modelId: "groq/llama-3.3-70b-versatile",
          tokens: costed({ upperBound: true }),
          stepCount: 2,
        },
        {
          modelId: "claude-sonnet-4-5",
          tokens: costed({ apiEquivalentCostUsd: 0.5 }),
          stepCount: 1,
        },
      ],
    };

    const lines = activityModelLines(interval);
    expect(lines.models).toEqual([
      "groq/llama-3.3-70b-versatile · 1.4k tokens · ≤ $1.23",
      "claude-sonnet-4-5 · 1.4k tokens · ≈ $0.50",
    ]);
    // Only the model that caused it is named, so the note never accuses the rest.
    expect(lines.upperBound).toBe(
      "No cache-read price for groq/llama-3.3-70b-versatile; cache hits charged at the input price.",
    );
  });

  it("adds no note when every model carries its own cache-read rate", () => {
    expect(
      activityModelLines({
        index: 0,
        startMs: 0,
        endMs: 1,
        tokens: costed(),
        stepCount: 1,
        incomplete: false,
        models: [{ modelId: "claude-sonnet-4-5", tokens: costed(), stepCount: 1 }],
      }).upperBound,
    ).toBeUndefined();
  });
});
