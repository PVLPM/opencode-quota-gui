import { describe, expect, it } from "vitest";
import type { UsageInterval, UsageLink, UsagePoint } from "../src/contracts/usage.js";
import {
  buildUsageStepGeometry,
  USAGE_MEASUREMENT_DOT_RADIUS,
} from "../src/ui/usage-chart-geometry.js";

/**
 * Usage step geometry: the requested axis is always full, stored runs keep
 * their flat width, one line crosses observed and unobserved spans alike, a
 * boundary disconnects it at a marker instead of joining incomparable
 * endpoints, and every stored reading carries a dot.
 */

const PLOT = { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
const AXIS = { startMs: 0, endMs: 1_000 };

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
      points: POINTS,
      links: LINKS,
      intervals: [],
    });
    const used = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "used",
      points: POINTS,
      links: LINKS,
      intervals: [],
    });

    // 80% remaining sits high; the same reading as 20% used sits low.
    expect(remaining.yForPercent(80)).toBeCloseTo(20);
    expect(used.yForPercent(80)).toBeCloseTo(80);
    expect(remaining.yForPercent(40)).toBeCloseTo(60);
    // 40% remaining is 60% used, which sits low on the used-mode axis.
    expect(used.yForPercent(40)).toBeCloseTo(40);
    expect(remaining.yForPercent(100)).toBeCloseTo(0);
    expect(used.yForPercent(100)).toBeCloseTo(100);
  });

  it("keeps the full requested axis and marks history missing at both ends", () => {
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: POINTS,
      links: LINKS,
      intervals: [],
    });

    expect(geometry.unavailable).toEqual([
      { startMs: 0, endMs: 100 },
      { startMs: 800, endMs: 1_000 },
    ]);
    // The first solid path starts at the first sample, never at the axis edge.
    expect(geometry.linePaths[0]).toMatch(/^M 10\.00 /);
  });

  it("crosses a monitoring gap with the same line and breaks only at a boundary", () => {
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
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
    // Four plateau corners eased together: one continuous line, no dash.
    expect(joined.match(/ C /g)).toHaveLength(3);
    // The gap is still reported for inspection, never shaded or banded.
    expect(geometry.gapBands).toEqual([{ startMs: 200, endMs: 300 }]);
    expect(geometry.markers).toEqual([{ x: 50, atMs: 500, boundary: "reset", between: false }]);
    // A boundary starts a new path instead of drawing across the jump.
    expect(geometry.linePaths[1]).toBe("M 60.00 60.00 C 66.67 60.00 73.33 60.00 80.00 60.00");
    // Measurements either side of the gap stay marked.
    expect(geometry.measurementDots).toEqual([
      { x: 10, y: 20 },
      { x: 30, y: 30 },
      { x: 60, y: 60 },
    ]);
  });

  it("puts one dot on each reading, at its first measured instant", () => {
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: [point(100, 400, 80), point(600, 600, 60)],
      links: [{ kind: "observed" }],
      intervals: [],
    });

    // [100,400] is one value confirmed at 100 and held to 400: its dot sits
    // where the reading was taken, not a second time at the end of the plateau.
    expect(geometry.measurementDots).toEqual([
      { x: 10, y: 20 },
      { x: 60, y: 40 },
    ]);
  });

  it("thins unchanged readings inside the dot spacing and keeps both edges", () => {
    const flat = [0, 10, 20, 50, 100, 110, 200].map((ms) => point(ms, ms, 80));
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: flat,
      links: flat.slice(0, -1).map(() => ({ kind: "observed" as const })),
      intervals: [],
    });

    // x 0, 1, 2, 5, 10, 11, 20 all at y 20: a dot inside the mark spacing of
    // the last kept one is the same reading seen again, so only the edge and the
    // ones past the spacing survive — never the last reading, which is an edge
    // too.
    expect(geometry.measurementDots).toEqual([
      { x: 0, y: 20 },
      { x: 10, y: 20 },
      { x: 20, y: 20 },
    ]);
  });

  it("keeps a densely polled run as one continuous line with separated dots", () => {
    // The shape the owner's Vibe window has: a 30-day axis, and a day and a half
    // of readings — every one its own value — compressed into the first forty
    // chart units. Each reading used to keep a dot of its own, so the dots
    // touched and their rings painted a band over the line instead of showing
    // it: the header said "16% usage" while the plot looked like a thick dark
    // stroke from the axis edge.
    const chart = { left: 34, top: 8, width: 850, height: 104, right: 884, bottom: 112 };
    const day = 86_400_000;
    const start = Date.UTC(2026, 11, 1);
    const readings = 48;
    const at = (index: number): number => start + (0.2 + (index / (readings - 1)) * 1.3) * day;
    const points = Array.from({ length: readings }, (_, index) =>
      point(at(index), at(index), 100 - (index / (readings - 1)) * 17),
    );
    const geometry = buildUsageStepGeometry({
      axis: { startMs: start, endMs: start + 31 * day },
      plot: chart,
      mode: "remaining",
      points,
      links: points.slice(0, -1).map(() => ({ kind: "observed" as const })),
      intervals: [],
    });

    // One path, drawn from the first reading and never cut.
    expect(geometry.linePaths).toHaveLength(1);
    expect(geometry.linePaths[0]?.startsWith("M 39.48 ")).toBe(true);

    // A mark only where there is room for one: no two dots touch, so the line
    // stays visible between them instead of becoming a bead chain.
    const dots = geometry.measurementDots;
    const paintedDiameter = USAGE_MEASUREMENT_DOT_RADIUS * 2 + 1;
    expect(dots.length).toBeGreaterThan(1);
    expect(dots.length).toBeLessThan(readings / 3);
    for (let index = 1; index < dots.length; index += 1) {
      const previous = dots[index - 1] as { x: number; y: number };
      const dot = dots[index] as { x: number; y: number };
      expect(Math.hypot(dot.x - previous.x, dot.y - previous.y)).toBeGreaterThanOrEqual(
        paintedDiameter,
      );
    }
    // The newest reading keeps its mark: it carries the balance the header
    // prints, so thinning may never drop it.
    expect(dots.at(-1)).toEqual(geometry.latest);
  });

  it("keeps a value change and both sides of a boundary even when they are close", () => {
    const dense = [0, 10, 20, 30, 40, 50].map((ms) => point(ms, ms, 80));
    const observed = dense.slice(0, -1).map(() => ({ kind: "observed" as const }));
    // A boundary between x 2 and x 3, inside the dot spacing.
    const boundary: UsageLink[] = [...observed];
    boundary[2] = { kind: "boundary", boundary: "reset", atMs: 25 };

    const withBoundary = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: dense,
      links: boundary,
      intervals: [],
    });
    expect(withBoundary.measurementDots).toEqual([
      { x: 0, y: 20 },
      { x: 2, y: 20 },
      { x: 3, y: 20 },
      { x: 5, y: 20 },
    ]);

    // A changed reading is a new measurement, never a repeat of its neighbour.
    const changed = [80, 80, 80, 80, 70, 70];
    const withChange = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: changed.map((percent, index) => point(index * 10, index * 10, percent)),
      links: observed,
      intervals: [],
    });
    expect(withChange.measurementDots).toEqual([
      { x: 0, y: 20 },
      { x: 4, y: 30 },
      { x: 5, y: 30 },
    ]);
  });

  it("places an unknown reset marker between the observations", () => {
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: POINTS,
      links: [{ kind: "boundary", boundary: "replenished" }, { kind: "observed" }],
      intervals: [],
    });

    expect(geometry.markers).toEqual([{ x: 25, boundary: "replenished", between: true }]);
  });

  it("smooths one continuous run through every stored corner without dropping one", () => {
    const points = [point(10, 20, 90), point(30, 40, 80), point(50, 60, 70), point(70, 80, 60)];
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points,
      links: [{ kind: "observed" }, { kind: "observed" }, { kind: "observed" }],
      intervals: [],
    });

    expect(geometry.linePaths).toHaveLength(1);
    const path = geometry.linePaths[0] as string;
    // Two plateau corners per stored run, joined by one cubic each: no drop.
    expect(path.match(/M /g)).toHaveLength(1);
    expect(path.match(/ C /g)).toHaveLength(points.length * 2 - 1);
    expect(path.startsWith("M 1.00 10.00")).toBe(true);
    expect(path.endsWith("8.00 40.00")).toBe(true);
    // Each stored plateau keeps its exact width: (1,2) (3,4) (5,6) (7,8) in x.
    for (const x of [1, 2, 3, 4, 5, 6, 7, 8]) {
      expect(path).toContain(` ${x}.00 `);
    }
  });

  it("never overshoots a stored value while smoothing", () => {
    const points = [point(0, 200, 82), point(400, 600, 44), point(700, 900, 61)];
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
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

  it("breaks a conflicted flat run without drawing its uncertain span", () => {
    const points = [point(100, 300, 80)];
    const conflicted: UsageInterval = {
      ...interval(0, 0, 100, 300, "boundary", 80, 80),
      burnPercentPoints: null,
      conflictAtMs: 200,
    };
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points,
      links: [],
      intervals: [conflicted],
    });

    expect(geometry.linePaths).toEqual([]);
    expect(geometry.markers).toEqual([{ x: 20, atMs: 200, boundary: "uncertain", between: false }]);
    // The reading is never lost: its dot marks it at the instant it was taken.
    expect(geometry.measurementDots).toEqual([{ x: 10, y: 20 }]);
  });

  it("marks and inspects a zero-duration conflicted run from series evidence", () => {
    const zero: UsageInterval = {
      ...interval(0, 0, 500, 500, "observed", 80, 80),
      burnPercentPoints: 0,
    };
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: [point(500, 500, 80)],
      links: [],
      intervals: [zero],
      conflicts: [{ atMs: 500 }],
    });

    // Series-level conflicts mark the point even though the zero-duration
    // interval carries no `conflictAtMs` of its own.
    expect(geometry.markers).toEqual([{ x: 50, atMs: 500, boundary: "uncertain", between: false }]);
    expect(geometry.units).toEqual([
      { intervalIndex: 0, startMs: 500, endMs: 500, anchorMs: 500, kind: "observed" },
    ]);
    expect(geometry.unitAtX(50)).toBe(0);
  });

  it("snaps inspection to the measured endpoint, including the latest dot", () => {
    const intervals = [
      interval(0, 0, 100, 400, "observed", 80, 70),
      interval(1, 1, 400, 800, "observed", 70, 40),
    ];
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: POINTS,
      links: LINKS,
      intervals,
    });

    expect(geometry.units.map((unit) => unit.anchorMs)).toEqual([400, 800]);
    // The latest reading is reachable exactly on its dot, not between dots.
    expect(geometry.unitAtX(geometry.xForMs(800))).toBe(1);
    expect(geometry.unitAtX(geometry.xForMs(400))).toBe(0);
    expect(geometry.latest).toEqual({ x: 80, y: 60 });
  });

  it("draws a dashed projection from the latest reading without inventing points", () => {
    const projectionAxis = { startMs: 0, endMs: 1_000 };
    const geometry = buildUsageStepGeometry({
      axis: projectionAxis,
      plot: PLOT,
      mode: "remaining",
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

  it("inspects the server intervals in chronological order", () => {
    const intervals = [
      interval(0, 1, 200, 300, "unobserved", 80, 70),
      interval(0, 0, 100, 200, "observed", 80, 80),
      interval(1, 2, 400, 600, "boundary", 70, 40),
    ];
    const geometry = buildUsageStepGeometry({
      axis: AXIS,
      plot: PLOT,
      mode: "remaining",
      points: POINTS,
      links: LINKS,
      intervals,
    });

    expect(geometry.units.map((unit) => unit.intervalIndex)).toEqual([1, 0, 2]);
    expect(geometry.unitAtX(15)).toBe(0);
    expect(geometry.unitAtX(65)).toBe(2);
  });
});
