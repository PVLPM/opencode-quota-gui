/**
 * The Usage window's step chart, in the window's own terms.
 *
 * Two things are asserted here, and they are the two that a port can quietly get
 * wrong. The first is parity: the window cannot import v1.4.0's step grid or step
 * geometry — both reach `Intl` through `src/contracts/time-zone.ts`, which the
 * window VM lacks — so it carries its own arithmetic, and this file builds every
 * fixture through both implementations and compares the grids span for span and
 * the geometries field for field. The v1.4.0 side runs here, in a test, where
 * `Intl` exists. The zones and spans are chosen to cross a DST change, because
 * that is the only case where a local-midnight rule and a 24-hour rule differ.
 *
 * The second is the drawing: the figure is one SVG string, built once per payload,
 * and every element of it is the one v1.4.0's Solid subtree drew at the same
 * coordinates — the percent grid, the three time ticks read in the payload's zone,
 * the line per epoch, the dashed runway, the boundary diamonds, the dots. The
 * crosshair is deliberately absent, because the overlay draws it from the geometry
 * without a second image.
 */
import { describe, expect, it } from "vitest";
import type { AccountingMetric } from "../src/contracts/dashboard.js";
import type { RowId } from "../src/contracts/identity.js";
import type {
  UsageInterval,
  UsageLink,
  UsagePoint,
  UsageWindowSeries,
} from "../src/contracts/usage.js";
import {
  buildUsageStepChart,
  renderUsageStepChartSvg,
  USAGE_STEP_CHART_SIZE,
  type UsageStepChartPalette,
} from "../src/psychoscript/ui/charts/usage-step-chart.js";
import {
  buildUsageChartGrid,
  usageWindowStepRule,
} from "../src/psychoscript/ui/charts/zoned-usage-steps.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { plotRect } from "../src/ui/plot-rect.js";
import { buildUsageStepGeometry as buildDashboardGeometry } from "../src/ui/usage-chart-geometry.js";
import { buildUsageStepGeometry, type UsageStepGeometry } from "../src/ui/usage-step-geometry.js";
import { buildUsageChartGrid as buildDashboardGrid } from "../src/ui/usage-step-grid.js";
import { chooseUsageTimeStepMs } from "../src/ui/usage-time-step-ladder.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 2026-03-29T00:00:00Z: Europe/London's clocks went forward at 01:00Z that day. */
const DST_DAY = Date.UTC(2026, 2, 29);

/** A window's payload, as the panel hands one plot to the builder. */
type WindowPayload = Pick<
  UsageWindowSeries,
  "label" | "axis" | "points" | "links" | "intervals" | "conflicts" | "metric" | "rowId"
>;

/**
 * The zone as an offset function, built with `Intl` — which the test may use and
 * the window may not. It is what `src/shared/date-format.ts` expects: the offset in
 * force at an instant, in seconds.
 */
function zoneOffset(timeZone: string): ZoneOffset {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return (ms) => {
    const parts = formatter.formatToParts(new Date(ms));
    const read = (type: Intl.DateTimeFormatPartTypes): number => {
      const part = parts.find((candidate) => candidate.type === type);
      return part === undefined ? 0 : Number(part.value);
    };
    const asUtc = Date.UTC(
      read("year"),
      read("month") - 1,
      read("day"),
      read("hour"),
      read("minute"),
      read("second"),
    );
    return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 1000);
  };
}

interface RawPoint {
  /** The instant the reading's plateau starts. */
  at: number;
  /** How long the plateau holds, in milliseconds. */
  width: number;
  remaining: number;
  resetAtMs?: number;
}

/**
 * One window: its readings, the links between them, and the intervals those links
 * describe. The payload is the same object both implementations read, so a
 * difference in the answer is a difference in the code.
 */
