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
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { offsetFromSpansBeyond, type ZoneOffset } from "../src/shared/date-format.js";
import { plotRect } from "../src/ui/plot-rect.js";
import { buildUsageStepGeometry as buildDashboardGeometry } from "../src/ui/usage-chart-geometry.js";
import { buildUsageStepGeometry, type UsageStepGeometry } from "../src/ui/usage-step-geometry.js";
import { buildUsageChartGrid as buildDashboardGrid } from "../src/ui/usage-step-grid.js";
import { chooseUsageTimeStepMs } from "../src/ui/usage-time-step-ladder.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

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

  it("sets the axis figures in the app's sans stack, with tabular figures", () => {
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
    // v1.4.0's `.qg-chart__axis-label` was the app's sans stack — the fallback
    // `--font-family-sans` resolved to (`74e8fcfd:src/ui/base.css:28`) — with
    // `font-variant-numeric: tabular-nums`, so a figure that changes keeps its
    // width and the axis does not jitter (`74e8fcfd:src/ui/styles.css:1288-1292`).
    const axisTexts = chart.svg.match(/<text data-part="axis"[^>]*>/gu) ?? [];
    expect(axisTexts).toHaveLength(6);
    for (const tag of axisTexts) {
      expect(tag).toContain('font-family="ui-sans-serif, system-ui, sans-serif"');
      expect(tag).toContain('font-size="10"');
      expect(tag).toContain("font-variant-numeric: tabular-nums");
    }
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

/* The surface ----------------------------------------------------------------- */

/**
 * The figure as the host can draw it: one image, one surface, one node over it.
 *
 * v1.4.0's chart was live DOM, so its crosshair was a stroke inside the `<svg>`
 * and a pointer move re-rendered the whole figure. The host has no path or circle
 * node, so the figure is `Images.FromSvg` and the crosshair is a box over the
 * surface. These tests hold the view to what that costs: a decode per payload and
 * not per pointer move, the release of an image only after its replacement exists,
 * the crosshair taken from the geometry rather than from a second build, and the
 * readout the dashboard printed on hover.
 *
 * The host library is the shared render fixture, plus `surface`: the fixture
 * records `box`, `row` and `text`, and a surface carries the handlers this file
 * drives.
 */

/** One node the fake library handed back: its kind and the arguments it took. */
type RenderedNode = ReturnType<typeof hostUi.box>;

/** `ui.surface`: the props whole, so a test can call the handlers it was given. */
function surface(props: Record<string, unknown>): RenderedNode {
  return { kind: "surface", args: [props] };
}

const HOST_LIBRARY = { ...hostUi, surface };

function installHostLibrary(): () => void {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === "@opencode/ui") return HOST_LIBRARY;
    return load.call(this, request, parent, isMain);
  };
  return () => {
    loader._load = load;
  };
}

let restoreHostLibrary: () => void;
let viewModule: typeof import("../src/psychoscript/ui/charts/usage-step-chart-view.js");

beforeAll(async () => {
  restoreHostLibrary = installHostLibrary();
  viewModule = await import("../src/psychoscript/ui/charts/usage-step-chart-view.js");
});

afterAll(() => {
  restoreHostLibrary();
});

/** The children a node drew: the last argument, when it is a list. */
function childrenOf(node: unknown): unknown[] {
  if (node === null || typeof node !== "object") return [];
  const args = (node as RenderedNode).args;
  const last = args[args.length - 1];
  return Array.isArray(last) ? last : [];
}

/** Every node under one, itself included, in draw order. */
function descendants(node: unknown): RenderedNode[] {
  const found: RenderedNode[] = [];
  const visit = (current: unknown): void => {
    if (current === null || typeof current !== "object") return;
    const rendered = current as RenderedNode;
    if (typeof rendered.kind !== "string") return;
    found.push(rendered);
    for (const child of childrenOf(rendered)) visit(child);
  };
  visit(node);
  return found;
}

function allOf(node: unknown, kind: string): RenderedNode[] {
  return descendants(node).filter((rendered) => rendered.kind === kind);
}

/** Every string a node draws, in draw order. */
function texts(node: unknown): string[] {
  return allOf(node, "text").map((rendered) => String(rendered.args[0]));
}

/** The one surface in a tree, as the props it was given. */
function surfaceProps(node: unknown): Record<string, unknown> {
  const drawn = allOf(node, "surface");
  expect(drawn).toHaveLength(1);
  return (drawn[0]?.args[0] ?? {}) as Record<string, unknown>;
}

/**
 * The box that owns the surface: the node the host reports the pointer's arrival
 * and departure on, since a surface has no leave event of its own
 * (`opencode.d.ts:1973-2104`).
 */
function plotBox(node: unknown): RenderedNode {
  const drawn = allOf(node, "box").find((rendered) => {
    const children = childrenOf(rendered);
    return children.some((child) => (child as RenderedNode | null)?.kind === "surface");
  });
  expect(drawn).toBeDefined();
  return drawn as RenderedNode;
}

/** The hover handler that box was given, so a test can move the pointer out. */
function hoverOf(node: unknown): (event: { kind: "hover"; entered: boolean }) => void {
  const props = plotBox(node).args[0] as Record<string, unknown>;
  expect(props.onHover).toBeTypeOf("function");
  return props.onHover as (event: { kind: "hover"; entered: boolean }) => void;
}

