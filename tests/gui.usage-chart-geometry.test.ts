import { describe, expect, it } from "vitest";
import type { UsageInterval, UsageLink, UsagePoint } from "../src/contracts/usage.js";
import { toMonotoneLinePath } from "../src/ui/chart-geometry.js";
import {
  buildUsageStepGeometry,
  USAGE_MEASUREMENT_DOT_RADIUS,
} from "../src/ui/usage-chart-geometry.js";

/**
 * Usage step geometry: the requested axis is always full, stored runs keep their
 * flat width, one line crosses observed and unobserved spans alike, and a
 * boundary disconnects it at a marker instead of joining incomparable
 * endpoints. Marks and inspection are counted in time steps: one mark per step
 * that holds a reading, on the reading that closes it. A reading grid makes each
 * stored reading its own step, so nothing is merged or averaged away.
 */

const PLOT = { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
const AXIS = { startMs: 0, endMs: 1_000 };
const UTC = "UTC";
/** The grid a window of a day or less carries: its steps are the readings. */
const READING_GRID = { kind: "reading" as const, lengthMs: 0, spans: [] };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The window chart's own plot box, so a step's pixel width is the shipped one. */
const CHART_PLOT = { left: 34, top: 8, width: 850, height: 104, right: 884, bottom: 112 };
const FIVE_HOURS_START = Date.UTC(2026, 11, 1);
const FIVE_HOURS_AXIS = { startMs: FIVE_HOURS_START, endMs: FIVE_HOURS_START + 5 * HOUR_MS };

function point(startMs: number, endMs: number, remainingPercent: number): UsagePoint {
  return { startMs, endMs, remainingPercent, sampleCount: 1, source: "opencode-poll" };
}

function interval(
  fromPoint: number,
  toPoint: number,
  startMs: number,
  endMs: number,
  link: UsageLink["kind"],
  previousRemainingPercent: number,
  currentRemainingPercent: number,
): UsageInterval {
  return {
    fromPoint,
    toPoint,
    startMs,
    endMs,
    previousRemainingPercent,
    currentRemainingPercent,
    link,
    burnPercentPoints:
      link === "boundary" ? null : previousRemainingPercent - currentRemainingPercent,
    attributedBurnPercentPoints: 0,
    unattributedBurnPercentPoints: 0,
    activity: [],
  };
}

const POINTS = [point(100, 200, 80), point(300, 400, 70), point(600, 800, 40)];
const LINKS: UsageLink[] = [
  { kind: "unobserved" },
  { kind: "boundary", boundary: "reset", atMs: 500 },
];

describe("usage chart geometry", () => {
  it("flips the stored remaining percent only in the used display mode", () => {
    const remaining = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: POINTS,
      links: LINKS,
      intervals: [],
    });
    const used = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "used",
      timeZone: UTC,
      points: POINTS,
      links: LINKS,
      intervals: [],
    });

    expect(remaining.yForPercent(80)).toBe(20);
    expect(used.yForPercent(80)).toBe(80);
    expect(remaining.yForPercent(-10)).toBe(100);
    expect(remaining.yForPercent(140)).toBe(0);
  });

  it("joins observed and unobserved spans in one line and breaks it at a boundary", () => {
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: POINTS,
      links: LINKS,
      intervals: [],
    });

    // p0 [100,200] 80 and p1 [300,400] 70 are one epoch, so the unobserved link
    // joins them instead of cutting the run into a dashed span.
    expect(geometry.linePaths).toHaveLength(2);
    const joined = geometry.linePaths[0] as string;
    expect(joined.startsWith("M 10.00 20.00")).toBe(true);
    expect(joined.endsWith("40.00 30.00")).toBe(true);
    // Plateau corners eased together: one continuous line, no dash.
    expect(joined.match(/ C /g)).toHaveLength(3);
    // The gap is still reported for inspection, never shaded or banded.
    expect(geometry.gapBands).toEqual([{ startMs: 200, endMs: 300 }]);
    expect(geometry.markers).toEqual([
      {
        x: 50,
        atMs: 500,
        boundary: "reset",
        between: false,
        previousRemainingPercent: 70,
        nextRemainingPercent: 40,
        stepIndex: 0,
      },
    ]);
    // A boundary starts a new path instead of drawing across the jump.
    expect(geometry.linePaths[1]).toBe("M 60.00 60.00 C 66.67 60.00 73.33 60.00 80.00 60.00");
    // One step holds all three readings, so its closing reading carries the
    // mark, and the break keeps both of its own. The first reading carries none:
    // it is the line's own start, not a step's balance. Each mark sits on the
    // reading's last stored instant.
    expect(geometry.measurementDots).toEqual([
      { x: 40, y: 30 },
      { x: 80, y: 60 },
    ]);
  });

  it("places one mark per step, on the reading that closes it", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(at(20), at(20), 90), point(at(50), at(50), 84), point(at(130), at(130), 70)],
      links: [{ kind: "observed" }, { kind: "observed" }],
      intervals: [],
    });

    // Five hours over an 850-unit plot: a quarter hour per step, so the marks
    // are evenly spaced however irregularly the readings arrived.
    expect(geometry.timeStepMs).toBe(15 * MINUTE_MS);
    expect(geometry.timeSteps).toHaveLength(3);
    expect(geometry.timeSteps.map((step) => step.anchorMs)).toEqual([at(20), at(50), at(130)]);
    expect(geometry.timeSteps.map((step) => step.readings)).toEqual([[0], [1], [2]]);
    // One dot per step, and no dot on the seventeen empty steps between them.
    expect(geometry.measurementDots).toHaveLength(3);
    const xs = geometry.measurementDots.map((dot) => dot.x);
    expect(xs[0]).toBeCloseTo(34 + (20 / 60) * 170, 6);
    expect(xs[1]).toBeCloseTo(34 + (50 / 60) * 170, 6);
    expect(xs[2]).toBeCloseTo(34 + (130 / 60) * 170, 6);
  });

  it("gives every reading its own step, however close two of them land", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const readings = 8;
    // Eight polls a minute apart on a five-hour axis: they land 2.8 units apart,
    // closer than a dot is wide, so their marks have to thin — but no reading may
    // be merged, averaged or dropped.
    const points = Array.from({ length: readings }, (_, index) =>
      point(at(index), at(index), 90 - index),
    );
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points,
      links: points.slice(0, -1).map(() => ({ kind: "observed" as const })),
      intervals: [],
      grid: READING_GRID,
    });

    // One step per stored reading, in the readings' own order: the newest poll is
    // never merged into an earlier one, and none is invented between them.
    expect(geometry.stepKind).toBe("reading");
    expect(geometry.timeSteps).toHaveLength(readings);
    expect(geometry.timeSteps.map((step) => step.readings)).toEqual(
      points.map((_, index) => [index]),
    );
    expect(geometry.timeSteps.map((step) => step.startMs)).toEqual(
      points.map((entry) => entry.startMs),
    );
    expect(geometry.timeSteps.at(-1)?.anchorMs).toBe(at(readings - 1));
    // Each step reports the change since the reading before it.
    expect(geometry.timeSteps.map((step) => step.burnPercentPoints)).toEqual([
      0, 1, 1, 1, 1, 1, 1, 1,
    ]);

    // The dots thin where they would touch; the steps and the inspection stops do
    // not, so every reading stays reachable by pointer and by keyboard.
    expect(geometry.measurementDots.length).toBeLessThan(readings);
    for (let index = 0; index < readings; index += 1) {
      expect(geometry.stepAtX(geometry.xForMs(at(index)))).toBe(index);
    }
  });

  it("carries each step's change from the reading before it, partitioning the burn", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(at(20), at(20), 90), point(at(50), at(50), 84), point(at(130), at(130), 70)],
      links: [{ kind: "observed" }, { kind: "observed" }],
      intervals: [],
    });

    // The first step has no reading before it, so it reports no change; the
    // steps after it report what their closing reading measured.
    expect(geometry.timeSteps.map((step) => step.burnPercentPoints)).toEqual([0, 6, 14]);
    const observed = geometry.timeSteps.reduce(
      (sum, step) => sum + (step.burnPercentPoints ?? 0),
      0,
    );
    expect(observed).toBe(20);
    expect(geometry.timeSteps.every((step) => step.kind === "observed")).toBe(true);
  });

  it("names a monitoring gap and a reset on the step that meets them", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const gap = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(at(20), at(20), 90), point(at(50), at(50), 70)],
      links: [{ kind: "unobserved" }],
      intervals: [],
    });
    // A gap is crossed by the line, but the step it belongs to says so, and the
    // change across it is still reported as the difference of two readings.
    expect(gap.timeSteps.map((step) => step.kind)).toEqual(["unobserved", "unobserved"]);
    expect(gap.timeSteps[1]?.burnPercentPoints).toBe(20);

    const at500 = at(500);
    const reset = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(at(20), at(20), 20), point(at(50), at(50), 100)],
      links: [{ kind: "boundary", boundary: "reset", atMs: at500 }],
      intervals: [],
    });
    // The boundary sits after the first step's span, so only the step that opens
    // on the reset names it, and no change is claimed across it.
    expect(reset.timeSteps[0]?.kind).toBe("observed");
    expect(reset.timeSteps[1]?.kind).toBe("boundary");
    expect(reset.timeSteps[1]?.boundary).toBe("reset");
    expect(reset.timeSteps[1]?.boundaryAtMs).toBe(at500);
    expect(reset.timeSteps[1]?.burnPercentPoints).toBeNull();
  });

  it("marks a conflicting step uncertain instead of printing a change", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const conflicted: UsageInterval = {
      ...interval(0, 0, at(20), at(26), "boundary", 80, 80),
      burnPercentPoints: null,
      conflictAtMs: at(23),
    };
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(at(20), at(26), 80), point(at(50), at(50), 70)],
      links: [{ kind: "observed" }],
      intervals: [conflicted],
    });

    expect(geometry.timeSteps[0]?.kind).toBe("boundary");
    expect(geometry.timeSteps[0]?.boundary).toBe("uncertain");
    expect(geometry.timeSteps[0]?.burnPercentPoints).toBeNull();
    // The reading is never lost: its mark marks the step it closes.
    expect(geometry.measurementDots).toHaveLength(2);
  });

  it("keeps a mark on the reading's own instant, even when the value is held past it", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      // One value confirmed at 00:20 and held to 01:40, across six steps.
      points: [point(at(20), at(100), 80)],
      links: [],
      intervals: [interval(0, 0, at(20), at(100), "observed", 80, 80)],
    });

    // One reading is one step, however many steps its flat plateau covers, and
    // its mark sits where the value was last confirmed — never at an instant no
    // reading reached, and never as a second mark on the same plateau.
    expect(geometry.timeSteps).toHaveLength(1);
    expect(geometry.timeSteps[0]?.startMs).toBe(at(15));
    expect(geometry.timeSteps[0]?.anchorMs).toBe(at(100));
    expect(geometry.measurementDots).toEqual([
      { x: geometry.xForMs(at(100)), y: geometry.yForPercent(80) },
    ]);
  });

  it("sums the intervals that close inside the inspected step", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const intervals = [
      interval(0, 0, at(20), at(20), "observed", 90, 90),
      interval(0, 1, at(20), at(50), "observed", 90, 84),
      interval(1, 1, at(50), at(50), "observed", 84, 84),
      interval(1, 2, at(50), at(130), "observed", 84, 70),
      interval(2, 2, at(130), at(130), "observed", 70, 70),
    ];
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(at(20), at(20), 90), point(at(50), at(50), 84), point(at(130), at(130), 70)],
      links: [{ kind: "observed" }, { kind: "observed" }],
      intervals,
    });

    // Every interval closes on exactly one reading, so the step totals add up
    // to the window's intervals without double counting any of them.
    expect(geometry.timeSteps.map((step) => step.intervalIndexes)).toEqual([[0], [1, 2], [3, 4]]);
    const assigned = geometry.timeSteps.flatMap((step) => step.intervalIndexes);
    expect(assigned.length).toBe(intervals.length);
    expect(new Set(assigned).size).toBe(assigned.length);
  });

  it("keeps a densely polled 30-day axis to one mark per week", () => {
    // The owner's Vibe window: a 30-day axis and a day and a half of polling —
    // every reading its own value — compressed into the first forty units. A
    // mark per reading painted a band over the line; a mark per session would
    // still touch at this width, so the plot steps by week.
    const start = Date.UTC(2026, 11, 1);
    const readings = 48;
    const at = (index: number): number => start + (0.2 + (index / (readings - 1)) * 1.3) * DAY_MS;
    const points = Array.from({ length: readings }, (_, index) =>
      point(at(index), at(index), 100 - (index / (readings - 1)) * 17),
    );
    const geometry = buildUsageStepGeometry({
      axis: { startMs: start, endMs: start + 31 * DAY_MS },
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points,
      links: points.slice(0, -1).map(() => ({ kind: "observed" as const })),
      intervals: [],
    });

    // A month of axis gives one session less room than a painted mark, so the
    // ladder steps up to the calendar week: the day and a half of polling is one
    // week, not forty-eight readings and not a bead chain of sessions.
    expect(geometry.timeStepMs).toBe(7 * DAY_MS);
    expect(geometry.stepKind).toBe("week");
    // One path, drawn from the first reading and never cut.
    expect(geometry.linePaths).toHaveLength(1);
    expect(geometry.linePaths[0]?.startsWith("M 39.48 ")).toBe(true);

    const dots = geometry.measurementDots;
    // Every reading falls inside the first calendar week, so the plot marks that
    // one week once: the 48 readings below it are carried by the line.
    expect(dots).toHaveLength(1);
    expect(geometry.timeSteps).toHaveLength(1);
    expect(dots[0]).toEqual(geometry.latest);
    // A step is wider than twice the painted mark, so no two marks can crowd.
    const paintedDiameter = USAGE_MEASUREMENT_DOT_RADIUS * 2 + 1;
    expect((CHART_PLOT.width * 7 * DAY_MS) / (31 * DAY_MS)).toBeGreaterThan(paintedDiameter * 2);
  });

  it("reads a two-year history in months, one mark per month that recorded a value", () => {
    const start = Date.UTC(2026, 11, 1);
    const at = (days: number): number => start + days * DAY_MS;
    // One reading a month for two years: the axis is far too long for sessions or
    // weeks to paint a mark each, so the ladder stops at the calendar month.
    const points = Array.from({ length: 24 }, (_, index) =>
      point(at(index * 30 + 3), at(index * 30 + 3), 100 - index),
    );
    const geometry = buildUsageStepGeometry({
      axis: { startMs: start, endMs: at(730) },
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points,
      links: points.slice(0, -1).map(() => ({ kind: "observed" as const })),
      intervals: [],
    });

    expect(geometry.stepKind).toBe("month");
    expect(geometry.timeStepMs).toBe(30 * DAY_MS);
    // One mark per month that a reading falls in — a 30-day stride sometimes puts
    // two readings in one calendar month — and none of them crowd: a month is 35
    // units wide here.
    expect(geometry.timeSteps.length).toBeLessThanOrEqual(24);
    expect(geometry.measurementDots).toHaveLength(geometry.timeSteps.length);
    const dots = geometry.measurementDots;
    for (let index = 1; index < dots.length; index += 1) {
      const previous = dots[index - 1] as { x: number; y: number };
      const dot = dots[index] as { x: number; y: number };
      expect(dot.x - previous.x).toBeGreaterThanOrEqual(USAGE_MEASUREMENT_DOT_RADIUS * 2 + 1);
    }
  });

  it("marks only the five-hour sessions that happened, never the idle stretch", () => {
    const start = Date.UTC(2026, 11, 1);
    const at = (ms: number): number => start + ms;
    const sessions = {
      kind: "session" as const,
      lengthMs: 5 * HOUR_MS,
      spans: [
        { startMs: at(0), endMs: at(5 * HOUR_MS) },
        { startMs: at(3 * DAY_MS), endMs: at(3 * DAY_MS + 5 * HOUR_MS) },
      ],
    };
    const points = [
      point(at(10 * MINUTE_MS), at(20 * MINUTE_MS), 90),
      point(at(4 * HOUR_MS), at(4.5 * HOUR_MS), 80),
      // Polled in the idle stretch between two sessions: no session covers it.
      point(at(DAY_MS + 10 * MINUTE_MS), at(DAY_MS + 20 * MINUTE_MS), 75),
      point(at(3 * DAY_MS + 10 * MINUTE_MS), at(3 * DAY_MS + 20 * MINUTE_MS), 70),
    ];
    const geometry = buildUsageStepGeometry({
      axis: { startMs: at(0), endMs: at(7 * DAY_MS) },
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points,
      links: [{ kind: "observed" }, { kind: "observed" }, { kind: "observed" }],
      intervals: [
        interval(0, 1, at(20 * MINUTE_MS), at(4 * HOUR_MS), "observed", 90, 80),
        interval(1, 2, at(4.5 * HOUR_MS), at(DAY_MS + 10 * MINUTE_MS), "observed", 80, 75),
        interval(
          2,
          3,
          at(DAY_MS + 20 * MINUTE_MS),
          at(3 * DAY_MS + 10 * MINUTE_MS),
          "observed",
          75,
          70,
        ),
      ],
      grid: sessions,
    });

    // The idle day produces no step at all, so nothing can be inspected there.
    expect(geometry.timeSteps.map((step) => [step.startMs, step.endMs])).toEqual([
      [at(0), at(5 * HOUR_MS)],
      [at(3 * DAY_MS), at(3 * DAY_MS + 5 * HOUR_MS)],
    ]);
    expect(geometry.stepKind).toBe("session");
    // Both readings of the first session collapse into its one mark, drawn on
    // the reading that closed it; the idle reading carries no mark of its own.
    expect(geometry.timeSteps[0]?.readings).toEqual([0, 1]);
    expect(geometry.measurementDots).toHaveLength(2);
    expect(geometry.measurementDots[0]).toEqual({
      x: geometry.xForMs(at(4.5 * HOUR_MS)),
      y: geometry.yForPercent(80),
    });
    // A session's change of allowance is measured from the reading before it,
    // so the stretch between two sessions is owned by the later one instead of
    // being dropped from the window's burn.
    expect(geometry.timeSteps[1]?.burnPercentPoints).toBe(5);
    // The interval that closed inside the idle stretch belongs to no step, which
    // is the only honest place for activity nothing observed the end of.
    expect(geometry.timeSteps.map((step) => step.intervalIndexes)).toEqual([[0], [2]]);
  });

  it("keeps a reset between two sessions exact and names it on the later step", () => {
    const start = Date.UTC(2026, 11, 1);
    const at = (ms: number): number => start + ms;
    const resetAtMs = at(22 * HOUR_MS);
    const geometry = buildUsageStepGeometry({
      axis: { startMs: at(0), endMs: at(7 * DAY_MS) },
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [
        point(at(10 * MINUTE_MS), at(20 * MINUTE_MS), 90),
        point(at(4 * HOUR_MS), at(4.5 * HOUR_MS), 80),
        point(at(DAY_MS + 10 * MINUTE_MS), at(DAY_MS + 20 * MINUTE_MS), 100),
      ],
      links: [{ kind: "observed" }, { kind: "boundary", boundary: "reset", atMs: resetAtMs }],
      intervals: [],
      grid: {
        kind: "session",
        lengthMs: 5 * HOUR_MS,
        spans: [
          { startMs: at(0), endMs: at(5 * HOUR_MS) },
          { startMs: at(DAY_MS), endMs: at(DAY_MS + 5 * HOUR_MS) },
        ],
      },
    });

    // The marker keeps the provider's own instant, unsnapped to any step.
    expect(geometry.markers).toEqual([
      {
        x: geometry.xForMs(resetAtMs),
        atMs: resetAtMs,
        boundary: "reset",
        between: false,
        previousRemainingPercent: 80,
        nextRemainingPercent: 100,
        stepIndex: 1,
      },
    ]);
    // The break is named by the session it followed and by the one it opened,
    // because the idle stretch between the two belongs to no step: the first
    // still reports the change it measured before the reset, the second has no
    // comparable reading to measure from.
    expect(geometry.timeSteps[0]).toMatchObject({ kind: "boundary", boundary: "reset" });
    expect(geometry.timeSteps[0]?.burnPercentPoints).toBe(10);
    expect(geometry.timeSteps[1]).toMatchObject({ kind: "boundary", boundary: "reset" });
    expect(geometry.timeSteps[1]?.burnPercentPoints).toBeNull();
  });

  it("snaps inspection to the step's own mark, including the newest one", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(at(20), at(20), 90), point(at(50), at(50), 84), point(at(130), at(130), 70)],
      links: [{ kind: "observed" }, { kind: "observed" }],
      intervals: [],
    });

    expect(geometry.stepAtX(geometry.xForMs(at(50)))).toBe(1);
    // A pointer past the newest mark still inspects the newest step.
    expect(geometry.stepAtX(geometry.xForMs(at(300)))).toBe(2);
    expect(geometry.stepAtX(geometry.xForMs(at(26)))).toBe(0);
    // The newest reading is reachable exactly on its dot.
    expect(geometry.latest).toEqual({
      x: geometry.xForMs(at(130)),
      y: geometry.yForPercent(70),
    });
    expect(geometry.measurementDots.at(-1)?.x).toBe(geometry.latest?.x);
  });

  it("draws a dashed projection from the latest reading without inventing points", () => {
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: POINTS,
      links: LINKS,
      intervals: [],
      historyEndMs: 800,
      projection: {
        fromMs: 800,
        fromRemainingPercent: 40,
        toMs: 1_000,
        toRemainingPercent: 0,
      },
    });

    expect(geometry.projectionPath).toBe("M 80.00 60.00 L 100.00 100.00");
    expect(geometry.projectionEnd).toEqual({ x: 100, y: 100 });
    // The future span is a projection, never marked as missing history.
    expect(geometry.unavailable).toEqual([{ startMs: 0, endMs: 100 }]);
  });

  it("slopes the 5h line from the reading to the level the forecast reaches at the reset", () => {
    const readingMs = FIVE_HOURS_START + 3.25 * HOUR_MS;
    const geometry = buildUsageStepGeometry({
      axis: FIVE_HOURS_AXIS,
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(readingMs - MINUTE_MS, readingMs, 53)],
      links: [],
      intervals: [],
      historyEndMs: readingMs,
      projection: {
        fromMs: readingMs,
        fromRemainingPercent: 53,
        toMs: FIVE_HOURS_AXIS.endMs,
        toRemainingPercent: 27.69,
      },
    });

    const startX = geometry.xForMs(readingMs).toFixed(2);
    const startY = geometry.yForPercent(53).toFixed(2);
    expect(geometry.projectionPath).toBe(
      `M ${startX} ${startY} L ${geometry.xForMs(FIVE_HOURS_AXIS.endMs).toFixed(2)} ${geometry.yForPercent(27.69).toFixed(2)}`,
    );
    expect(geometry.projectionEnd).toEqual({
      x: geometry.xForMs(FIVE_HOURS_AXIS.endMs),
      y: geometry.yForPercent(27.69),
    });
    // The burn keeps spending up to the reset, so the dashed line falls instead
    // of sitting at the reading it starts from.
    expect(geometry.projectionEnd?.y).toBeGreaterThan(geometry.yForPercent(53));
  });

  it("marks and inspects a zero-duration conflicted run from series evidence", () => {
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [point(500, 500, 80)],
      links: [],
      intervals: [{ ...interval(0, 0, 500, 500, "observed", 80, 80), burnPercentPoints: 0 }],
      conflicts: [{ atMs: 500 }],
    });

    // Series-level conflicts mark the point even though the zero-duration
    // interval carries no `conflictAtMs` of its own.
    expect(geometry.markers).toEqual([
      { x: 50, atMs: 500, boundary: "uncertain", between: false, stepIndex: 0 },
    ]);
    expect(geometry.timeSteps).toHaveLength(1);
    expect(geometry.timeSteps[0]?.kind).toBe("boundary");
    expect(geometry.timeSteps[0]?.boundary).toBe("uncertain");
    expect(geometry.measurementDots).toEqual([{ x: 50, y: 20 }]);
  });

  it("never overshoots a stored value while smoothing", () => {
    const points = [point(0, 200, 82), point(400, 600, 44), point(700, 900, 61)];
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      timeZone: UTC,
      points,
      links: [{ kind: "observed" }, { kind: "observed" }],
      intervals: [],
    });
    const path = geometry.linePaths[0] as string;
    const stored = points.map((entry) => geometry.yForPercent(entry.remainingPercent));
    const lowest = Math.min(...stored);
    const highest = Math.max(...stored);

    // Sample each cubic: a monotone curve stays inside the two values it joins.
    const commands = path.match(/[MC][^MC]*/g) ?? [];
    let previous: { x: number; y: number } | undefined;
    for (const command of commands) {
      const values = command.slice(1).trim().split(/\s+/).map(Number);
      if (command.startsWith("M")) {
        previous = { x: values[0] as number, y: values[1] as number };
        continue;
      }
      const [x1, y1, x2, y2, x, y] = values as number[];
      const from = previous as { x: number; y: number };
      for (let step = 0; step <= 20; step += 1) {
        const t = step / 20;
        const inverse = 1 - t;
        const cubicX =
          inverse ** 3 * from.x +
          3 * inverse ** 2 * t * (x1 as number) +
          3 * inverse * t ** 2 * (x2 as number) +
          t ** 3 * (x as number);
        const cubicY =
          inverse ** 3 * from.y +
          3 * inverse ** 2 * t * (y1 as number) +
          3 * inverse * t ** 2 * (y2 as number) +
          t ** 3 * (y as number);
        expect(cubicY).toBeGreaterThanOrEqual(lowest - 0.01);
        expect(cubicY).toBeLessThanOrEqual(highest + 0.01);
        expect(cubicX).toBeGreaterThanOrEqual(from.x - 0.01);
        expect(cubicX).toBeLessThanOrEqual((x as number) + 0.01);
      }
      previous = { x: x as number, y: y as number };
    }
  });
});