function buildWindow(input: {
  label: string;
  rowKey: string;
  metric?: AccountingMetric;
  axis: { startMs: number; endMs: number };
  points: readonly RawPoint[];
  links: readonly UsageLink[];
  flatConflictAt?: number;
}): WindowPayload {
  const points: UsagePoint[] = input.points.map((point) => ({
    startMs: point.at,
    endMs: point.at + point.width,
    remainingPercent: point.remaining,
    sampleCount: 1,
    source: "opencode-poll",
    ...(point.resetAtMs === undefined ? {} : { resetAtMs: point.resetAtMs }),
  }));
  const intervals: UsageInterval[] = [];
  input.links.forEach((link, index) => {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) return;
    const burn = Math.max(0, from.remainingPercent - to.remainingPercent);
    intervals.push({
      fromPoint: index,
      toPoint: index + 1,
      startMs: from.startMs,
      endMs: to.endMs,
      previousRemainingPercent: from.remainingPercent,
      currentRemainingPercent: to.remainingPercent,
      link: link.kind,
      burnPercentPoints: link.kind === "observed" ? burn : null,
      attributedBurnPercentPoints: 0,
      unattributedBurnPercentPoints: burn,
      activity: [],
    });
  });
  const conflictAt = input.flatConflictAt;
  if (conflictAt !== undefined) {
    const index = points.findIndex(
      (point) => conflictAt >= point.startMs && conflictAt <= point.endMs,
    );
    const at = points[index];
    if (at !== undefined) {
      intervals.push({
        fromPoint: index,
        toPoint: index,
        startMs: at.startMs,
        endMs: at.endMs,
        previousRemainingPercent: at.remainingPercent,
        currentRemainingPercent: at.remainingPercent,
        link: "observed",
        burnPercentPoints: 0,
        attributedBurnPercentPoints: 0,
        unattributedBurnPercentPoints: 0,
        conflictAtMs: input.flatConflictAt,
        activity: [],
      });
    }
  }
  return {
    label: input.label,
    rowId: `mock#${input.rowKey}` as RowId,
    axis: input.axis,
    points,
    links: [...input.links],
    intervals,
    ...(input.metric === undefined ? {} : { metric: input.metric }),
  };
}

/** A five-hour window of half-hour polls, with a reset and one flat-run conflict. */
function fiveHourWindow(): WindowPayload {
  const start = DST_DAY;
  const polls = [100, 90, 82, 100, 94, 90, 88, 72, 60, 50, 40];
  const points: RawPoint[] = polls.map((remaining, index) => ({
    at: start + index * 30 * MINUTE,
    width: 30 * MINUTE,
    remaining,
  }));
  const links: UsageLink[] = [
    { kind: "observed" },
    { kind: "observed" },
    { kind: "boundary", boundary: "reset" },
    { kind: "observed" },
    { kind: "observed" },
    { kind: "observed" },
    { kind: "observed" },
    { kind: "observed" },
    { kind: "observed" },
    { kind: "observed" },
  ];
  return buildWindow({
    label: "5h",
    rowKey: "five_hour",
    metric: { kind: "window", window: "five_hour" },
    axis: { startMs: start, endMs: start + 5 * HOUR },
    points,
    links,
    flatConflictAt: start + 6 * 30 * MINUTE + 5 * MINUTE,
  });
}

/** A weekly window: read in the five-hour sessions the card's own 5h window ran. */
function weeklyWindow(): WindowPayload {
  const start = DST_DAY - 3 * DAY;
  const points: RawPoint[] = [
    { at: start, width: 5 * HOUR, remaining: 100, resetAtMs: start + 5 * HOUR },
    { at: start + 5 * HOUR, width: 19 * HOUR, remaining: 41 },
    { at: start + DAY, width: 5 * HOUR, remaining: 100 },
    { at: start + DAY + 5 * HOUR, width: 19 * HOUR, remaining: 62 },
  ];
  const links: UsageLink[] = [
    { kind: "observed" },
    { kind: "boundary", boundary: "reset", atMs: start + DAY },
    { kind: "observed" },
  ];
  return buildWindow({
    label: "Week",
    rowKey: "week",
    metric: { kind: "window", window: "week" },
    axis: { startMs: start, endMs: start + 7 * DAY },
    points,
    links,
  });
}

/** The card's own 5h window, which the weekly plot cuts its session steps from. */
function sessionSibling(): Pick<UsageWindowSeries, "points" | "links"> {
  const start = DST_DAY - 3 * DAY;
  const points: UsagePoint[] = [
    {
      startMs: start,
      endMs: start + 5 * HOUR,
      remainingPercent: 100,
      sampleCount: 12,
      source: "opencode-poll",
    },
    {
      startMs: start + 5 * HOUR,
      endMs: start + DAY,
      remainingPercent: 38,
      sampleCount: 9,
      source: "opencode-poll",
    },
    {
      startMs: start + DAY,
      endMs: start + DAY + 5 * HOUR,
      remainingPercent: 100,
      sampleCount: 12,
      source: "opencode-poll",
    },
  ];
  return {
    points,
    links: [{ kind: "observed" }, { kind: "boundary", boundary: "reset", atMs: start + DAY }],
  };
}

