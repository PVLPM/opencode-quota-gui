import { describe, expect, it } from "vitest";
import { compactActivityCost, windowHeaderStats } from "../src/ui/usage-model";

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
      "Monitored 38%* usage",
    ]);
  });

  it("appends the recorded numbers to the monitored figure", () => {
    expect(
      windowHeaderStats({
        observedBurnPercentPoints: 62,
        recorded: { tokens: 12_900_000, unidentified: 0, cost: 3.92, incomplete: false },
      }),
    ).toEqual(["Monitored 62%* usage", "12.9M tokens", "≈ $3.92"]);
  });

  it("keeps a recorded zero distinguishable from an absent answer", () => {
    // Zero recorded tokens and no price is a measurement, not a missing read.
    expect(
      windowHeaderStats({
        observedBurnPercentPoints: 12,
        recorded: { tokens: 0, unidentified: 0, incomplete: false },
      }),
    ).toEqual(["Monitored 12%* usage", "0 tokens", "—"]);
    // No answer at all adds no number, so nothing reads as a zero.
    expect(windowHeaderStats({ observedBurnPercentPoints: 12, recorded: undefined })).toEqual([
      "Monitored 12%* usage",
    ]);
  });

  it("never rounds an unproven burn down to zero", () => {
    expect(windowHeaderStats({ observedBurnPercentPoints: 0.2, recorded: undefined })).toEqual([
      "Monitored <1%* usage",
    ]);
    expect(windowHeaderStats({ observedBurnPercentPoints: 0, recorded: undefined })).toEqual([
      "Monitored 0%* usage",
    ]);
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
