/**
 * Pure usage interval derivation: epoch/reset proof, replenishment, dashed
 * continuity, coverage and axis selection (USAGE_IMPLEMENTATION.md D4–D6).
 */
import { describe, expect, it } from "vitest";

import type { AccountingMetric } from "../src/contracts/dashboard.js";
import type { RowId } from "../src/contracts/identity.js";
import {
  buildUsageWindowSeries,
  type UsageSamplePoint,
  type UsageSeriesInput,
  usagePointsFromRuns,
} from "../src/gui/usage-intervals.js";

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
const SECOND = 1_000;
const ROW_ID = "card-a#window:five_hour|quota:percent" as RowId;

function point(overrides: Partial<UsageSamplePoint> & { firstAtMs: number }): UsageSamplePoint {
  return {
    lastAtMs: overrides.firstAtMs,
    remainingPercent: 50,
    sampleCount: 1,
    linked: true,
    ...overrides,
  };
}

function series(points: readonly UsageSamplePoint[]): UsageSeriesInput {
  return {
    rowId: ROW_ID,
    label: "5h",
    metric: { kind: "window", window: "five_hour" },
    measurement: "provider-observed",
    points,
  };
}

describe("usage intervals: reset proof", () => {
  it("splits a proven scheduled reset at the earlier reset time", () => {
    const at = (seconds: number): number => BASE + seconds * SECOND;
    const points = [
      point({ firstAtMs: at(0), lastAtMs: at(60), remainingPercent: 80, resetAtMs: at(120) }),
      point({ firstAtMs: at(180), lastAtMs: at(240), remainingPercent: 95, resetAtMs: at(300) }),
    ];

    const lifetime = buildUsageWindowSeries(series(points), { range: "lifetime", nowMs: at(250) });
    expect(lifetime.links).toEqual([{ kind: "boundary", boundary: "reset", atMs: at(120) }]);
    expect(lifetime.intervals.filter((interval) => interval.link === "boundary")).toHaveLength(1);
    expect(lifetime.intervals.map((interval) => interval.burnPercentPoints)).toEqual([0, null, 0]);
    expect(lifetime.totals.observedBurnPercentPoints).toBe(0);

    const current = buildUsageWindowSeries(series(points), { range: "current", nowMs: at(250) });
    expect(current.points).toHaveLength(1);
    // The proven exact reset fixes the window start, so the axis includes the
    // prefix that was not observed; the point itself stays at its own time.
    expect(current.points[0]?.startMs).toBe(at(180));
    expect(current.axis).toEqual({ startMs: at(120), endMs: at(300) });
    expect(current.intervals).toHaveLength(1);
    expect(current.intervals[0]?.fromPoint).toBe(0);
    expect(current.intervals[0]?.toPoint).toBe(0);
  });

  it("proves a reset even when remaining stayed low after it", () => {
    const points = [
      point({
        firstAtMs: BASE,
        lastAtMs: BASE + 50 * SECOND,
        remainingPercent: 50,
        resetAtMs: BASE + 100 * SECOND,
      }),
      point({
        firstAtMs: BASE + 150 * SECOND,
        lastAtMs: BASE + 190 * SECOND,
        remainingPercent: 30,
        resetAtMs: BASE + 200 * SECOND,
      }),
    ];
    const window = buildUsageWindowSeries(series(points), {
      range: "lifetime",
      nowMs: BASE + 200 * SECOND,
    });
    expect(window.links[0]).toEqual({
      kind: "boundary",
      boundary: "reset",
      atMs: BASE + 100 * SECOND,
    });
    expect(
      window.intervals.find((interval) => interval.link === "boundary")?.burnPercentPoints,
    ).toBeNull();
  });

  it("does not prove a reset before the earlier boundary", () => {
    const points = [
      point({ firstAtMs: BASE, remainingPercent: 50, resetAtMs: BASE + 100 * SECOND }),
      point({
        firstAtMs: BASE + 50 * SECOND,
        remainingPercent: 60,
        resetAtMs: BASE + 200 * SECOND,
      }),
    ];
    const window = buildUsageWindowSeries(series(points), { range: "lifetime", nowMs: BASE });
    expect(window.links[0]).toEqual({ kind: "boundary", boundary: "replenished" });
  });

  it("classifies an increase as replenished with reset information and uncertain without it", () => {
    const withReset = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, remainingPercent: 20, resetAtMs: BASE + 1_000 * SECOND }),
        point({
          firstAtMs: BASE + 60 * SECOND,
          remainingPercent: 40,
          resetAtMs: BASE + 1_000 * SECOND,
        }),
      ]),
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );
    expect(withReset.links[0]).toEqual({ kind: "boundary", boundary: "replenished" });

    const withoutReset = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, remainingPercent: 20 }),
        point({ firstAtMs: BASE + 60 * SECOND, remainingPercent: 40 }),
      ]),
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );
    expect(withoutReset.links[0]).toEqual({ kind: "boundary", boundary: "uncertain" });
  });

  it("treats a quantity unit change as an identity boundary", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, remainingPercent: 50, unitKey: "count:credit" }),
        point({
          firstAtMs: BASE + 60 * SECOND,
          remainingPercent: 50,
          unitKey: "currency:USD",
        }),
      ]),
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );
    expect(window.links[0]).toEqual({
      kind: "boundary",
      boundary: "identity-change",
      change: "capacity",
    });
  });
});