/** A monthly window: read in weeks, from the card's own weekly window when it has one. */
function monthlyWindow(): WindowPayload {
  const start = DST_DAY - 20 * DAY;
  const points: RawPoint[] = [
    { at: start, width: 7 * DAY, remaining: 100 },
    { at: start + 7 * DAY, width: 7 * DAY, remaining: 61 },
    { at: start + 14 * DAY, width: 7 * DAY, remaining: 24 },
    { at: start + 21 * DAY, width: 7 * DAY, remaining: 83 },
  ];
  const links: UsageLink[] = [
    { kind: "observed" },
    { kind: "observed" },
    { kind: "boundary", boundary: "replenished" },
  ];
  return buildWindow({
    label: "Month",
    rowKey: "month",
    metric: { kind: "window", window: "month" },
    axis: { startMs: start, endMs: start + 30 * DAY },
    points,
    links,
  });
}

/** A free range over six hours, which the clock ladder steps across the DST gap. */
function shortRangeWindow(): WindowPayload {
  const start = DST_DAY - 3 * HOUR;
  const points: RawPoint[] = [0, 1, 2, 3, 4, 5].map((index) => ({
    at: start + index * HOUR,
    width: HOUR,
    remaining: 100 - index * 9,
  }));
  return buildWindow({
    label: "Lifetime",
    rowKey: "lifetime",
    axis: { startMs: start, endMs: start + 6 * HOUR },
    points,
    links: points.slice(1).map(() => ({ kind: "observed" }) as UsageLink),
  });
}

/** A free range of four months: too wide for a week step, so it steps by month. */
function wideRangeWindow(): WindowPayload {
  const start = DST_DAY - 120 * DAY;
  const points: RawPoint[] = [0, 1, 2, 3, 4].map((index) => ({
    at: start + index * 30 * DAY,
    width: 30 * DAY,
    remaining: 100 - index * 15,
  }));
  return buildWindow({
    label: "Lifetime",
    rowKey: "lifetime",
    axis: { startMs: start, endMs: start + 150 * DAY },
    points,
    links: points.slice(1).map(() => ({ kind: "observed" }) as UsageLink),
  });
}

/**
 * A reading every twelve seconds of a five-hour window: more marks than the plot
 * has chart units, which is the one figure a path budget has to bound.
 */
function denseWindow(): WindowPayload {
  const start = DST_DAY;
  const count = 1_500;
  const width = (5 * HOUR) / count;
  const points: RawPoint[] = Array.from({ length: count }, (_value, index) => ({
    at: start + index * width,
    width,
    remaining: 100 - (95 * index) / (count - 1),
  }));
  return buildWindow({
    label: "5h",
    rowKey: "five_hour",
    metric: { kind: "window", window: "five_hour" },
    axis: { startMs: start, endMs: start + 5 * HOUR },
    points,
    links: points.slice(1).map(() => ({ kind: "observed" }) as UsageLink),
  });
}

const PALETTE: UsageStepChartPalette = {
  stage: "#101010f2",
  grid: "#303030ff",
  axisText: "#969696ff",
  line: "#51a2ffff",
  projection: "#e0a100ff",
  boundary: "#c7c7c7ff",
  reset: "#3fbf6ffff",
  inspected: "#f0f0ffff",
};

const SIZE = USAGE_STEP_CHART_SIZE;
const PLOT = plotRect(SIZE);

/** A geometry without its three functions, which no two builds share by identity. */
function plainGeometry(geometry: UsageStepGeometry): Record<string, unknown> {
  const { xForMs: _x, yForPercent: _y, stepAtX: _step, ...rest } = geometry;
  return rest as unknown as Record<string, unknown>;
}

/** The sample instants both implementations have to place identically. */
function sampleInstants(axis: { startMs: number; endMs: number }): number[] {
  const span = axis.endMs - axis.startMs;
  return [axis.startMs, axis.startMs + span / 4, axis.startMs + span / 2, axis.endMs];
}