describe("usage chart boundary events", () => {
  const start = Date.UTC(2026, 11, 1);
  const at = (ms: number): number => start + ms;
  const geometry = () =>
    buildUsageStepGeometry({
      axis: { startMs: at(0), endMs: at(7 * DAY_MS) },
      plot: CHART_PLOT,
      mode: "remaining",
      timeZone: UTC,
      points: [
        point(at(10 * MINUTE_MS), at(20 * MINUTE_MS), 90),
        point(at(30 * MINUTE_MS), at(40 * MINUTE_MS), 95),
        point(at(50 * MINUTE_MS), at(60 * MINUTE_MS), 70),
      ],
      links: [
        { kind: "boundary", boundary: "replenished" },
        { kind: "boundary", boundary: "identity-change", change: "plan" },
      ],
      intervals: [],
      grid: {
        kind: "session",
        lengthMs: 5 * HOUR_MS,
        spans: [{ startMs: at(0), endMs: at(5 * HOUR_MS) }],
      },
    });

  it("keeps each event's own evidence and groups events that share a step", () => {
    const chart = geometry();
    // Both events fall in the one session step, so one hover names both.
    expect(chart.markers.map((marker) => marker.stepIndex)).toEqual([0, 0]);
    expect(chart.markers[0]).toMatchObject({
      boundary: "replenished",
      between: true,
      fromMs: at(20 * MINUTE_MS),
      toMs: at(30 * MINUTE_MS),
      previousRemainingPercent: 90,
      nextRemainingPercent: 95,
    });
    expect(chart.markers[1]).toMatchObject({
      boundary: "identity-change",
      change: "plan",
    });
  });

  it("snaps a pointer onto a boundary line from either side", () => {
    const chart = geometry();
    const markerX = (chart.markers[0] as { x: number }).x;
    expect(chart.markerStepAtX(markerX, 1)).toBe(0);
    expect(chart.markerStepAtX(markerX - 1, 8)).toBe(0);
    expect(chart.markerStepAtX(markerX + 1, 8)).toBe(0);
    // The reading mark is nearer past that: the dot wins, and outside the hit
    // area the ordinary step mapping takes over.
    const anchorX = chart.xForMs(at(60 * MINUTE_MS));
    expect(chart.markerStepAtX(anchorX, 8)).toBeUndefined();
    expect(chart.markerStepAtX(markerX + 40, 8)).toBeUndefined();
  });
});