describe("usage intervals: estimated reset precision", () => {
  const at = (seconds: number): number => BASE + seconds * SECOND;

  it("proves an estimated rollover without placing an exact marker", () => {
    const window = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: at(0),
          lastAtMs: at(60),
          remainingPercent: 80,
          resetAtMs: at(120),
          resetPrecision: "estimated",
        }),
        point({
          firstAtMs: at(180),
          lastAtMs: at(240),
          remainingPercent: 95,
          resetAtMs: at(300),
          resetPrecision: "estimated",
        }),
      ]),
      { range: "lifetime", nowMs: at(250) },
    );

    expect(window.links[0]).toEqual({ kind: "boundary", boundary: "reset" });
    expect(window.links[0]).not.toHaveProperty("atMs");
    expect(window.totals.observedBurnPercentPoints).toBe(0);
  });

  it("ignores forward jitter that crosses the earlier estimate without a rollover", () => {
    const window = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: at(0),
          lastAtMs: at(60),
          remainingPercent: 80,
          resetAtMs: at(120),
          resetPrecision: "estimated",
        }),
        point({
          firstAtMs: at(180),
          lastAtMs: at(240),
          remainingPercent: 70,
          resetAtMs: at(210),
          resetPrecision: "estimated",
        }),
      ]),
      { range: "lifetime", nowMs: at(250) },
    );

    expect(window.links[0]).toEqual({ kind: "observed" });
    expect(
      window.intervals.find((interval) => interval.fromPoint === 0 && interval.toPoint === 1)
        ?.burnPercentPoints,
    ).toBe(10);
  });

  it("accepts a remaining increase as evidence while the boundary barely moves", () => {
    const window = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: at(0),
          lastAtMs: at(60),
          remainingPercent: 20,
          resetAtMs: at(120),
          resetPrecision: "estimated",
        }),
        point({
          firstAtMs: at(180),
          remainingPercent: 40,
          resetAtMs: at(230),
          resetPrecision: "estimated",
        }),
      ]),
      { range: "lifetime", nowMs: at(180) },
    );

    expect(window.links[0]).toEqual({ kind: "boundary", boundary: "reset" });
  });

  it("passes the optional stored precision column through", () => {
    const points = usagePointsFromRuns([
      {
        runId: 1,
        seriesId: "series",
        firstAtMs: BASE,
        lastAtMs: BASE + SECOND,
        sampleCount: 1,
        remainingPercent: 50,
        resetAtMs: BASE + 10 * SECOND,
        reset_precision: "estimated",
        linked: true,
      },
    ]);
    expect(points[0]?.resetPrecision).toBe("estimated");
  });
});