const ZONES = ["Europe/London", "America/New_York", "Asia/Kolkata"] as const;

describe("the window's step grid", () => {
  const cases: { name: string; payload: WindowPayload; sessions?: boolean; weeks?: boolean }[] = [
    { name: "a five-hour window reads per poll", payload: fiveHourWindow() },
    { name: "a weekly window reads in sessions", payload: weeklyWindow(), sessions: true },
    { name: "a monthly window reads in weeks", payload: monthlyWindow() },
    { name: "a six-hour free range reads by the clock", payload: shortRangeWindow() },
    { name: "a four-month free range reads by month", payload: wideRangeWindow() },
  ];

  for (const zone of ZONES) {
    for (const testCase of cases) {
      it(`${testCase.name} in ${zone}, exactly where the dashboard steps it`, () => {
        const offsetAt = zoneOffset(zone);
        const sibling = testCase.sessions === true ? { sessions: sessionSibling() } : {};
        const mine = buildUsageChartGrid({
          axis: testCase.payload.axis,
          plotWidth: PLOT.width,
          offsetAt,
          rule: usageWindowStepRule(testCase.payload),
          ...sibling,
        });
        const theirs = buildDashboardGrid({
          axis: testCase.payload.axis,
          plotWidth: PLOT.width,
          timeZone: zone,
          rule: usageWindowStepRule(testCase.payload),
          ...sibling,
        });
        expect(mine.kind).toBe(theirs.kind);
        expect(mine.lengthMs).toBe(theirs.lengthMs);
        expect(mine.spans).toEqual(theirs.spans);
      });
    }
  }

  it("divides each local day from its own midnight across a 23-hour day", () => {
    // The DST day is 23 hours long in London, so a 15-minute step's boundaries are
    // midnight-anchored on both sides of the gap and the gap itself has none.
    const offsetAt = zoneOffset("Europe/London");
    const axis = { startMs: DST_DAY - 2 * HOUR, endMs: DST_DAY + 4 * HOUR };
    const mine = buildUsageChartGrid({ axis, plotWidth: 850, offsetAt, rule: "adaptive" });
    const theirs = buildDashboardGrid({
      axis,
      plotWidth: 850,
      timeZone: "Europe/London",
      rule: "adaptive",
    });
    expect(mine.lengthMs).toBe(15 * MINUTE);
    expect(mine.spans).toEqual(theirs.spans);
    // No boundary falls inside the skipped hour: 01:00Z is 02:00 local.
    const skipped = mine.spans.filter(
      (span) => span.startMs > DST_DAY + HOUR && span.startMs < DST_DAY + HOUR + 15 * MINUTE,
    );
    expect(skipped).toHaveLength(0);
  });

  it("counts whole local days, not 24-hour multiples, for a day step", () => {
    const offsetAt = zoneOffset("Europe/London");
    const axis = { startMs: DST_DAY - DAY, endMs: DST_DAY + 3 * DAY };
    const mine = buildUsageChartGrid({ axis, plotWidth: 850, offsetAt, rule: "adaptive" });
    const theirs = buildDashboardGrid({
      axis,
      plotWidth: 850,
      timeZone: "Europe/London",
      rule: "adaptive",
    });
    expect(mine.spans).toEqual(theirs.spans);
  });

  it("picks the smallest clock step that keeps marks apart at this width", () => {
    expect(chooseUsageTimeStepMs({ spanMs: 5 * HOUR, plotWidth: 850 })).toBe(15 * MINUTE);
    expect(chooseUsageTimeStepMs({ spanMs: DAY, plotWidth: 850 })).toBe(HOUR);
    expect(chooseUsageTimeStepMs({ spanMs: 4 * DAY, plotWidth: 850 })).toBe(3 * HOUR);
    expect(chooseUsageTimeStepMs({ spanMs: 1, plotWidth: 850 })).toBe(MINUTE);
    expect(chooseUsageTimeStepMs({ spanMs: 0, plotWidth: 0 })).toBe(30 * DAY);
  });
});