describe("usage chart inspection lookup", () => {
  /** The former linear scan, kept as the reference the bisection must match. */
  function linear(
    geometry: ReturnType<typeof buildUsageStepGeometry>,
    x: number,
  ): number | undefined {
    if (geometry.timeSteps.length === 0) return undefined;
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    geometry.timeSteps.forEach((step, index) => {
      const distance = Math.abs(x - geometry.xForMs(step.anchorMs));
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    });
    return best;
  }

  it("matches the linear scan on varied axes, including ties and duplicate anchors", () => {
    const at = (minutes: number): number => FIVE_HOURS_START + minutes * MINUTE_MS;
    const geometries = [
      // Dense reading grid with 40 marks.
      buildUsageStepGeometry({
        axis: FIVE_HOURS_AXIS,
        plot: CHART_PLOT,
        mode: "remaining",
        timeZone: UTC,
        points: Array.from({ length: 40 }, (_, index) =>
          point(at(index * 2), at(index * 2), 90 - index),
        ),
        links: Array.from({ length: 39 }, () => ({ kind: "observed" as const })),
        intervals: [],
      }),
      // Two steps share one anchor instant: the tie must keep the first.
      buildUsageStepGeometry({
        axis: FIVE_HOURS_AXIS,
        plot: CHART_PLOT,
        mode: "remaining",
        timeZone: UTC,
        points: [
          point(at(0), at(100), 80),
          point(at(50), at(100), 70),
          point(at(200), at(200), 60),
        ],
        links: [{ kind: "observed" }, { kind: "observed" }],
        intervals: [],
      }),
      // A single reading.
      buildUsageStepGeometry({
        axis: FIVE_HOURS_AXIS,
        plot: CHART_PLOT,
        mode: "remaining",
        timeZone: UTC,
        points: [point(at(30), at(30), 50)],
        links: [],
        intervals: [],
      }),
    ];
    for (const geometry of geometries) {
      const anchors = geometry.timeSteps.map((step) => geometry.xForMs(step.anchorMs));
      const probes = [
        ...anchors,
        ...anchors.map((x) => x + 0.25),
        ...anchors.map((x) => x - 0.25),
        ...anchors.slice(0, -1).map((x, index) => (x + (anchors[index + 1] as number)) / 2),
        ...anchors.slice(0, -1).map((x, index) => (x + (anchors[index + 1] as number)) / 2 + 0.1),
        0,
        7,
        13.37,
        CHART_PLOT.right,
      ];
      for (const x of probes) expect(geometry.stepAtX(x)).toBe(linear(geometry, x));
    }
  });
});