describe("usage intervals: uncertain epoch boundaries", () => {
  const at = (seconds: number): number => BASE + seconds * SECOND;

  it("never measures a decrease across a reset whose successor has no reset evidence", () => {
    const points = [
      point({ firstAtMs: at(0), lastAtMs: at(60), remainingPercent: 80, resetAtMs: at(120) }),
      point({ firstAtMs: at(180), lastAtMs: at(240), remainingPercent: 60 }),
    ];

    const window = buildUsageWindowSeries(series(points), { range: "lifetime", nowMs: at(250) });

    // The known boundary passed before the later reading, and the reading
    // carries no reset of its own: whether it belongs to the same window cannot
    // be established, so the drop is never a measured consumption.
    expect(window.links).toEqual([{ kind: "boundary", boundary: "uncertain" }]);
    expect(
      window.intervals.find((interval) => interval.fromPoint === 0 && interval.toPoint === 1)
        ?.burnPercentPoints,
    ).toBeNull();
    expect(window.totals.observedBurnPercentPoints).toBe(0);
    // Both measured endpoints stay, no fabricated step appears.
    expect(window.points.map((item) => item.remainingPercent)).toEqual([80, 60]);
    expect(window.points.map((item) => item.startMs)).toEqual([at(0), at(180)]);
  });

  // Intended contract change: a passed announced boundary plus a rising
  // allowance is the reset itself, seen one poll late, not an uncertain break.
  it("classifies a passed rollover with a remaining increase as a reset", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: at(0), remainingPercent: 20, resetAtMs: at(120) }),
        point({ firstAtMs: at(180), remainingPercent: 40 }),
      ]),
      { range: "lifetime", nowMs: at(250) },
    );

    expect(window.links).toEqual([{ kind: "boundary", boundary: "reset", atMs: at(120) }]);
    expect(
      window.intervals.find((interval) => interval.fromPoint === 0 && interval.toPoint === 1)
        ?.burnPercentPoints,
    ).toBeNull();
  });

  it("applies the same rule to an estimated boundary that has passed", () => {
    const window = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: at(0),
          lastAtMs: at(60),
          remainingPercent: 80,
          resetAtMs: at(120),
          resetPrecision: "estimated",
        }),
        point({ firstAtMs: at(180), remainingPercent: 60 }),
      ]),
      { range: "lifetime", nowMs: at(250) },
    );

    expect(window.links).toEqual([{ kind: "boundary", boundary: "uncertain" }]);
    expect(
      window.intervals.find((interval) => interval.fromPoint === 0 && interval.toPoint === 1)
        ?.burnPercentPoints,
    ).toBeNull();
  });

  it("keeps a comparable decrease while the known boundary has not passed", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: at(0), remainingPercent: 80, resetAtMs: at(1_000) }),
        point({ firstAtMs: at(60), remainingPercent: 70 }),
      ]),
      { range: "lifetime", nowMs: at(60) },
    );

    expect(window.links).toEqual([{ kind: "observed" }]);
    expect(
      window.intervals.find((interval) => interval.fromPoint === 0 && interval.toPoint === 1)
        ?.burnPercentPoints,
    ).toBe(10);
  });

  it("keeps the latest epoch to the reading after the uncertain boundary", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: at(0), remainingPercent: 80, resetAtMs: at(120) }),
        point({ firstAtMs: at(180), remainingPercent: 60 }),
      ]),
      { range: "current", nowMs: at(250) },
    );

    expect(window.points.map((item) => item.remainingPercent)).toEqual([60]);
    expect(window.axis.startMs).toBe(at(180));
  });
});

describe("usage intervals: flat runs", () => {
  it("keeps a flat run as its own zero-burn interval beside the following change", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, lastAtMs: BASE + 600 * SECOND, remainingPercent: 80 }),
        point({ firstAtMs: BASE + 660 * SECOND, remainingPercent: 70 }),
      ]),
      { range: "lifetime", nowMs: BASE + 660 * SECOND },
    );

    expect(
      window.intervals.map((interval) => ({
        startMs: interval.startMs,
        endMs: interval.endMs,
        burn: interval.burnPercentPoints,
        fromPoint: interval.fromPoint,
        toPoint: interval.toPoint,
      })),
    ).toEqual([
      {
        startMs: BASE,
        endMs: BASE + 600 * SECOND,
        burn: 0,
        fromPoint: 0,
        toPoint: 0,
      },
      {
        startMs: BASE + 600 * SECOND,
        endMs: BASE + 660 * SECOND,
        burn: 10,
        fromPoint: 0,
        toPoint: 1,
      },
    ]);
  });

  it("never emits a zero-duration interval", () => {
    const single = buildUsageWindowSeries(
      series([point({ firstAtMs: BASE, remainingPercent: 50 })]),
      { range: "lifetime", nowMs: BASE },
    );
    expect(single.intervals).toEqual([]);

    const touching = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, lastAtMs: BASE + 60 * SECOND, remainingPercent: 80 }),
        point({ firstAtMs: BASE + 60 * SECOND, remainingPercent: 70 }),
      ]),
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );
    expect(touching.intervals).toHaveLength(1);
    expect(touching.intervals[0]?.fromPoint).toBe(0);
    expect(touching.intervals[0]?.toPoint).toBe(0);
    for (const interval of [...single.intervals, ...touching.intervals]) {
      expect(interval.endMs).toBeGreaterThan(interval.startMs);
    }
  });

  it("clips a run that straddles a finite span start", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, lastAtMs: BASE + 60 * SECOND, remainingPercent: 80 }),
        point({ firstAtMs: BASE + 90 * SECOND, remainingPercent: 70 }),
      ]),
      {
        range: "24h",
        nowMs: BASE + 120 * SECOND,
        span: { startMs: BASE + 30 * SECOND, endMs: BASE + 90 * SECOND },
      },
    );

    expect(window.intervals[0]).toMatchObject({
      startMs: BASE + 30 * SECOND,
      endMs: BASE + 60 * SECOND,
      burnPercentPoints: 0,
      fromPoint: 0,
      toPoint: 0,
    });
    expect(window.intervals[1]).toMatchObject({
      startMs: BASE + 60 * SECOND,
      endMs: BASE + 90 * SECOND,
      burnPercentPoints: 10,
    });
  });
});