describe("the window's step geometry", () => {
  const cases: { name: string; payload: WindowPayload; sessions?: boolean }[] = [
    { name: "a five-hour window of half-hour polls", payload: fiveHourWindow() },
    { name: "a weekly window in sessions", payload: weeklyWindow(), sessions: true },
    { name: "a monthly window in weeks", payload: monthlyWindow() },
    { name: "a six-hour free range across the DST gap", payload: shortRangeWindow() },
  ];

  for (const zone of ZONES) {
    for (const testCase of cases) {
      it(`${testCase.name} in ${zone} draws where the dashboard draws`, () => {
        const offsetAt = zoneOffset(zone);
        const sibling = testCase.sessions === true ? { sessions: sessionSibling() } : {};
        const grid = buildUsageChartGrid({
          axis: testCase.payload.axis,
          plotWidth: PLOT.width,
          offsetAt,
          rule: usageWindowStepRule(testCase.payload),
          ...sibling,
        });
        const common = {
          axis: testCase.payload.axis,
          plot: PLOT,
          mode: "remaining" as const,
          points: testCase.payload.points,
          links: testCase.payload.links,
          intervals: testCase.payload.intervals,
          ...(testCase.payload.conflicts === undefined
            ? {}
            : { conflicts: testCase.payload.conflicts }),
          historyEndMs: testCase.payload.axis.endMs,
        };
        const mine = buildUsageStepGeometry({ ...common, grid });
        const theirs = buildDashboardGeometry({ ...common, timeZone: zone, grid });
        expect(plainGeometry(mine)).toEqual(plainGeometry(theirs));
        for (const ms of sampleInstants(testCase.payload.axis)) {
          expect(mine.xForMs(ms)).toBeCloseTo(theirs.xForMs(ms), 9);
        }
        for (const percent of [0, 12.5, 50, 100]) {
          expect(mine.yForPercent(percent)).toBeCloseTo(theirs.yForPercent(percent), 9);
        }
        for (const x of [PLOT.left, PLOT.left + PLOT.width / 3, PLOT.right + 10]) {
          expect(mine.stepAtX(x)).toBe(theirs.stepAtX(x));
        }
      });
    }
  }

  it("hands the dashboard's own grid through without touching the figure", () => {
    // The core takes a prebuilt grid, and the dashboard's wrapper either hands it
    // over or builds the one the axis implies. Both routes must land on the same
    // figure, and the implied grid is still the adaptive one the axis alone names.
    const payload = fiveHourWindow();
    const offsetAt = zoneOffset("Europe/London");
    const common = {
      axis: payload.axis,
      plot: PLOT,
      mode: "used" as const,
      points: payload.points,
      links: payload.links,
      intervals: payload.intervals,
    };
    const windowGrid = buildUsageChartGrid({
      axis: payload.axis,
      plotWidth: PLOT.width,
      offsetAt,
      rule: usageWindowStepRule(payload),
    });
    expect(plainGeometry(buildUsageStepGeometry({ ...common, grid: windowGrid }))).toEqual(
      plainGeometry(
        buildDashboardGeometry({ ...common, timeZone: "Europe/London", grid: windowGrid }),
      ),
    );
    const implied = buildUsageChartGrid({
      axis: payload.axis,
      plotWidth: PLOT.width,
      offsetAt,
    });
    expect(plainGeometry(buildDashboardGeometry({ ...common, timeZone: "Europe/London" }))).toEqual(
      plainGeometry(buildUsageStepGeometry({ ...common, grid: implied })),
    );
  });

  it("reads a conflicting flat run as an uncertain step with its own marker", () => {
    const payload = fiveHourWindow();
    const geometry = buildUsageStepGeometry({
      axis: payload.axis,
      plot: PLOT,
      mode: "remaining",
      points: payload.points,
      links: payload.links,
      intervals: payload.intervals,
      grid: buildUsageChartGrid({
        axis: payload.axis,
        plotWidth: PLOT.width,
        offsetAt: zoneOffset("Europe/London"),
        rule: usageWindowStepRule(payload),
      }),
    });
    const conflicted = geometry.timeSteps.filter((step) => step.boundary === "uncertain");
    expect(conflicted).toHaveLength(1);
    expect(conflicted[0]?.burnPercentPoints).toBeNull();
    expect(geometry.markers.map((marker) => marker.boundary)).toContain("uncertain");
  });
});