/** The crosshair's spacer: the box sized to the inspected step's own share. */
function crosshairSpacer(node: unknown): RenderedNode | undefined {
  return allOf(node, "box").find((rendered) => {
    const props = rendered.args[0] as { w?: string } | undefined;
    return typeof props?.w === "string" && props.w.endsWith("%");
  });
}

/** The readout row: the only row in the tree laid out with a gap. */
function readoutTexts(node: unknown): string[] {
  const row = allOf(node, "row").find((rendered) => {
    const props = rendered.args[0] as { gap?: number } | undefined;
    return props?.gap === 12;
  });
  return row === undefined ? [] : texts(row);
}

interface FakeImages {
  /** Every SVG handed to `FromSvg`, in decode order. */
  readonly created: string[];
  /** Every image handed to `Release`, in release order. */
  readonly released: unknown[];
  /** The calls themselves, so their order can be read: `FromSvg` before `Release`. */
  readonly order: string[];
  readonly service: { FromSvg(svg: string): unknown; Release(image: unknown): void };
}

/** The host's image cache: it hands out ids and records what the view did with them. */
function fakeImages(): FakeImages {
  let next = 0;
  const created: string[] = [];
  const released: unknown[] = [];
  const order: string[] = [];
  const service = {
    FromSvg(svg: string): unknown {
      next += 1;
      created.push(svg);
      order.push("FromSvg");
      return { id: next };
    },
    Release(image: unknown): void {
      released.push(image);
      order.push("Release");
    },
  };
  return { created, released, order, service };
}

/**
 * The same cache as it behaves when it will not decode: `FromSvg` answers `null`
 * (`opencode.d.ts:10687`) for the first `refusals` documents and ids after that.
 */
function refusingImages(refusals: number): FakeImages {
  let left = refusals;
  let next = 0;
  const created: string[] = [];
  const released: unknown[] = [];
  const order: string[] = [];
  const service = {
    FromSvg(svg: string): unknown {
      created.push(svg);
      order.push("FromSvg");
      if (left > 0) {
        left -= 1;
        return null;
      }
      next += 1;
      return { id: next };
    },
    Release(image: unknown): void {
      released.push(image);
      order.push("Release");
    },
  };
  return { created, released, order, service };
}

type ViewInput = Parameters<typeof buildUsageStepChart>[0] & { version?: string };
type View = ReturnType<typeof viewModule.createUsageStepChartView>;

function viewFor(images: FakeImages): { view: View; fires: number[] } {
  const fires: number[] = [];
  const view = viewModule.createUsageStepChartView({
    images: images.service as unknown as Parameters<
      typeof viewModule.createUsageStepChartView
    >[0]["images"],
    fire: () => {
      fires.push(fires.length);
    },
  });
  return { view, fires };
}

/** The payload every case here draws: the five-hour window, read as remaining. */
function chartInput(overrides: Partial<ViewInput> = {}): ViewInput {
  return {
    window: fiveHourWindow(),
    accountLabel: "Copilot",
    mode: "remaining",
    range: "current",
    nowMs: DST_DAY + 5 * HOUR,
    offsetAt: zoneOffset("Europe/London"),
    palette: PALETTE,
    ...overrides,
  };
}

/**
 * The reviewer's hand-over fixture: a two-day Usage window ending at the split,
 * `2026-03-01T00:00Z`, whose runway projection draws the axis out to
 * `2026-04-30T23:00Z`.
 *
 * The drawn axis's middle tick lands at `2026-03-30T23:30Z`, so a quota table
 * that opens before it dates that tick `+01:00` while one that opens after it
 * leaves the usage table's clamp (GMT) to date it. Both openings name the same
 * offset, which is what makes the table's entries alone the wrong key.
 */
const HANDOVER = (() => {
  const splitMs = Date.UTC(2026, 2, 1);
  const drawnEndMs = Date.UTC(2026, 3, 30, 23);
  const middleTickMs = Date.UTC(2026, 2, 30, 23, 30);
  const usageSpans = [{ fromMs: splitMs - 2 * DAY, offsetSeconds: 0 }];
  const window = buildWindow({
    label: "5h",
    rowKey: "five_hour",
    metric: { kind: "window", window: "five_hour" },
    axis: { startMs: Date.UTC(2026, 1, 28), endMs: splitMs },
    points: [{ at: Date.UTC(2026, 1, 28), width: 2 * DAY, remaining: 60 }],
    links: [],
  });
  const base = {
    window,
    accountLabel: "Copilot",
    mode: "remaining" as const,
    range: "current" as const,
    nowMs: splitMs,
    palette: PALETTE,
    runway: {
      kind: "lasts_past_reset" as const,
      resetAtMs: drawnEndMs,
      projectedRemainingPercent: 10,
    },
    utcOffsets: usageSpans,
  };
  /** The same figure with one quota table composed past the split. */
  const withQuota = (openingMs: number) => {
    const quota = [{ fromMs: openingMs, offsetSeconds: 3600 }];
    return {
      ...base,
      beyondUtcOffsets: quota,
      offsetAt: offsetFromSpansBeyond(usageSpans, quota, splitMs),
    };
  };
  return { splitMs, drawnEndMs, middleTickMs, withQuota };
})();