describe("usage intervals: finite-range coverage", () => {
  it("counts in-span samples without pro-rating partially overlapping runs", () => {
    const window = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: BASE,
          lastAtMs: BASE + 20 * SECOND,
          remainingPercent: 80,
          sampleCount: 5,
        }),
        point({
          firstAtMs: BASE + 10 * SECOND,
          lastAtMs: BASE + 110 * SECOND,
          remainingPercent: 70,
          sampleCount: 9,
        }),
        point({
          firstAtMs: BASE + 20 * SECOND,
          lastAtMs: BASE + 40 * SECOND,
          remainingPercent: 65,
          sampleCount: 7,
        }),
        point({
          firstAtMs: BASE + 40 * SECOND,
          lastAtMs: BASE + 60 * SECOND,
          remainingPercent: 60,
          sampleCount: 3,
        }),
        point({
          firstAtMs: BASE + 70 * SECOND,
          lastAtMs: BASE + 80 * SECOND,
          remainingPercent: 55,
          sampleCount: 2,
        }),
        point({
          firstAtMs: BASE + 85 * SECOND,
          lastAtMs: BASE + 120 * SECOND,
          remainingPercent: 50,
          sampleCount: 4,
        }),
      ]),
      {
        range: "24h",
        nowMs: BASE + 120 * SECOND,
        span: { startMs: BASE + 30 * SECOND, endMs: BASE + 90 * SECOND },
      },
    );

    // 0-20 is outside; 10-110 covers the whole span with no endpoint inside;
    // 20-40 and 85-120 contribute one endpoint each; 40-60 and 70-80 are whole.
    expect(window.coverage.sampleCount).toBe(1 + 3 + 2 + 1);
  });
});

describe("usage intervals: expired current epoch", () => {
  it("keeps the latest epoch when an estimated reset passed with no newer sample", () => {
    const window = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: BASE,
          lastAtMs: BASE + 20 * SECOND,
          remainingPercent: 70,
          resetAtMs: BASE + 30 * SECOND,
          resetPrecision: "estimated",
        }),
      ]),
      { range: "current", nowMs: BASE + 60 * SECOND },
    );

    expect(window.points).toHaveLength(1);
    expect(window.axis).toEqual({ startMs: BASE, endMs: BASE + 60 * SECOND });
  });

  it("returns an empty axis when the scheduled reset passed without a newer sample", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, lastAtMs: BASE + 6 * SECOND, remainingPercent: 80 }),
        point({
          firstAtMs: BASE + 10 * SECOND,
          lastAtMs: BASE + 20 * SECOND,
          remainingPercent: 70,
          resetAtMs: BASE + 30 * SECOND,
        }),
      ]),
      { range: "current", nowMs: BASE + 60 * SECOND },
    );

    expect(window.axis).toEqual({ startMs: BASE + 30 * SECOND, endMs: BASE + 60 * SECOND });
    expect(window.points).toEqual([]);
    expect(window.links).toEqual([]);
    expect(window.intervals).toEqual([]);
    expect(window.coverage.observedMs).toBe(0);
    expect(window.coverage.sampleCount).toBe(0);
    expect(window.coverage.firstObservedAtMs).toBeUndefined();
    expect(window.totals.observedBurnPercentPoints).toBe(0);
  });
});

describe("usage intervals: current window coverage", () => {
  const at = (seconds: number): number => BASE + seconds * SECOND;

  it("covers the unobserved prefix of a window opened by an exact reset", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: at(0), lastAtMs: at(60), remainingPercent: 80, resetAtMs: at(120) }),
        point({ firstAtMs: at(180), lastAtMs: at(240), remainingPercent: 95, resetAtMs: at(300) }),
      ]),
      { range: "current", nowMs: at(250) },
    );

    // The window began at the proven reset instant, so the axis covers the part
    // before the first observation instead of starting at it.
    expect(window.axis).toEqual({ startMs: at(120), endMs: at(300) });
    // The prefix stays unobserved: no point and no interval is fabricated there.
    expect(window.points.map((item) => item.startMs)).toEqual([at(180)]);
    expect(window.coverage.firstObservedAtMs).toBe(at(180));
    expect(window.intervals.every((interval) => interval.startMs >= at(180))).toBe(true);
    expect(window.coverage.observedMs).toBe(60 * SECOND);
  });

  it("leaves the idle time before a first-use window out of its axis", () => {
    const hour = 3_600;
    const points = [
      point({ firstAtMs: at(0), remainingPercent: 66, resetAtMs: at(hour) }),
      point({ firstAtMs: at(6.1 * hour), remainingPercent: 95, resetAtMs: at(11 * hour) }),
    ];
    const axis = (metric: AccountingMetric) =>
      buildUsageWindowSeries(
        { ...series(points), metric },
        { range: "current", nowMs: at(7 * hour) },
      ).axis;

    // The next window opened five hours before its own reset, not at the last one.
    expect(axis({ kind: "window", window: "five_hour" })).toEqual({
      startMs: at(6 * hour),
      endMs: at(11 * hour),
    });
    // A window that reset right on schedule still starts at that reset.
    expect(axis({ kind: "window", window: "week" }).startMs).toBe(at(hour));
    // A row with no fixed length keeps the proven reset as its start.
    expect(axis({ kind: "window", window: "month" }).startMs).toBe(at(hour));
  });

  it("never starts a window after its own first reading", () => {
    const hour = 3_600;
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: at(0), remainingPercent: 66, resetAtMs: at(hour) }),
        // The provider moved the next reset, so reset minus length is too late.
        point({ firstAtMs: at(2 * hour), remainingPercent: 95, resetAtMs: at(8 * hour) }),
      ]),
      { range: "current", nowMs: at(4 * hour) },
    );
    expect(window.axis.startMs).toBe(at(2 * hour));
    expect(window.points.map((item) => item.startMs)).toEqual([at(2 * hour)]);
  });

  it("keeps the first observed point as the start when the window start is unknown", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: at(0), remainingPercent: 20, resetAtMs: at(1_000) }),
        point({ firstAtMs: at(180), remainingPercent: 40 }),
      ]),
      { range: "current", nowMs: at(250) },
    );

    // The epoch split at the replenished boundary, so the window start is not
    // known: the axis keeps starting at the first observation.
    expect(window.points.map((item) => item.remainingPercent)).toEqual([40]);
    expect(window.axis.startMs).toBe(at(180));
  });

  it("does not infer a window start from an estimated reset", () => {
    const window = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: at(0),
          remainingPercent: 80,
          resetAtMs: at(120),
          resetPrecision: "estimated",
        }),
        point({
          firstAtMs: at(180),
          remainingPercent: 95,
          resetAtMs: at(300),
          resetPrecision: "estimated",
        }),
      ]),
      { range: "current", nowMs: at(250) },
    );

    // An estimated (`now + offset`) reset fixes no instant, so it is never used
    // as a window start even when the rollover is proven.
    expect(window.points.map((item) => item.remainingPercent)).toEqual([95]);
    expect(window.axis.startMs).toBe(at(180));
  });
});