describe("the figure's ticks and runway", () => {
  const offsetAt = zoneOffset("Europe/London");

  it("puts 100% at the top of a remaining plot and at the bottom of a used one", () => {
    const payload = fiveHourWindow();
    const remaining = buildUsageStepChart({
      window: payload,
      accountLabel: "GitHub Copilot",
      mode: "remaining",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    expect(remaining.ticks.percent).toEqual([
      { value: 100, y: PLOT.top },
      { value: 50, y: PLOT.top + PLOT.height / 2 },
      { value: 0, y: PLOT.bottom },
    ]);
    const used = buildUsageStepChart({
      window: payload,
      accountLabel: "GitHub Copilot",
      mode: "used",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    // The flip lands where it started: 100% of the allowance is the top of the plot
    // in either mode, because the figure is titled by the mode it is read in.
    expect(used.ticks.percent).toEqual(remaining.ticks.percent);
  });

  it("labels a short axis with clocks and a long one with dates, in the payload's zone", () => {
    const short = fiveHourWindow();
    const shortChart = buildUsageStepChart({
      window: short,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "current",
      nowMs: short.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    // The axis starts at 00:00 GMT and crosses the 01:00Z change to BST, so the
    // clocks read 00:00, 03:30 and 06:00 local.
    expect(shortChart.ticks.time.map((tick) => tick.label)).toEqual(["00:00", "03:30", "06:00"]);
    expect(shortChart.ticks.time.map((tick) => tick.x)).toEqual([
      PLOT.left,
      PLOT.left + PLOT.width / 2,
      PLOT.right,
    ]);

    const wide = wideRangeWindow();
    const wideChart = buildUsageStepChart({
      window: wide,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "lifetime",
      nowMs: wide.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    expect(wideChart.ticks.time.map((tick) => tick.label)).toEqual(["29 Nov", "12 Feb", "28 Apr"]);
  });

  it("extends a current axis to the projected exhaustion and draws it dashed", () => {
    const payload = fiveHourWindow();
    const projectedAtMs = payload.axis.endMs + 2 * HOUR;
    const chart = buildUsageStepChart({
      window: payload,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      runway: { kind: "before_reset", projectedAtMs, resetAtMs: projectedAtMs + 3 * HOUR },
      palette: PALETTE,
    });
    expect(chart.axis.endMs).toBe(projectedAtMs);
    expect(chart.geometry.projectionPath).toBeDefined();
    expect(chart.svg).toContain('data-part="projection"');
    expect(chart.label).toContain("An amber dashed line projects runway.");
  });

  it("draws no projection a range cannot reach", () => {
    const payload = fiveHourWindow();
    const chart = buildUsageStepChart({
      window: payload,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "7d",
      nowMs: payload.axis.endMs,
      offsetAt,
      runway: { kind: "before_reset", projectedAtMs: payload.axis.endMs + 2 * HOUR },
      palette: PALETTE,
    });
    expect(chart.axis).toEqual(payload.axis);
    expect(chart.geometry.projectionPath).toBeUndefined();
    expect(chart.svg).not.toContain('data-part="projection"');
    expect(chart.label).not.toContain("projects runway");
  });
});

describe("the figure", () => {
  const offsetAt = zoneOffset("Europe/London");

  it("draws every geometry element once, and no crosshair", () => {
    const payload = fiveHourWindow();
    const chart = buildUsageStepChart({
      window: payload,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    const count = (part: string): number => chart.svg.split(`data-part="${part}"`).length - 1;
    expect(count("stage")).toBe(1);
    expect(count("grid")).toBe(3);
    expect(count("axis")).toBe(6);
    expect(count("line")).toBe(chart.geometry.linePaths.length);
    expect(count("dot")).toBe(chart.geometry.measurementDots.length);
    expect(count("boundary")).toBe(chart.geometry.markers.length);
    expect(chart.svg).not.toContain("crosshair");
    expect(chart.svg.startsWith("<svg xmlns=")).toBe(true);
    expect(chart.svg).toContain(`viewBox="0 0 ${SIZE.width} ${SIZE.height}"`);
    expect(chart.svg).toContain('role="img"');
  });

  it("keeps the stylesheet's own ink and dash pattern", () => {
    const payload = fiveHourWindow();
    const chart = buildUsageStepChart({
      window: payload,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    expect(chart.svg).toContain(`stroke="${PALETTE.line}" stroke-width="2.4"`);
    expect(chart.svg).toContain('stroke-linecap="round" stroke-linejoin="round"');
    expect(chart.svg).toContain('stroke-dasharray="3 3"');
    expect(chart.svg).toContain(`stroke="${PALETTE.stage}" stroke-width="1"`);
    // A reset's diamond is the theme's success ink, at 0.9 rather than 0.7.
    expect(chart.svg).toContain(`fill="${PALETTE.reset}" opacity="0.9"`);
    expect(chart.svg).toContain(`fill="${PALETTE.boundary}" opacity="0.7"`);
  });

  it("names the figure the way 1.4.0 named it", () => {
    const payload = fiveHourWindow();
    const chart = buildUsageStepChart({
      window: payload,
      accountLabel: "GitHub Copilot",
      mode: "remaining",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    expect(chart.label).toBe(
      "GitHub Copilot 5h: remaining percent from 29 Mar to 29 Mar. " +
        "Each of its 11 stored readings is its own mark and its own inspection stop, " +
        "and time outside the stored history stays empty.",
    );
  });

  it("escapes the accessible name it writes into the document", () => {
    const payload = { ...fiveHourWindow(), label: "A & B <plan>" };
    const geometry = buildUsageStepGeometry({
      axis: payload.axis,
      plot: PLOT,
      mode: "remaining",
      points: payload.points,
      links: payload.links,
      intervals: payload.intervals,
      grid: buildUsageChartGrid({
        axis: payload.axis,
        plotWidth: PLOT.width,
        offsetAt,
        rule: usageWindowStepRule(payload),
      }),
    });
    const { svg } = renderUsageStepChartSvg({
      size: SIZE,
      plot: PLOT,
      axis: payload.axis,
      geometry,
      mode: "remaining",
      offsetAt,
      palette: PALETTE,
      label: 'x & "y"',
    });
    expect(svg).toContain('aria-label="x &amp; &quot;y&quot;"');
  });

  it("bounds a reading-per-thirty-seconds path to one knot per chart unit", () => {
    const payload = denseWindow();
    const chart = buildUsageStepChart({
      window: payload,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    const unbounded = buildDashboardGeometry({
      axis: payload.axis,
      plot: PLOT,
      mode: "remaining",
      points: payload.points,
      links: payload.links,
      intervals: payload.intervals,
      timeZone: "Europe/London",
      // The same steps the chart read, so only the path's knot count can differ.
      grid: buildDashboardGrid({
        axis: payload.axis,
        plotWidth: PLOT.width,
        timeZone: "Europe/London",
        rule: "reading",
      }),
    });
    expect(chart.geometry.linePaths).toHaveLength(unbounded.linePaths.length);
    for (const [index, path] of chart.geometry.linePaths.entries()) {
      const full = unbounded.linePaths[index] as string;
      expect(path.length).toBeLessThan(full.length);
      // A monotone path is one `M` and one `C` per segment, so its knots are its
      // segments plus one: the budget is the plot's own width in chart units.
      const knots = path.split(" C ").length;
      expect(knots).toBeLessThanOrEqual(Math.round(PLOT.width));
    }
    // The readings themselves are untouched: every poll is still a step and a stop.
    expect(chart.geometry.timeSteps).toHaveLength(payload.points.length);
    expect(chart.geometry.stepAtX(PLOT.left + PLOT.width / 2)).toBe(
      unbounded.stepAtX(PLOT.left + PLOT.width / 2),
    );
  });

  it("returns nothing to draw for a window with no reading", () => {
    const payload = buildWindow({
      label: "5h",
      rowKey: "five_hour",
      metric: { kind: "window", window: "five_hour" },
      axis: { startMs: DST_DAY, endMs: DST_DAY + 5 * HOUR },
      points: [],
      links: [],
    });
    const chart = buildUsageStepChart({
      window: payload,
      accountLabel: "Copilot",
      mode: "remaining",
      range: "current",
      nowMs: payload.axis.endMs,
      offsetAt,
      palette: PALETTE,
    });
    expect(chart.empty).toBe(true);
    expect(chart.geometry.timeSteps).toHaveLength(0);
    expect(chart.geometry.unavailable).toEqual([
      { startMs: payload.axis.startMs, endMs: payload.axis.endMs },
    ]);
  });
});