/** The keys a focused surface receives, and the step they land on. */
function driver(view: View, input: ViewInput) {
  const key = (value: string): void => {
    const props = surfaceProps(view.render(input));
    (props.onKeyDown as (event: { key: string }) => void)({ key: value });
  };
  return {
    key,
    /** Home, then forward: the step at an index, whatever the last one was. */
    goTo(index: number): void {
      key("Home");
      for (let step = 0; step < index; step += 1) key("ArrowRight");
      expect(view.inspected()).toBe(index);
    },
    readout(): string[] {
      return readoutTexts(view.render(input));
    },
  };
}

describe("the usage step chart surface", () => {
  it("decodes one image per payload, not one per frame", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const input = chartInput();
    view.render(input);
    view.render(input);
    view.render({ ...input, nowMs: input.nowMs });
    expect(images.created).toHaveLength(1);
    expect(images.order).toEqual(["FromSvg"]);
    // Nothing moved, so nothing asked the host to draw again either.
    expect(fires).toHaveLength(0);
    view.dispose();
  });

  it("decodes the next figure before releasing the one on screen", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    view.render(input);
    view.render({ ...input, nowMs: input.nowMs + MINUTE });
    // The frame that draws the new image is the first that no longer draws the
    // old one, so the release follows the decode and never precedes it.
    expect(images.order).toEqual(["FromSvg", "FromSvg", "Release"]);
    expect(images.released).toEqual([{ id: 1 }]);
    view.dispose();
  });

  it("rebuilds when the reading, the mode or the caller's version moves", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    view.render(input);
    view.render(input);
    expect(images.created).toHaveLength(1);
    view.render({ ...input, mode: "used" });
    expect(images.created).toHaveLength(2);
    view.render({ ...input, mode: "used", version: "dark" });
    expect(images.created).toHaveLength(3);
    const replaced = {
      ...input.window,
      points: input.window.points.map((point, index) =>
        index === 0 ? { ...point, remainingPercent: 40 } : point,
      ),
    };
    // A replaced reading moves the line: a version that only counted the points
    // would leave the old figure on screen.
    view.render({ ...input, mode: "used", version: "dark", window: replaced });
    expect(images.created).toHaveLength(4);
    view.dispose();
  });

  it("keys the figure by the session and week boundaries it steps with", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    const sessions = sessionSibling();
    view.render({ ...input, sessions });
    expect(images.created).toHaveLength(1);

    // The card's own 5h epochs are what a session step opens and closes on: each
    // point's `startMs`, the reset instant its last reading carries, and each boundary
    // link's instant (`src/ui/usage-step-grid.ts:146-180`). A payload that moved only
    // one boundary drew a different figure, so it has to be a different key — the
    // points, links and intervals of the plotted window are untouched.
    const movedSession = {
      ...sessions,
      links: [
        sessions.links[0]!,
        { kind: "boundary" as const, boundary: "reset" as const, atMs: DST_DAY - DAY },
      ],
    };
    view.render({ ...input, sessions: movedSession });
    expect(images.created).toHaveLength(2);

    // A weekly epoch is the same kind of boundary, from the card's weekly window.
    const weeks = { points: sessions.points, links: sessions.links };
    view.render({ ...input, sessions: movedSession, weeks });
    expect(images.created).toHaveLength(3);
    const movedWeek = {
      points: weeks.points.map((point, index) =>
        index === 0 ? { ...point, startMs: point.startMs - HOUR } : point,
      ),
      links: weeks.links,
    };
    view.render({ ...input, sessions: movedSession, weeks: movedWeek });
    expect(images.created).toHaveLength(4);
    // And a series that did not move still rebuilds nothing.
    view.render({ ...input, sessions: movedSession, weeks: movedWeek });
    expect(images.created).toHaveLength(4);
    view.dispose();
  });

  it("keys the figure by where a boundary sits, not only by its instant", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput({ window: weeklyWindow() });
    const start = DST_DAY - 3 * DAY;
    const resetAt = start + DAY;
    // The same four readings in both series, with the reset instant unchanged: only
    // the boundary's index moves. The grid reads the link *before* each reading
    // (`src/ui/usage-step-grid.ts:161`), so the epoch opens over another reading and is
    // closed by the other one's reset — the last reading of an epoch carries its
    // provider reset, which is the reading at index 3 here and not the one at index 2.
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
        endMs: resetAt,
        remainingPercent: 41,
        sampleCount: 19,
        source: "opencode-poll",
      },
      {
        startMs: resetAt,
        endMs: resetAt + 5 * HOUR,
        remainingPercent: 100,
        sampleCount: 12,
        source: "opencode-poll",
      },
      {
        startMs: resetAt + 5 * HOUR,
        endMs: resetAt + DAY,
        remainingPercent: 62,
        sampleCount: 19,
        source: "opencode-poll",
        resetAtMs: resetAt + 2 * HOUR,
      },
    ];
    const settled: UsageLink[] = [
      { kind: "observed" },
      { kind: "observed" },
      { kind: "boundary", boundary: "reset", atMs: resetAt },
    ];
    const moved: UsageLink[] = [
      { kind: "observed" },
      { kind: "boundary", boundary: "reset", atMs: resetAt },
      { kind: "observed" },
    ];
    // Every boundary instant in both series is the one `resetAt`, and every reading is
    // the same reading — yet a session step lands elsewhere, so this is the dashboard's
    // grid giving two different figures for two payloads a key could confuse.
    const spansOf = (links: readonly UsageLink[]) =>
      buildDashboardGrid({
        axis: input.window.axis,
        plotWidth: PLOT.width,
        timeZone: "Europe/London",
        rule: usageWindowStepRule(input.window),
        sessions: { points, links },
      }).spans;
    expect(spansOf(settled)).not.toEqual(spansOf(moved));

    view.render({ ...input, sessions: { points, links: settled } });
    expect(images.created).toHaveLength(1);
    view.render({ ...input, sessions: { points, links: moved } });
    expect(images.created).toHaveLength(2);
    // And a frame that moves neither still rebuilds nothing.
    view.render({ ...input, sessions: { points, links: moved } });
    expect(images.created).toHaveLength(2);
    view.dispose();
  });

  it("rebuilds when the zone or the window's own metric moves", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    view.render(input);
    expect(images.created).toHaveLength(1);
    // The same payload read in another zone dates every tick differently, and
    // the zone is a function, so the memo has to look at what it answers.
    view.render({ ...input, offsetAt: zoneOffset("Asia/Tokyo") });
    expect(images.created).toHaveLength(2);
    // The typed metric decides how the plot is stepped (`usageWindowStepRule`),
    // so a payload that replaces it draws a different figure over the same rows.
    const restated = {
      ...input.window,
      metric: { kind: "window" as const, window: "week" as const },
    };
    view.render({ ...input, offsetAt: zoneOffset("Asia/Tokyo"), window: restated });
    expect(images.created).toHaveLength(3);
    // And nothing else moved, so a frame of the same payload still rebuilds none.
    view.render({ ...input, offsetAt: zoneOffset("Asia/Tokyo"), window: restated });
    expect(images.created).toHaveLength(3);
    view.dispose();
  });

  it("keys the figure by the payload's own offset table when it is handed one", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    const axis = input.window.axis;
    // Europe/London's clocks went forward at 01:00Z on 29 March 2026, which is
    // inside this payload's five-hour axis, and a table is what the panel builds
    // the offset from (`offsetFromSpans`).
    const spans = [
      { fromMs: axis.startMs - HOUR, offsetSeconds: 0 },
      { fromMs: Date.UTC(2026, 2, 29, 1), offsetSeconds: 3600 },
    ];
    const viaTable = viewModule.chartVersion({ ...input, utcOffsets: spans });
    // The table's steps reach the key, so a payload that moves a transition draws
    // a different figure even though the closure answering the offset is new.
    expect(viaTable).toContain(`${Date.UTC(2026, 2, 29, 1)}@3600`);
    // And the table and the seam's own answer describe the same zone: the walk is
    // not a sample of it, it finds the same step the table states.
    expect(viaTable).toBe(viewModule.chartVersion(input));
    view.render({ ...input, utcOffsets: spans });
    view.render({ ...input, utcOffsets: spans });
    expect(images.created).toHaveLength(1);
    // A moved transition is another zone, so another figure.
    view.render({
      ...input,
      utcOffsets: [spans[0]!, { fromMs: Date.UTC(2026, 2, 30, 1), offsetSeconds: 3600 }],
    });
    expect(images.created).toHaveLength(2);
    view.dispose();
  });

  it("rebuilds when a quota table's hand-over crosses a date the figure draws", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    // Both tables name `+01:00`, but only the first is in force at the drawn
    // middle tick: the second still leaves the usage table's clamp to date it.
    const before = HANDOVER.withQuota(Date.UTC(2026, 2, 30));
    const after = HANDOVER.withQuota(Date.UTC(2026, 3, 1));

    // The drawn dates themselves, from the figure's own ticks: `23:30Z` on
    // 30 March is 00:30 BST on 31 March under the first table and 23:30 GMT on
    // 30 March under the second. The old key normalized the opening away and
    // left the first image — and so "31 Mar" — on screen.
    const drawnBefore = buildUsageStepChart(before);
    const drawnAfter = buildUsageStepChart(after);
    expect(drawnBefore.axis.endMs).toBe(HANDOVER.drawnEndMs);
    expect(drawnBefore.ticks.time.map((tick) => tick.label)).toEqual(["28 Feb", "31 Mar", "1 May"]);
    expect(drawnAfter.ticks.time.map((tick) => tick.label)).toEqual(["28 Feb", "30 Mar", "1 May"]);

    const beforeKey = viewModule.chartVersion(before);
    const afterKey = viewModule.chartVersion(after);
    expect(beforeKey).toContain(`${HANDOVER.middleTickMs}@3600`);
    expect(afterKey).toContain(`${HANDOVER.middleTickMs}@0`);
    expect(beforeKey).not.toBe(afterKey);

    view.render(before);
    view.render(before);
    expect(images.created).toHaveLength(1);
    view.render(after);
    expect(images.created).toHaveLength(2);
    view.dispose();
  });

  it("rebuilds when a quota table's hand-over crosses a step the grid draws", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    // The reviewer's weekly probe: a weekly window read in five-hour sessions with
    // no sibling series, so its grid is the clock's. The two-day axis is drawn out
    // to 31 March by the runway projection, and both quota tables open between the
    // same two ticks. Only the grid boundary the last step ends on moves: the zone
    // reads 23:00Z as the next local midnight under the first table and 00:00Z as
    // that midnight under the second.
    const splitMs = Date.UTC(2026, 2, 1, 22);
    const window = buildWindow({
      label: "Week",
      rowKey: "week",
      metric: { kind: "window", window: "week" },
      axis: { startMs: Date.UTC(2026, 1, 28), endMs: splitMs },
      points: [{ at: Date.UTC(2026, 2, 1, 21, 30), width: 30 * MINUTE, remaining: 60 }],
      links: [],
    });
    const usageSpans = [{ fromMs: splitMs - 2 * DAY, offsetSeconds: 0 }];
    const base = {
      window,
      accountLabel: "Copilot",
      mode: "remaining" as const,
      range: "current" as const,
      nowMs: splitMs,
      palette: PALETTE,
      runway: {
        kind: "lasts_past_reset" as const,
        resetAtMs: Date.UTC(2026, 2, 31),
        projectedRemainingPercent: 10,
      },
      utcOffsets: usageSpans,
    };
    const withQuota = (openingMs: number) => {
      const quota = [{ fromMs: openingMs, offsetSeconds: 3600 }];
      return {
        ...base,
        beyondUtcOffsets: quota,
        offsetAt: offsetFromSpansBeyond(usageSpans, quota, splitMs),
      };
    };
    const before = withQuota(Date.UTC(2026, 2, 1, 23));
    const after = withQuota(Date.UTC(2026, 2, 2, 1));

    // The ticks do not move: 23:00Z and 00:00Z print the same dates under their
    // own table. The step the reading falls in is the difference.
    const drawnBefore = buildUsageStepChart(before);
    const drawnAfter = buildUsageStepChart(after);
    expect(drawnBefore.ticks.time.map((tick) => tick.label)).toEqual([
      "28 Feb",
      "15 Mar",
      "31 Mar",
    ]);
    expect(drawnAfter.ticks.time.map((tick) => tick.label)).toEqual(["28 Feb", "15 Mar", "31 Mar"]);
    expect(drawnBefore.geometry.timeSteps.map((step) => step.endMs)).toEqual([
      Date.UTC(2026, 2, 1, 23),
    ]);
    expect(drawnAfter.geometry.timeSteps.map((step) => step.endMs)).toEqual([Date.UTC(2026, 2, 2)]);

    // The key has to see the boundary, or the second frame keeps the first figure:
    // its retained step ends at 23:00Z and the second table dates that instant
    // `1 Mar 23:00`, so the readout would print the stale span.
    view.render(before);
    view.render(before);
    expect(images.created).toHaveLength(1);
    const keys = driver(view, before);
    keys.goTo(0);
    expect(keys.readout()[0]).toBe("5h session · 1 Mar 20:00–2 Mar 00:00");

    view.render(after);
    expect(images.created).toHaveLength(2);
    expect(readoutTexts(view.render(after))[0]).toBe("5h session · 1 Mar 20:00–2 Mar 00:00");
    view.dispose();
  });

  it("keeps the figure when the quota table's opening moves between drawn dates", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    // Every quota poll rebuilds the table's opening entry (the poll minus its
    // two-day margin). Both openings sit between the same two drawn instants and
    // name the same offset, so no date on the figure moves and the image stays.
    const early = HANDOVER.withQuota(Date.UTC(2026, 2, 30));
    const later = HANDOVER.withQuota(Date.UTC(2026, 2, 30, 6));
    expect(early.offsetAt(HANDOVER.middleTickMs)).toBe(3600);
    expect(later.offsetAt(HANDOVER.middleTickMs)).toBe(3600);
    expect(viewModule.chartVersion(later)).toBe(viewModule.chartVersion(early));
    view.render(early);
    view.render(later);
    expect(images.created).toHaveLength(1);
    view.dispose();
  });

  it("retries a figure the image cache refused instead of caching the refusal", () => {
    const images = refusingImages(1);
    const { view } = viewFor(images);
    const input = chartInput();
    // `Images.FromSvg` answers `null` when it will not decode the document
    // (`opencode.d.ts:10687`). That is not a settled figure: caching the version
    // would leave the plot empty for as long as the payload lived.
    const first = view.render(input);
    expect(images.order).toEqual(["FromSvg"]);
    expect(surfaceProps(first).image).toBeUndefined();
    const second = view.render(input);
    expect(images.order).toEqual(["FromSvg", "FromSvg"]);
    expect(surfaceProps(second).image).toEqual({ id: 1 });
    // Once it decodes, the figure is kept as usual.
    view.render(input);
    expect(images.created).toHaveLength(2);
    view.dispose();
  });

  it("moves the crosshair from the pointer without redrawing the figure", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const input = chartInput();
    const chart = buildUsageStepChart(input);
    view.render(input);
    const props = surfaceProps(view.render(input));
    const move = props.onPointerMove as (event: {
      inside: boolean;
      nx: number;
      ny: number;
    }) => void;
    move({ inside: true, nx: 0.5, ny: 0.5 });
    expect(fires).toHaveLength(1);
    expect(view.inspected()).toBe(chart.geometry.stepAtX(0.5 * chart.size.width));
    // The pointer cost a node, not a decode.
    expect(images.created).toHaveLength(1);
    const index = view.inspected();
    expect(index).toBeTypeOf("number");
    const step = chart.geometry.timeSteps[index as number];
    const share = (chart.geometry.xForMs(step?.anchorMs ?? 0) / chart.size.width) * 100;
    const drawn = view.render(input);
    const spacer = allOf(drawn, "box").find((rendered) => {
      const own = rendered.args[0] as { w?: string } | undefined;
      return own?.w === `${share}%`;
    });
    expect(spacer).toBeDefined();
    // The surface still draws the image it already had.
    expect(surfaceProps(drawn).image).toEqual({ id: 1 });
    view.dispose();
  });

  it("clears the crosshair and the readout when the pointer leaves", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const input = chartInput();
    view.render(input);
    const move = surfaceProps(view.render(input)).onPointerMove as (event: {
      inside: boolean;
      nx: number;
      ny: number;
    }) => void;
    move({ inside: true, nx: 0.5, ny: 0.5 });
    const inspected = view.inspected();
    expect(inspected).toBeTypeOf("number");
    expect(crosshairSpacer(view.render(input))).toBeDefined();
    const hover = hoverOf(view.render(input));
    // The pointer arriving says nothing about the step the keyboard chose, so
    // only the departure clears (1.4.0's `onPointerLeave`,
    // `74e8fcfd:src/ui/components/usage-window-chart.tsx:629`).
    hover({ kind: "hover", entered: true });
    expect(view.inspected()).toBe(inspected);
    hover({ kind: "hover", entered: false });
    expect(view.inspected()).toBeUndefined();
    const cleared = view.render(input);
    // Nothing is inspected, so nothing is drawn over the figure and nothing is
    // read out under it: the crosshair and the readout both go.
    expect(crosshairSpacer(cleared)).toBeUndefined();
    expect(readoutTexts(cleared)).toEqual([]);
    // The figure itself never moved: a leave costs a node, not a decode.
    expect(images.created).toHaveLength(1);
    expect(fires).toHaveLength(2);
    view.dispose();
  });

  it("walks the steps with the keys the dashboard's slider answered", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const input = chartInput();
    const chart = buildUsageStepChart(input);
    const count = chart.geometry.timeSteps.length;
    expect(count).toBeGreaterThan(3);
    const keys = driver(view, input);
    keys.key("End");
    expect(view.inspected()).toBe(count - 1);
    keys.key("Home");
    expect(view.inspected()).toBe(0);
    keys.key("ArrowRight");
    expect(view.inspected()).toBe(1);
    keys.key("ArrowDown");
    expect(view.inspected()).toBe(2);
    keys.key("ArrowLeft");
    expect(view.inspected()).toBe(1);
    keys.key("ArrowUp");
    expect(view.inspected()).toBe(0);
    // The ends hold: a key past them is the end it is already on.
    keys.key("ArrowLeft");
    expect(view.inspected()).toBe(0);
    keys.key("End");
    keys.key("ArrowRight");
    expect(view.inspected()).toBe(count - 1);
    // Seven moves of nine presses: the ends hold, so the two past them do not.
    expect(fires).toHaveLength(7);
    expect(images.created).toHaveLength(1);
    view.dispose();
  });

  it("reads the inspected step the way the dashboard's tooltip did", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    const chart = buildUsageStepChart(input);
    const keys = driver(view, input);
    keys.goTo(0);
    const first = keys.readout();
    expect(first[0]).toBe("29 Mar 00:00–00:30");
    expect(first).toContain("Remaining 100.00%");
    // One burn later: the step's own drop, signed as the remaining plot reads it.
    keys.goTo(1);
    const second = keys.readout();
    expect(second).toContain("Remaining 90.00%");
    expect(second).toContain("−10%");
    // A step that is not simply observed says what it is
    // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:81-97`).
    const boundary = chart.geometry.timeSteps.findIndex((step) => step.kind !== "observed");
    expect(boundary).toBeGreaterThan(-1);
    keys.goTo(boundary);
    // The fixture's reset link carries no instant, and the dashboard said so in
    // words rather than drawing an empty boundary
    // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:81-97`).
    expect(keys.readout()).toContain("Reset time unknown");
    const linked = fiveHourWindow();
    const placed: ViewInput = {
      ...input,
      window: {
        ...linked,
        links: linked.links.map((link, index) =>
          index === 2
            ? ({
                kind: "boundary",
                boundary: "reset",
                atMs: linked.points[3]?.startMs,
              } as UsageLink)
            : link,
        ),
      },
    };
    const placedChart = buildUsageStepChart(placed);
    const placedBoundary = placedChart.geometry.timeSteps.findIndex(
      (step) => step.boundary === "reset" && step.boundaryAtMs !== undefined,
    );
    expect(placedBoundary).toBeGreaterThan(-1);
    const placedView = viewFor(images);
    const placedKeys = driver(placedView.view, placed);
    placedKeys.goTo(placedBoundary);
    expect(placedKeys.readout()).toContain("Reset");
    placedView.view.dispose();
    view.dispose();
  });

  it("hands the host a filled, focusable surface named after the step", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    const keys = driver(view, input);
    const idle = surfaceProps(view.render(input));
    expect(idle.focusable).toBe(true);
    expect(idle.fit).toBe("contain");
    expect(idle.h).toBe("full");
    expect(idle.w).toBe("full");
    expect(idle.image).toEqual({ id: 1 });
    expect(String(idle.label).length).toBeGreaterThan(0);
    keys.goTo(1);
    const named = surfaceProps(view.render(input));
    expect(String(named.label)).toContain("Remaining 90.00%");
    view.dispose();
  });

  it("scales the figure proportionally instead of stretching it", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    const props = surfaceProps(view.render(input));
    // v1.4.0's figure kept its own aspect ratio as the layout narrowed
    // (`74e8fcfd:src/ui/styles.css:1269-1271`: `width: 100%; height: auto`),
    // so a 900-unit plot drew at 900:132 and at 450:66, never at 450:132.
    // `fill` is the fit that stretches: it squashed the whole figure — the
    // curve, the dots and the axis figures — into whatever width it got.
    // `contain` is the proportional fit the surface offers.
    expect(props.fit).toBe("contain");
    expect(props.fit).not.toBe("fill");
    // The surface fills the box rather than a height of its own: the box is the
    // figure's own shape, so the fit has no spare space to centre the drawing in.
    expect(props.h).toBe("full");
    expect(props.w).toBe("full");
    view.dispose();
  });

  it("keeps the crosshair on the drawn point at a width wider than the figure", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const input = chartInput();
    const chart = buildUsageStepChart(input);
    const props = surfaceProps(view.render(input));
    const box = plotBox(view.render(input));
    const shape = box.args[0] as { w?: unknown; aspect?: number } | undefined;
    // A share of the box is a share of the drawing only when the two have the
    // same shape. `contain` centres the image it fits, so a box of any other
    // aspect letterboxes the figure and every percentage of the box drifts from
    // the point it names by up to half that letterbox.
    expect(shape?.aspect).toBeCloseTo(
      USAGE_STEP_CHART_SIZE.width / USAGE_STEP_CHART_SIZE.height,
      10,
    );
    expect(props.fit).toBe("contain");
    // So for any width the panel takes — the figure's own 900 units, narrower, and
    // wider — the rect `contain` draws into is the box's own rect, and the
    // crosshair's share of the box is its share of the drawing.
    const aspect = shape?.aspect as number;
    for (const width of [360, 900, 1400]) {
      const boxHeight = width / aspect;
      const scale = Math.min(
        width / USAGE_STEP_CHART_SIZE.width,
        boxHeight / USAGE_STEP_CHART_SIZE.height,
      );
      const drawn = {
        width: USAGE_STEP_CHART_SIZE.width * scale,
        height: USAGE_STEP_CHART_SIZE.height * scale,
      };
      expect(drawn.width).toBeCloseTo(width, 6);
      expect(drawn.height).toBeCloseTo(boxHeight, 6);
    }
    const move = props.onPointerMove as (event: {
      inside: boolean;
      nx: number;
      ny: number;
    }) => void;
    move({ inside: true, nx: 0.5, ny: 0.5 });
    expect(fires).toHaveLength(1);
    const index = view.inspected();
    expect(index).toBeTypeOf("number");
    const step = chart.geometry.timeSteps[index as number];
    // At 1400 units the figure's 900-unit coordinate space is scaled by 1400/900
    // and not centred in anything: the crosshair's spacer is that same share.
    const share =
      ((step?.anchorMs === undefined ? 0 : chart.geometry.xForMs(step.anchorMs)) /
        USAGE_STEP_CHART_SIZE.width) *
      100;
    const drawnTree = view.render(input);
    const spacer = allOf(drawnTree, "box").find((rendered) => {
      const own = rendered.args[0] as { w?: string } | undefined;
      return own?.w === `${share}%`;
    });
    expect(spacer).toBeDefined();
    view.dispose();
  });

  it("prints the end day when a row's own span crosses midnight", () => {
    const images = fakeImages();
    const offsetAt = zoneOffset("UTC");
    const startsAt = Date.UTC(2026, 2, 29, 22);
    const endsAt = Date.UTC(2026, 2, 30, 3);
    // One stored reading whose plateau runs from 22:00 to 03:00: a reading is
    // its own step, so its span is the five hours it held.
    const window = buildWindow({
      label: "5h",
      rowKey: "five_hour",
      metric: { kind: "window", window: "five_hour" },
      axis: { startMs: startsAt, endMs: endsAt },
      points: [{ at: startsAt, width: 5 * HOUR, remaining: 64 }],
      links: [],
    });
    const input = chartInput({ window, offsetAt, nowMs: endsAt });
    const { view } = viewFor(images);
    const keys = driver(view, input);
    keys.goTo(0);
    // v1.4.0's `usageClockSpanText` prints the end day only when it differs
    // (`src/ui/usage-step-grid.ts:356-363`), so a plateau that crosses midnight
    // names both days and one that does not names one.
    expect(keys.readout()[0]).toBe("29 Mar 22:00–30 Mar 03:00");
    const nearMidnight = buildWindow({
      label: "5h",
      rowKey: "five_hour",
      metric: { kind: "window", window: "five_hour" },
      axis: { startMs: startsAt, endMs: endsAt },
      points: [{ at: startsAt, width: 90 * MINUTE, remaining: 64 }],
      links: [],
    });
    const sameDay = viewFor(images);
    const sameDayKeys = driver(sameDay.view, chartInput({ window: nearMidnight, offsetAt }));
    sameDayKeys.goTo(0);
    expect(sameDayKeys.readout()[0]).toBe("29 Mar 22:00–23:30");
    // A five-hour session cut from the card's own window crosses midnight the
    // same way, and keeps its own wording in front of the span.
    const weekly = buildWindow({
      label: "Week",
      rowKey: "weekly",
      metric: { kind: "window", window: "week" },
      axis: { startMs: Date.UTC(2026, 2, 29), endMs: Date.UTC(2026, 2, 31) },
      points: [
        { at: startsAt, width: HOUR, remaining: 70 },
        { at: startsAt + 3 * HOUR, width: HOUR, remaining: 55 },
      ],
      links: [{ kind: "observed" }],
    });
    const sessions = {
      points: [{ ...(weekly.points[0] as UsagePoint) }],
      links: [],
    };
    const sessionView = viewFor(images);
    const sessionKeys = driver(
      sessionView.view,
      chartInput({ window: weekly, sessions, offsetAt, nowMs: endsAt }),
    );
    sessionKeys.goTo(0);
    expect(sessionKeys.readout()[0]).toBe("5h session · 29 Mar 22:00–30 Mar 03:00");
    view.dispose();
    sameDay.view.dispose();
    sessionView.view.dispose();
  });

  it("names the surface the way 1.4.0's aria-valuetext did", () => {
    const images = fakeImages();
    const offsetAt = zoneOffset("UTC");
    const startsAt = Date.UTC(2026, 2, 29, 9);
    const window = buildWindow({
      label: "5h",
      rowKey: "five_hour",
      metric: { kind: "window", window: "five_hour" },
      axis: { startMs: startsAt, endMs: startsAt + 2 * HOUR },
      points: [
        { at: startsAt, width: 30 * MINUTE, remaining: 100 },
        { at: startsAt + 30 * MINUTE, width: 30 * MINUTE, remaining: 90 },
        { at: startsAt + HOUR, width: 30 * MINUTE, remaining: 74 },
      ],
      links: [{ kind: "observed" }, { kind: "observed" }],
    });
    const input = chartInput({ window, offsetAt, nowMs: startsAt + 2 * HOUR });
    const { view } = viewFor(images);
    // Nothing inspected: 1.4.0's `ariaText` said exactly this
    // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:372-390`).
    expect(surfaceProps(view.render(input)).label).toBe("No usage measurements in this range");
    const keys = driver(view, input);
    keys.goTo(0);
    expect(surfaceProps(view.render(input)).label).toBe(
      "5h, 29 Mar 09:00–09:30, Remaining 100.00%, Observed",
    );
    keys.goTo(1);
    // A measured change of the allowance is the one thing the sentence adds,
    // and only when there is one to report.
    expect(surfaceProps(view.render(input)).label).toBe(
      "5h, 29 Mar 09:30–10:00, Remaining 90.00%, observed change −10% of the allowance, Observed",
    );
    expect(surfaceProps(view.render({ ...input, mode: "used" })).label).toBe(
      "5h, 29 Mar 09:30–10:00, Used 10.00%, observed change +10% of the allowance, Observed",
    );
    // A step that is not simply observed says so in place of `Observed`.
    const reset = buildWindow({
      label: "5h",
      rowKey: "five_hour",
      metric: { kind: "window", window: "five_hour" },
      axis: { startMs: startsAt, endMs: startsAt + 2 * HOUR },
      points: [
        { at: startsAt, width: 30 * MINUTE, remaining: 40 },
        { at: startsAt + 30 * MINUTE, width: 30 * MINUTE, remaining: 100 },
      ],
      links: [{ kind: "boundary", boundary: "reset" }],
    });
    const resetView = viewFor(images);
    const resetKeys = driver(
      resetView.view,
      chartInput({ window: reset, offsetAt, nowMs: startsAt + 2 * HOUR }),
    );
    resetKeys.goTo(1);
    expect(surfaceProps(resetView.view.render(chartInput({ window: reset, offsetAt }))).label).toBe(
      "5h, 29 Mar 09:30–10:00, Remaining 100.00%, Reset time unknown",
    );
    view.dispose();
    resetView.view.dispose();
  });

  it("draws an empty stage, and says so, when the window has no reading", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const empty = buildWindow({
      label: "5h",
      rowKey: "five_hour",
      metric: { kind: "window", window: "five_hour" },
      axis: { startMs: DST_DAY, endMs: DST_DAY + 5 * HOUR },
      points: [],
      links: [],
    });
    const drawn = view.render(chartInput({ window: empty }));
    expect(images.order).toEqual([]);
    expect(texts(drawn)).toContain("No history in this range.");
    expect(surfaceProps(drawn).image).toBeUndefined();
    expect(texts(drawn)).not.toContain("Remaining 100.00%");
    view.dispose();
  });

  it("releases the figure when a range with no reading replaces it", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    const empty = buildWindow({
      label: "5h",
      rowKey: "five_hour",
      metric: { kind: "window", window: "five_hour" },
      axis: { startMs: DST_DAY, endMs: DST_DAY + 5 * HOUR },
      points: [],
      links: [],
    });
    view.render(input);
    const drawn = view.render({ ...input, window: empty });
    expect(images.order).toEqual(["FromSvg", "Release"]);
    // The surface draws nothing rather than an id the cache already freed.
    expect(surfaceProps(drawn).image).toBeUndefined();
    view.dispose();
    expect(images.released).toHaveLength(1);
  });

  it("frees its image once, when the view goes away", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const input = chartInput();
    const image = surfaceProps(view.render(input)).image;
    view.render(input);
    view.dispose();
    expect(images.released).toEqual([image]);
    expect(view.inspected()).toBeUndefined();
    view.dispose();
    expect(images.released).toHaveLength(1);
    view.render(input);
    expect(surfaceProps(view.render(input)).image).toEqual({ id: 2 });
  });
});