describe("usage intervals: continuity and coverage", () => {
  it("draws a dashed unobserved connector but still reports the comparable burn", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, remainingPercent: 80 }),
        point({ firstAtMs: BASE + 60 * SECOND, remainingPercent: 75, linked: false }),
      ]),
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );
    expect(window.links[0]).toEqual({ kind: "unobserved" });
    expect(window.intervals[0]?.burnPercentPoints).toBe(5);
    expect(window.intervals[0]?.unattributedReason).toBe("unobserved-interval");
    expect(window.coverage.observedMs).toBe(0);
  });

  it("counts run length and observed gaps inside the axis only", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, lastAtMs: BASE + 60 * SECOND, remainingPercent: 80 }),
        point({ firstAtMs: BASE + 90 * SECOND, remainingPercent: 70 }),
      ]),
      {
        range: "24h",
        nowMs: BASE + 120 * SECOND,
        span: { startMs: BASE + 30 * SECOND, endMs: BASE + 90 * SECOND },
      },
    );
    expect(window.links[0]).toEqual({ kind: "observed" });
    expect(window.coverage.observedMs).toBe(60 * SECOND);
    expect(window.coverage.sampleCount).toBe(2);
    expect(window.axis).toEqual({ startMs: BASE + 30 * SECOND, endMs: BASE + 90 * SECOND });
  });

  it("never invents points outside the finite range", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE - 10 * SECOND, remainingPercent: 80 }),
        point({ firstAtMs: BASE + 10 * SECOND, remainingPercent: 70 }),
        point({ firstAtMs: BASE + 100 * SECOND, remainingPercent: 60 }),
      ]),
      { range: "24h", nowMs: BASE + 60 * SECOND },
    );
    const spanStart = BASE + 60 * SECOND - 24 * 60 * 60 * SECOND;
    expect(window.points.some((item) => item.startMs === BASE + 100 * SECOND)).toBe(false);
    expect(window.points.every((item) => item.startMs >= spanStart)).toBe(true);
    expect(window.points).toHaveLength(2);
  });

  it("keeps every stored point for lifetime even past the wall clock", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE, remainingPercent: 80 }),
        point({ firstAtMs: BASE + 300 * SECOND, remainingPercent: 70 }),
      ]),
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );
    expect(window.points).toHaveLength(2);
    expect(window.axis.endMs).toBe(BASE + 300 * SECOND);
  });
});

