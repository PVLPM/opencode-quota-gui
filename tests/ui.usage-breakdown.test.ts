/**
 * Usage breakdown grouping: per window in `current`, per billing pool in a
 * finite range, and the one flat list when there is nothing to group.
 *
 * The pool ordinal is the host's (from the attribution rules); this file pins
 * what the view does with it: never sum overlapping windows, keep every group
 * headed, and keep usage no group shows visible.
 */
import { describe, expect, it } from "vitest";
import type { CostedTokens } from "../src/contracts/dashboard.js";
import type { RowId } from "../src/contracts/identity.js";
import type {
  UsageAccountActivityRecorded,
  UsageActivityIntervalTotals,
  UsageActivityModelTotals,
  UsageActivityWindowTotals,
  UsageInterval,
  UsageWindowSeries,
} from "../src/contracts/usage.js";
import { groupTokenTotal, planUsageBreakdown } from "../src/ui/usage-breakdown.js";
import { windowHeaderStats } from "../src/ui/usage-model-no-intl.js";

function tokens(total: number, cost: number | null): CostedTokens {
  return {
    input: total,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total,
    apiEquivalentCostUsd: cost,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

function model(
  modelId: string,
  total: number,
  cost: number | null,
  stepCount = 1,
): UsageActivityModelTotals {
  return { modelId, tokens: tokens(total, cost), stepCount };
}

function intervalTotals(
  index: number,
  startMs: number,
  endMs: number,
  total: number,
  cost: number | null,
  models: UsageActivityModelTotals[],
): UsageActivityIntervalTotals {
  return {
    index,
    startMs,
    endMs,
    tokens: tokens(total, cost),
    stepCount: models.length,
    incomplete: false,
    ...(models.length === 0 ? {} : { models }),
  };
}

function activityWindow(
  rowId: string,
  pool: number | undefined,
  intervals: UsageActivityIntervalTotals[],
): UsageActivityWindowTotals {
  return {
    rowId: rowId as RowId,
    ...(pool === undefined ? {} : { pool }),
    intervals,
  };
}

function plotted(startMs: number, endMs: number): UsageInterval {
  return {
    fromPoint: 0,
    toPoint: 0,
    startMs,
    endMs,
    previousRemainingPercent: 100,
    currentRemainingPercent: 100,
    link: "observed",
    burnPercentPoints: 0,
    attributedBurnPercentPoints: 0,
    unattributedBurnPercentPoints: 0,
    activity: [],
  };
}

function chartWindow(rowId: string, label: string, intervalCount: number): UsageWindowSeries {
  return {
    rowId: rowId as RowId,
    label,
    measurement: "provider-observed",
    axis: { startMs: 0, endMs: intervalCount * 10 },
    coverage: { observedMs: intervalCount * 10, sampleCount: intervalCount },
    points: [],
    links: [],
    intervals: Array.from({ length: intervalCount }, (_, index) =>
      plotted(index * 10, (index + 1) * 10),
    ),
    totals: {
      observedBurnPercentPoints: 0,
      attributedBurnPercentPoints: 0,
      unattributedBurnPercentPoints: 0,
    },
    breakdown: [],
  };
}

function recordedActivity(
  overrides: Partial<UsageAccountActivityRecorded> = {},
): UsageAccountActivityRecorded {
  return {
    accountKey: "card",
    providerId: "claude-agent",
    state: "recorded",
    scope: "provider",
    sources: ["opencode"],
    tokens: tokens(150, 1.5),
    stepCount: 3,
    incomplete: false,
    windows: [],
    ...overrides,
  };
}

describe("usage breakdown grouping", () => {
  it("heads every window in the live range and totals each window alone", () => {
    const fiveHour = chartWindow("five_hour", "5h limit", 2);
    const weekly = chartWindow("weekly", "Weekly", 2);
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        models: [model("claude-sonnet", 170, 1.7, 3)],
        windows: [
          activityWindow("five_hour", 0, [
            intervalTotals(0, 0, 10, 100, 1, [model("claude-sonnet", 100, 1)]),
            intervalTotals(1, 10, 20, 50, 0.5, [model("claude-haiku", 50, 0.5)]),
          ]),
          activityWindow("weekly", 0, [
            intervalTotals(0, 0, 10, 70, 0.7, [model("claude-sonnet", 70, 0.7)]),
          ]),
        ],
      }),
      windows: [fiveHour, weekly],
      range: "current",
      retained: false,
    });

    expect(plan.flat).toBe(false);
    expect(plan.groups.map((group) => group.title)).toEqual(["5h limit", "Weekly"]);
    // Group totals are the window's own intervals, never the card's merged total.
    expect(plan.groups[0]?.totals?.tokens).toBe(150);
    expect(plan.groups[1]?.totals?.tokens).toBe(70);
    expect(plan.groups[0]?.models.map((row) => row.modelId)).toEqual([
      "claude-sonnet",
      "claude-haiku",
    ]);
  });

  it("keeps a narrowed window its own group in the live range", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        windows: [
          activityWindow("weekly", 0, [intervalTotals(0, 0, 10, 100, 1, [])]),
          activityWindow("fable", 0, [intervalTotals(0, 0, 10, 40, 0.4, [])]),
        ],
      }),
      windows: [chartWindow("weekly", "Weekly", 1), chartWindow("fable", "Fable weekly", 1)],
      range: "current",
      retained: false,
    });

    // In the live range every window is its own epoch and its own chart header,
    // even when a finite range would fold the narrowed one into the pool.
    expect(plan.groups.map((group) => group.title)).toEqual(["Weekly", "Fable weekly"]);
  });

  it("heads a window that recorded nothing, but not one that could not be read", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        windows: [
          activityWindow("weekly", 0, [
            intervalTotals(0, 0, 10, 100, 1, [model("claude-sonnet", 100, 1)]),
          ]),
          activityWindow("five_hour", 0, [intervalTotals(0, 0, 10, 0, null, [])]),
        ],
      }),
      windows: [
        chartWindow("five_hour", "5h limit", 1),
        chartWindow("weekly", "Weekly", 1),
        chartWindow("code_review", "Code review", 1),
      ],
      range: "current",
      retained: false,
    });

    expect(plan.groups.map((group) => [group.title, group.totals?.tokens])).toEqual([
      ["5h limit", 0],
      ["Weekly", 100],
    ]);
  });

  it("lists a model once when only some intervals name its provider", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        windows: [
          activityWindow("weekly", 0, [
            intervalTotals(0, 0, 10, 60, 0.6, [model("claude-sonnet", 60, 0.6)]),
            intervalTotals(1, 10, 20, 40, 0.4, [
              { ...model("claude-sonnet", 40, 0.4), providerId: "claude-agent" },
            ]),
          ]),
        ],
      }),
      windows: [chartWindow("weekly", "Weekly", 2)],
      range: "current",
      retained: false,
    });

    expect(plan.groups[0]?.models).toEqual([model("claude-sonnet", 100, 1, 2)]);
  });

  it("never sums the windows of one pool in a finite range", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        windows: [
          activityWindow("five_hour", 0, [
            intervalTotals(0, 0, 10, 60, 0.6, [model("claude-sonnet", 60, 0.6)]),
          ]),
          // The weekly read is the most complete view of the shared pool.
          activityWindow("weekly", 0, [
            intervalTotals(0, 0, 10, 60, 0.6, [model("claude-sonnet", 60, 0.6)]),
            intervalTotals(1, 10, 20, 40, 0.4, [model("claude-haiku", 40, 0.4)]),
          ]),
          activityWindow("studio", 1, [
            intervalTotals(0, 0, 10, 30, 0.3, [model("mistral-large", 30, 0.3)]),
          ]),
        ],
      }),
      windows: [
        chartWindow("five_hour", "5h limit", 2),
        chartWindow("weekly", "Weekly", 2),
        chartWindow("studio", "Studio", 1),
      ],
      range: "7d",
      retained: false,
    });

    expect(plan.flat).toBe(false);
    expect(plan.groups.map((group) => group.title)).toEqual(["5h limit · Weekly", "Studio"]);
    // One read of the shared pool, not the two windows added together.
    expect(plan.groups[0]?.totals?.tokens).toBe(100);
    expect(plan.groups[0]?.models).toEqual([
      model("claude-sonnet", 60, 0.6),
      model("claude-haiku", 40, 0.4),
    ]);
    expect(plan.groups[1]?.totals?.tokens).toBe(30);
  });

  it("folds a narrowed window into its pool in a finite range", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        windows: [
          activityWindow("weekly", 0, [
            intervalTotals(0, 0, 10, 100, 1, [
              model("claude-sonnet", 60, 0.6),
              model("claude-fable", 40, 0.4),
            ]),
          ]),
          // More readings of one model never outrank the whole pool.
          activityWindow("fable", 0, [
            intervalTotals(0, 0, 10, 20, 0.2, [model("claude-fable", 20, 0.2)]),
            intervalTotals(1, 10, 20, 20, 0.2, [model("claude-fable", 20, 0.2)]),
          ]),
          activityWindow("studio", 1, [
            intervalTotals(0, 0, 10, 30, 0.3, [model("mistral-large", 30, 0.3)]),
          ]),
        ],
      }),
      windows: [
        chartWindow("weekly", "Weekly", 1),
        chartWindow("fable", "Fable weekly", 2),
        chartWindow("studio", "Studio", 1),
      ],
      range: "7d",
      retained: false,
    });

    expect(plan.groups.map((group) => group.title)).toEqual(["Weekly · Fable weekly", "Studio"]);
    expect(plan.groups[0]?.models.map((row) => row.modelId)).toEqual([
      "claude-sonnet",
      "claude-fable",
    ]);
  });

  it("prints one flat list when the card has a single pool", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        windows: [
          activityWindow("five_hour", 0, [intervalTotals(0, 0, 10, 100, 1, [])]),
          activityWindow("weekly", 0, [intervalTotals(0, 0, 10, 60, 0.6, [])]),
        ],
      }),
      windows: [chartWindow("five_hour", "5h limit", 1), chartWindow("weekly", "Weekly", 1)],
      range: "7d",
      retained: false,
    });

    expect(plan).toEqual({ flat: true, groups: [] });
  });

  it("keeps the flat list for a payload recorded before pools existed", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        windows: [
          activityWindow("five_hour", undefined, [intervalTotals(0, 0, 10, 100, 1, [])]),
          activityWindow("studio", undefined, [intervalTotals(0, 0, 10, 30, 0.3, [])]),
        ],
      }),
      windows: [chartWindow("five_hour", "5h limit", 1), chartWindow("studio", "Studio", 1)],
      range: "7d",
      retained: false,
    });

    expect(plan.flat).toBe(true);
  });

  it("groups nothing when no window recorded a row", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        models: [model("claude-sonnet", 150, 1.5)],
        windows: [activityWindow("five_hour", 0, [intervalTotals(0, 0, 10, 0, null, [])])],
      }),
      windows: [chartWindow("five_hour", "5h limit", 1), chartWindow("weekly", "Weekly", 1)],
      range: "current",
      retained: false,
    });

    expect(plan.flat).toBe(true);
  });

  it("keeps a model no group shows under Other recorded usage", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        models: [model("claude-sonnet", 100, 1), model("orphan-model", 25, 0.25, 2)],
        windows: [
          activityWindow("five_hour", 0, [
            intervalTotals(0, 0, 10, 100, 1, [model("claude-sonnet", 100, 1)]),
          ]),
        ],
      }),
      windows: [chartWindow("five_hour", "5h limit", 1), chartWindow("weekly", "Weekly", 1)],
      range: "current",
      retained: false,
    });

    const other = plan.groups.at(-1);
    expect(other?.title).toBe("Other recorded usage");
    expect(other?.models.map((row) => row.modelId)).toEqual(["orphan-model"]);
    expect(other?.totals?.tokens).toBe(25);
    expect(other?.totals?.stepCount).toBe(2);
    // A model a group already shows is never repeated.
    expect(
      plan.groups.flatMap((group) => group.models).filter((row) => row.modelId === "claude-sonnet"),
    ).toHaveLength(1);
  });

  it("keeps the card's model list while a retained snapshot has no rows per window", () => {
    const plan = planUsageBreakdown({
      activity: recordedActivity({
        retainedAtMs: 123,
        models: [model("claude-sonnet", 400, 4)],
        windows: [
          // One persisted sum at index 0 while the plot has moved on.
          activityWindow("five_hour", 0, [intervalTotals(0, 100, 105, 400, 4, [])]),
        ],
      }),
      windows: [chartWindow("five_hour", "5h limit", 3)],
      range: "current",
      retained: true,
    });

    expect(plan.flat).toBe(true);
  });

  it("prints the same total its window header does", () => {
    const window = chartWindow("five_hour", "5h limit", 2);
    const activity = recordedActivity({
      windows: [
        activityWindow("five_hour", 0, [
          intervalTotals(0, 0, 10, 100, 1, []),
          intervalTotals(1, 10, 20, 50, 0.5, []),
        ]),
      ],
    });
    const plan = planUsageBreakdown({
      activity,
      windows: [window],
      range: "current",
      retained: false,
    });
    const totals = plan.groups[0]?.totals;
    if (totals === undefined) throw new Error("expected a recorded group");
    const header = windowHeaderStats({ observedBurnPercentPoints: null, recorded: totals });
    expect(header).toEqual(["150 tokens", "≈ $1.50"]);
    expect(groupTokenTotal(totals)).toBe(150);
  });
});