/**
 * The monotone path, byte for byte against v1.4.0.
 *
 * `8da16e12` lifted the path writer out of `src/ui/chart-geometry.ts` into
 * `src/ui/monotone-line-path.ts` and lost two statements on the way: the slope
 * table and the interior tangent pass. The copy still clamped its (all-zero)
 * tangents, so it drew *a* curve — a polyline through control points that sit on
 * the line itself — and every assertion in this file passed, because a path is
 * only ever compared with another path from the same function.
 *
 * So the expected value is not this repository's: it is the string v1.4.0 wrote.
 * The reference below is that code, copied from
 * `git show 74e8fcfd:src/ui/chart-geometry.ts` (`:505-586` and `:762-772`), and
 * the short series pin their `d` literally, so a wrong copy cannot agree with a
 * wrong writer. A 1,500-reading curve is 60 kB of path, so its reference string
 * is pinned by a fingerprint instead of spelled out.
 */
function coordinate140(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(2);
}

function monotoneTangents140(xs: number[], ys: number[]): number[] {
  const count = xs.length;
  const dx: number[] = [];
  const slope: number[] = [];
  const tangent = new Array<number>(count).fill(0);
  for (let index = 0; index < count - 1; index += 1) {
    const width = (xs[index + 1] as number) - (xs[index] as number);
    dx.push(width);
    slope.push(width > 0 ? ((ys[index + 1] as number) - (ys[index] as number)) / width : 0);
  }
  if (count === 2) {
    tangent[0] = slope[0] as number;
    tangent[1] = slope[0] as number;
    return tangent;
  }
  tangent[0] = slope[0] as number;
  tangent[count - 1] = slope[count - 2] as number;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slope[index - 1] as number;
    const current = slope[index] as number;
    if (previous === 0 || current === 0 || previous * current < 0) {
      tangent[index] = 0;
      continue;
    }
    const w1 = 2 * (dx[index] as number) + (dx[index - 1] as number);
    const w2 = (dx[index] as number) + 2 * (dx[index - 1] as number);
    tangent[index] = (w1 + w2) / (w1 / previous + w2 / current);
  }
  // Clamp tangents to the Fritsch–Carlson circle of monotonicity.
  for (let index = 0; index < count - 1; index += 1) {
    const current = slope[index] as number;
    if (current === 0) {
      tangent[index] = 0;
      tangent[index + 1] = 0;
      continue;
    }
    const alpha = (tangent[index] as number) / current;
    const beta = (tangent[index + 1] as number) / current;
    const magnitude = alpha * alpha + beta * beta;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangent[index] = scale * alpha * current;
      tangent[index + 1] = scale * beta * current;
    }
  }
  return tangent;
}