describe("usage intervals: conflicting samples", () => {
  it("renders conflict evidence as an uncertain boundary, never as a fabricated step", () => {
    const window = buildUsageWindowSeries(
      {
        ...series([
          point({ firstAtMs: BASE, lastAtMs: BASE + 60 * SECOND, remainingPercent: 80 }),
          point({ firstAtMs: BASE + 120 * SECOND, remainingPercent: 70 }),
        ]),
        conflicts: [{ atMs: BASE + 30 * SECOND, remainingPercent: 40 }],
      },
      { range: "lifetime", nowMs: BASE + 120 * SECOND },
    );

    expect(window.points.map((item) => item.remainingPercent)).toEqual([80, 70]);
    expect(window.links).toEqual([
      { kind: "boundary", boundary: "uncertain", atMs: BASE + 30 * SECOND },
    ]);
    expect(window.intervals[0]?.link).toBe("boundary");
    expect(window.intervals[1]?.burnPercentPoints).toBeNull();
    expect(window.totals.observedBurnPercentPoints).toBe(0);
    // The conflict is carried at series level as well, independent of how the
    // intervals are split.
    expect(window.conflicts).toEqual([{ atMs: BASE + 30 * SECOND }]);
  });

  it("renders a conflict inside the only flat run with a marker and no solid span", () => {
    const window = buildUsageWindowSeries(
      {
        ...series([point({ firstAtMs: BASE, lastAtMs: BASE + 60 * SECOND, remainingPercent: 80 })]),
        conflicts: [{ atMs: BASE + 30 * SECOND, remainingPercent: 40 }],
      },
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );

    expect(window.points).toHaveLength(1);
    expect(window.links).toEqual([]);
    expect(window.intervals).toEqual([
      expect.objectContaining({
        fromPoint: 0,
        toPoint: 0,
        link: "boundary",
        burnPercentPoints: null,
        conflictAtMs: BASE + 30 * SECOND,
      }),
    ]);
    expect(window.coverage.observedMs).toBe(0);
    expect(window.totals.observedBurnPercentPoints).toBe(0);
    expect(window.points[0]?.startMs).toBe(BASE);
    expect(window.points[0]?.endMs).toBe(BASE + 60 * SECOND);
  });

  it("keeps a zero-duration conflicted run inspectable", () => {
    const window = buildUsageWindowSeries(
      {
        ...series([point({ firstAtMs: BASE, remainingPercent: 80 })]),
        conflicts: [{ atMs: BASE, remainingPercent: 40 }],
      },
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );

    expect(window.points).toHaveLength(1);
    expect(window.conflicts).toEqual([{ atMs: BASE }]);
    expect(window.intervals).toHaveLength(1);
    expect(window.intervals[0]).toMatchObject({
      fromPoint: 0,
      toPoint: 0,
      startMs: BASE,
      endMs: BASE,
      link: "boundary",
      burnPercentPoints: null,
      conflictAtMs: BASE,
    });
    expect(window.coverage.observedMs).toBe(0);
  });

  it("treats a conflict inside a gap as an uncertain boundary", () => {
    const window = buildUsageWindowSeries(
      {
        ...series([
          point({ firstAtMs: BASE, remainingPercent: 80 }),
          point({ firstAtMs: BASE + 120 * SECOND, remainingPercent: 70, linked: false }),
        ]),
        conflicts: [{ atMs: BASE + 60 * SECOND, remainingPercent: 50 }],
      },
      { range: "lifetime", nowMs: BASE + 120 * SECOND },
    );
    expect(window.links[0]).toEqual({
      kind: "boundary",
      boundary: "uncertain",
      atMs: BASE + 60 * SECOND,
    });
    expect(
      window.intervals.find((interval) => interval.fromPoint === 0 && interval.toPoint === 1)
        ?.burnPercentPoints,
    ).toBeNull();
    // A conflict that falls outside every included point span is not series
    // evidence; it remains the gap's uncertain boundary only.
    expect(window.conflicts).toBeUndefined();
  });
});

describe("usage intervals: point provenance", () => {
  it("carries the stored series source onto every point", () => {
    const window = buildUsageWindowSeries(
      {
        ...series([point({ firstAtMs: BASE, remainingPercent: 50 })]),
        source: "codex-import",
      },
      { range: "lifetime", nowMs: BASE },
    );
    expect(window.points[0]?.source).toBe("codex-import");
  });
});

describe("usage intervals: capacity identity", () => {
  it("passes a stored capacity/plan key through the existing identity field", () => {
    const points = usagePointsFromRuns([
      {
        runId: 1,
        seriesId: "series",
        firstAtMs: BASE,
        lastAtMs: BASE,
        sampleCount: 1,
        remainingPercent: 50,
        capacityKey: "limit:100:requests|plan:abc",
        linked: true,
      },
    ]);
    expect(points[0]?.unitKey).toBe("limit:100:requests|plan:abc");
  });
});