function toLinePath140(points: { x: number; y: number }[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const only = points[0] as { x: number; y: number };
    return `M ${only.x.toFixed(2)} ${only.y.toFixed(2)}`;
  }
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
    .join(" ");
}

function toMonotoneLinePath140(points: readonly { x: number; y: number }[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) return toLinePath140([...points]);
  for (let index = 1; index < points.length; index += 1) {
    if (!((points[index] as { x: number }).x > (points[index - 1] as { x: number }).x)) {
      return toLinePath140([...points]);
    }
  }
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const tangents = monotoneTangents140(xs, ys);
  let path = `M ${coordinate140(xs[0] as number)} ${coordinate140(ys[0] as number)}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const x0 = xs[index] as number;
    const x1 = xs[index + 1] as number;
    const y0 = ys[index] as number;
    const y1 = ys[index + 1] as number;
    const third = (x1 - x0) / 3;
    path += ` C ${coordinate140(x0 + third)} ${coordinate140(y0 + (tangents[index] as number) * third)} ${coordinate140(x1 - third)} ${coordinate140(y1 - (tangents[index + 1] as number) * third)} ${coordinate140(x1)} ${coordinate140(y1)}`;
  }
  return path;
}

/** A short, stable digest of a path, so 60 kB of reference can be one literal. */
function pathFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * A day and a bit of half-minute readings, drawn deterministically: a burn, a
 * flat stretch, a replenishment and a reset every 211 readings, so the series
 * holds every case the tangent pass branches on.
 */
function denseReadingSeries(count: number): { x: number; y: number }[] {
  let remaining = 96;
  let seed = 20260329;
  return Array.from({ length: count }, (_, index) => {
    if (index > 0 && index % 211 === 0) {
      remaining = 100;
    } else {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const draw = seed / 2147483648;
      if (draw < 0.62) remaining = Math.max(0, remaining - draw * 1.4);
      else if (draw > 0.94) remaining = Math.min(100, remaining + 1.25);
      else remaining = Math.round(remaining);
    }
    return { x: index * 0.6, y: Math.round(remaining * 100) / 100 };
  });
}

describe("the monotone path", () => {
  const seriesCases: { name: string; points: { x: number; y: number }[]; d: string }[] = [
    {
      name: "two points",
      points: [
        { x: 0, y: 10 },
        { x: 100, y: 30 },
      ],
      d: "M 0.00 10.00 C 33.33 16.67 66.67 23.33 100.00 30.00",
    },
    {
      name: "a flat run",
      points: [
        { x: 0, y: 50 },
        { x: 40, y: 50 },
        { x: 80, y: 50 },
        { x: 120, y: 50 },
      ],
      d: "M 0.00 50.00 C 13.33 50.00 26.67 50.00 40.00 50.00 C 53.33 50.00 66.67 50.00 80.00 50.00 C 93.33 50.00 106.67 50.00 120.00 50.00",
    },
    {
      name: "a rising run",
      points: [
        { x: 0, y: 90 },
        { x: 30, y: 70 },
        { x: 60, y: 45 },
        { x: 90, y: 20 },
        { x: 120, y: 5 },
      ],
      d: "M 0.00 90.00 C 10.00 83.33 20.00 77.41 30.00 70.00 C 40.00 62.59 50.00 53.33 60.00 45.00 C 70.00 36.67 80.00 26.25 90.00 20.00 C 100.00 13.75 110.00 10.00 120.00 5.00",
    },
    {
      name: "a peak",
      points: [
        { x: 0, y: 20 },
        { x: 40, y: 60 },
        { x: 80, y: 95 },
        { x: 120, y: 55 },
        { x: 160, y: 30 },
      ],
      d: "M 0.00 20.00 C 13.33 33.33 26.67 47.56 40.00 60.00 C 53.33 72.44 66.67 95.00 80.00 95.00 C 93.33 95.00 106.67 65.26 120.00 55.00 C 133.33 44.74 146.67 38.33 160.00 30.00",
    },
  ];

  for (const testCase of seriesCases) {
    it(`writes the exact 1.4.0 curve through ${testCase.name}`, () => {
      // The pinned string came from running 1.4.0's own function once.
      expect(toMonotoneLinePath(testCase.points)).toBe(testCase.d);
      // And the reference still produces it, so the pin is not a typo.
      expect(toMonotoneLinePath140(testCase.points)).toBe(testCase.d);
    });
  }

  it("flattens at a peak instead of running through it", () => {
    const peak = seriesCases[3]?.points as { x: number; y: number }[];
    // A zero tangent at the top is what keeps the curve under 95. Without the
    // tangent pass every tangent is zero, so each control point sits on its own
    // endpoint and the "curve" is the polyline through the readings.
    expect(toMonotoneLinePath(peak)).toContain("C 53.33 72.44 66.67 95.00 80.00 95.00");
  });

  it("writes the exact 1.4.0 curve through 1,500 readings", () => {
    const dense = denseReadingSeries(1_500);
    const path = toMonotoneLinePath(dense);
    // One knot per reading, and a curve that bends: 1,500 segments, no more.
    expect(path.split(" C ")).toHaveLength(1_500);
    expect(path).toBe(toMonotoneLinePath140(dense));
    // The pinned digest of 1.4.0's own output for this exact series.
    expect(pathFingerprint(path)).toBe("96d12e5b");
  });
});