describe("usage intervals: multi-reset ranges", () => {
  it("sums per-epoch burn without ever carrying it across a reset", () => {
    const at = (seconds: number): number => BASE + seconds * SECOND;
    const points = [
      point({ firstAtMs: at(0), remainingPercent: 100, resetAtMs: at(1_000) }),
      point({ firstAtMs: at(100), remainingPercent: 10, resetAtMs: at(1_000) }),
      point({ firstAtMs: at(1_100), remainingPercent: 100, resetAtMs: at(2_000) }),
      point({ firstAtMs: at(1_200), remainingPercent: 10, resetAtMs: at(2_000) }),
      point({ firstAtMs: at(2_100), remainingPercent: 100, resetAtMs: at(3_000) }),
      point({ firstAtMs: at(2_200), remainingPercent: 5, resetAtMs: at(3_000) }),
    ];
    const window = buildUsageWindowSeries(series(points), { range: "lifetime", nowMs: at(2_300) });

    expect(window.intervals.filter((interval) => interval.burnPercentPoints === null)).toHaveLength(
      2,
    );
    expect(window.totals.observedBurnPercentPoints).toBe(275);
    expect(window.totals.attributedBurnPercentPoints).toBe(0);
    expect(window.totals.unattributedBurnPercentPoints).toBe(275);
  });

  it("orders out-of-order stored points by observation time", () => {
    const window = buildUsageWindowSeries(
      series([
        point({ firstAtMs: BASE + 60 * SECOND, remainingPercent: 40, linked: false }),
        point({ firstAtMs: BASE, remainingPercent: 80 }),
      ]),
      { range: "lifetime", nowMs: BASE + 60 * SECOND },
    );
    expect(window.points.map((item) => item.remainingPercent)).toEqual([80, 40]);
  });
});

describe("usage intervals: plan not observed", () => {
  const A = "limit:100:requests|plan:a";
  const B = "limit:100:requests|plan:b";
  const NONE = "limit:100:requests";

  /** One run per entry, each burning 10 points; `undefined` records no key at all. */
  function runs(
    entries: readonly (string | undefined | [string, UsageSamplePoint["source"]])[],
  ): UsageSamplePoint[] {
    return entries.map((entry, index) => {
      const [unitKey, source] = Array.isArray(entry) ? entry : [entry, undefined];
      const run = point({ firstAtMs: BASE + index * SECOND, remainingPercent: 90 - index * 10 });
      if (unitKey !== undefined) run.unitKey = unitKey;
      if (source !== undefined) run.source = source;
      return run;
    });
  }

  function identityChanges(points: readonly UsageSamplePoint[]): number[] {
    const window = buildUsageWindowSeries(series(points), {
      range: "lifetime",
      nowMs: BASE + 60 * SECOND,
    });
    return window.links.flatMap((link, index) =>
      link.boundary === "identity-change" ? [index + 1] : [],
    );
  }

  it.each([
    ["A, unobserved, A", [A, NONE, A], []],
    ["A, unobserved, unobserved, B", [A, NONE, NONE, B], [3]],
    ["A, B", [A, B], [1]],
    ["unobserved, then A", [NONE, A], []],
    ["no key, then a plan-only key", [undefined, "plan:a"], []],
    ["plan-only A, no key, plan-only B", ["plan:a", undefined, "plan:b"], [2]],
    ["a changed limit while the plan is missing", [A, "limit:200:requests", A], [1, 2]],
  ])("%s", (_name, keys, changedAt) => {
    expect(identityChanges(runs(keys))).toEqual(changedAt);
  });

  it("keeps each source's last observed plan through interleaved sources", () => {
    const poll = (key: string): [string, "opencode-poll"] => [key, "opencode-poll"];
    const imported: [string, "codex-import"] = ["plan:z", "codex-import"];
    expect(identityChanges(runs([poll(A), imported, poll(NONE), imported, poll(A)]))).toEqual([]);
    expect(identityChanges(runs([poll(A), poll(NONE), imported, poll(B)]))).toEqual([3]);
  });

  it("measures consumption across a poll that did not report the plan", () => {
    const window = buildUsageWindowSeries(series(runs([A, NONE, A])), {
      range: "lifetime",
      nowMs: BASE + 60 * SECOND,
    });
    expect(window.totals.observedBurnPercentPoints).toBe(20);
  });

  it("uses a plan observed before the requested range and the current epoch", () => {
    const points = runs([A, NONE, B, NONE, B]);
    const finite = buildUsageWindowSeries(series(points), {
      range: "24h",
      nowMs: BASE + 60 * SECOND,
      span: { startMs: BASE + SECOND, endMs: BASE + 60 * SECOND },
    });
    expect(finite.links[0]).toEqual({
      kind: "boundary",
      boundary: "identity-change",
      change: "plan",
    });

    const current = buildUsageWindowSeries(series(points), {
      range: "current",
      nowMs: BASE + 60 * SECOND,
    });
    expect(current.points.map((item) => item.startMs)).toEqual(
      [2, 3, 4].map((index) => BASE + index * SECOND),
    );
  });
});

describe("usage intervals: boundary detail", () => {
  const PLAN_A = "limit:100:requests|plan:a";
  const PLAN_B = "limit:100:requests|plan:b";
  const LIMIT_B = "limit:200:requests|plan:a";

  function firstLink(left: string, right: string) {
    const points = [
      point({ firstAtMs: BASE, remainingPercent: 80, unitKey: left }),
      point({ firstAtMs: BASE + 10 * SECOND, remainingPercent: 70, unitKey: right }),
    ];
    return buildUsageWindowSeries(series(points), {
      range: "lifetime",
      nowMs: BASE + 60 * SECOND,
    }).links[0];
  }

  it("names the identity part that changed", () => {
    expect(firstLink(PLAN_A, PLAN_B)).toEqual({
      kind: "boundary",
      boundary: "identity-change",
      change: "plan",
    });
    expect(firstLink(PLAN_A, LIMIT_B)).toEqual({
      kind: "boundary",
      boundary: "identity-change",
      change: "capacity",
    });
  });

  it("reads a Claude window's late reset as a reset, never a plan change", () => {
    // The observed shape: a poll carries the reset time, the next one after it
    // carries none and the window reads 100% again, then the reset time returns.
    const at = (seconds: number): number => BASE + seconds * SECOND;
    const points = [
      point({
        firstAtMs: at(0),
        lastAtMs: at(30),
        remainingPercent: 64,
        resetAtMs: at(60),
        unitKey: PLAN_A,
      }),
      point({ firstAtMs: at(70), lastAtMs: at(70), remainingPercent: 100, unitKey: PLAN_A }),
      point({
        firstAtMs: at(120),
        remainingPercent: 99,
        resetAtMs: at(360),
        unitKey: PLAN_A,
      }),
    ];
    const window = buildUsageWindowSeries(series(points), { range: "24h", nowMs: at(200) });
    expect(window.links).toEqual([
      { kind: "boundary", boundary: "reset", atMs: at(60) },
      { kind: "observed" },
    ]);
    expect(window.links.at(-1)).not.toMatchObject({ boundary: "reset" });
    expect(
      window.links.some((link) => link.kind === "boundary" && link.boundary === "identity-change"),
    ).toBe(false);
  });
});

describe("usage intervals: reset seen one poll late", () => {
  const at = (seconds: number): number => BASE + seconds * SECOND;

  function links(points: UsageSamplePoint[]) {
    return buildUsageWindowSeries(series(points), { range: "lifetime", nowMs: at(500) }).links;
  }

  it("places an exact reset at the announced boundary when the allowance rose", () => {
    expect(
      links([
        point({ firstAtMs: at(0), lastAtMs: at(30), remainingPercent: 64, resetAtMs: at(60) }),
        point({ firstAtMs: at(70), remainingPercent: 100 }),
      ]),
    ).toEqual([{ kind: "boundary", boundary: "reset", atMs: at(60) }]);
  });

  it("keeps no exact time for an estimated boundary", () => {
    expect(
      links([
        point({
          firstAtMs: at(0),
          lastAtMs: at(30),
          remainingPercent: 64,
          resetAtMs: at(60),
          resetPrecision: "estimated",
        }),
        point({ firstAtMs: at(70), remainingPercent: 100 }),
      ]),
    ).toEqual([{ kind: "boundary", boundary: "reset" }]);
  });

  it("stays uncertain when the allowance did not rise", () => {
    for (const remaining of [64, 50]) {
      expect(
        links([
          point({ firstAtMs: at(0), lastAtMs: at(30), remainingPercent: 64, resetAtMs: at(60) }),
          point({ firstAtMs: at(70), remainingPercent: remaining }),
        ]),
      ).toEqual([{ kind: "boundary", boundary: "uncertain" }]);
    }
  });

  it("is unaffected while the announced boundary has not passed", () => {
    expect(
      links([
        point({ firstAtMs: at(0), lastAtMs: at(30), remainingPercent: 64, resetAtMs: at(60) }),
        point({ firstAtMs: at(55), remainingPercent: 50 }),
      ]),
    ).toEqual([{ kind: "observed" }]);
  });

  it("fixes the Current axis at an exact announced boundary, like a proven reset", () => {
    const exact = buildUsageWindowSeries(
      series([
        point({ firstAtMs: at(0), remainingPercent: 20, resetAtMs: at(120) }),
        point({ firstAtMs: at(180), remainingPercent: 40 }),
      ]),
      { range: "current", nowMs: at(250) },
    );
    expect(exact.points.map((item) => item.remainingPercent)).toEqual([40]);
    expect(exact.axis).toEqual({ startMs: at(120), endMs: at(250) });

    // An estimated boundary is not enough to place the axis: it stays at the
    // first observation, exactly as an estimated proven reset does.
    const estimated = buildUsageWindowSeries(
      series([
        point({
          firstAtMs: at(0),
          remainingPercent: 20,
          resetAtMs: at(120),
          resetPrecision: "estimated",
        }),
        point({ firstAtMs: at(180), remainingPercent: 40 }),
      ]),
      { range: "current", nowMs: at(250) },
    );
    expect(estimated.axis).toEqual({ startMs: at(180), endMs: at(250) });
  });
});
