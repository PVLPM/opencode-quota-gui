import type { UsageBoundaryKind, UsageInterval, UsageLink, UsagePoint } from "../contracts/usage";
import type { PlotRect } from "./chart-geometry";
import { toMonotoneLinePath } from "./chart-geometry";

/**
 * Path geometry for one quota window.
 *
 * Quota percentages are stored as *remaining* percent; `mode` flips them to
 * used at render time without touching the data. The requested axis is always
 * drawn in full: a point never invents a value before its first sample or after
 * its last, and the untouched axis ends are reported as unavailable spans so
 * callers can name them; the plot area itself stays one uniform surface.
 *
 * A line run is the sequence of `UsagePoint` plateaus between two boundaries.
 * It is drawn as one monotone cubic through every plateau corner, so the line is
 * continuous and rounded at each change while it never leaves the range of the
 * stored values: the curve is flat across a run and only eases between values.
 * Smoothing is presentation only; the knots are the stored observations and
 * nothing is added between them.
 *
 * Every stored reading also carries a dot, and the dots are what make a reading
 * legible: without them the curve alone would imply a measurement wherever it
 * bends. They are only thinned where a neighbour would touch them, never at an
 * edge or a break: a dense stretch of readings is one reading seen many times,
 * and a chain of dots would paint a band over the line the owner reads instead.
 *
 * A break is never smoothed. An `unobserved` link is crossed by the line — both
 * endpoints are stored readings of the same epoch, and one continuous line is
 * what the owner asked for — while its span is reported for inspection so a
 * caller can still name the monitoring gap; it is never shaded or banded. A
 * `boundary` link ends the run, starts a new one and yields a marker at the
 * precise `atMs` when the provider fixed it, otherwise halfway between
 * observations. No simplification drops a stored change, reset or gap.
 */

export interface UsageStepAxis {
  startMs: number;
  endMs: number;
}

export type UsageDisplayMode = "used" | "remaining";

export interface UsageBoundaryMarker {
  x: number;
  atMs?: number;
  boundary: UsageBoundaryKind;
  /** True when the provider supplied no exact time ("reset between observations"). */
  between: boolean;
}

export interface UsageInspectionUnit {
  /** Index into `UsageWindowSeries.intervals`. */
  intervalIndex: number;
  startMs: number;
  endMs: number;
  /**
   * The measured instant this unit describes: the current reading for an
   * interval, or the last sample of a flat run. The crosshair and pointer
   * inspection snap here so the last interval is reachable on its dot.
   */
  anchorMs: number;
  kind: UsageLink["kind"];
}

/** A runway projection supplied by the already-loaded quota row. */
export interface UsageProjectionGeometry {
  fromMs: number;
  fromRemainingPercent: number;
  toMs: number;
  /** Absent for a `lasts_past_reset` projection, which continues at the last reading. */
  toRemainingPercent?: number;
}

export interface UsageStepGeometry {
  plot: PlotRect;
  /**
   * One monotone cubic per epoch. Observed and unobserved links are joined into
   * the same path; only a boundary (or conflicting evidence) starts a new one.
   */
  linePaths: string[];
  /**
   * One dot per stored reading that has room for one, at its first measured
   * instant.
   *
   * A held reading (`startMs < endMs`) is one value confirmed at its first
   * sample and then held until its last, so it carries a single dot at the
   * instant the value was taken; the flat plateau that follows is the same
   * reading, never a second value. A reading whose dot would touch the previous
   * kept dot is the same stretch of time seen again, so it is dropped; the
   * edges and either side of a break are always kept (see `addMeasurementDot`).
   */
  measurementDots: { x: number; y: number }[];
  /** Spans whose trajectory was not observed; reported for inspection, never drawn. */
  gapBands: { startMs: number; endMs: number }[];
  markers: UsageBoundaryMarker[];
  unavailable: { startMs: number; endMs: number }[];
  /** Chronological inspection units; server intervals when present. */
  units: UsageInspectionUnit[];
  /** The latest measured sample at the last point's end; the inspection anchor. */
  latest?: { x: number; y: number };
  /** Dashed runway projection path, when one is available and inside this axis. */
  projectionPath?: string;
  projectionEnd?: { x: number; y: number };
  xForMs: (ms: number) => number;
  /** Display-direction y for a stored remaining percent. */
  yForPercent: (remainingPercent: number) => number;
  /** Nearest inspectable unit for a plot-local x, measured at each unit's anchor. */
  unitAtX: (x: number) => number | undefined;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function coordinate(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(2);
}

/**
 * A stored reading's mark, in the same chart units as the plot. The inspected
 * point stays clearly larger (r 3.4) so the crosshair never reads as a reading.
 * The mark is painted with a one-unit ring around that radius, so it spans
 * `2 * radius + 1` chart units, which is what the dot spacing has to clear.
 */
export const USAGE_MEASUREMENT_DOT_RADIUS = 2.2;

/**
 * A dot closer than this to the previous kept dot is the same reading seen
 * twice: dense polling would otherwise paint a bead over the line. Chart units
 * of the 900-unit design width, like the usage segment gap, and a little more
 * than the painted dot's own diameter, so two marks always leave the line
 * visible between them.
 */
const MIN_DOT_SEPARATION = 8;

/**
 * Keeps a dot unless the previous kept dot is close enough that the two marks
 * would touch, whichever way the curve runs between them: a dense stretch of
 * readings on a compressed axis is one reading seen many times, and a chain of
 * them paints a band over the line instead of showing it. `forced` names the
 * readings a caller may never lose: the first and last of a run, and either
 * side of a break or a conflict, where the dot is the only thing a measurement
 * has left.
 *
 * The curve still passes through every stored reading — a change too small to
 * leave room for its own mark is carried by the line, never dropped — so
 * thinning the marks never hides a change.
 */
function addMeasurementDot(
  dots: { x: number; y: number }[],
  dot: { x: number; y: number },
  forced: boolean,
): void {
  const previous = dots.at(-1);
  if (previous !== undefined && !forced) {
    const dx = dot.x - previous.x;
    const dy = dot.y - previous.y;
    if (dx * dx + dy * dy < MIN_DOT_SEPARATION * MIN_DOT_SEPARATION) return;
  }
  dots.push(dot);
}

export function buildUsageStepGeometry(input: {
  axis: UsageStepAxis;
  plot: PlotRect;
  mode: UsageDisplayMode;
  points: UsagePoint[];
  links: UsageLink[];
  intervals: UsageInterval[];
  /** Series-level conflict markers that do not depend on an interval. */
  conflicts?: readonly { atMs: number }[];
  /**
   * End of the requested history axis when a Current-range chart is extended to
   * include a future projection. The trailing "no history" band stops here so
   * future time is not shaded as missing data.
   */
  historyEndMs?: number;
  /** Runway projection from the latest measured point. */
  projection?: UsageProjectionGeometry;
}): UsageStepGeometry {
  const { axis, plot, mode, points, links, intervals } = input;
  const span = axis.endMs - axis.startMs;
  const xAt = (ms: number): number =>
    span > 0
      ? plot.left + ((clamp(ms, axis.startMs, axis.endMs) - axis.startMs) / span) * plot.width
      : plot.left + plot.width / 2;
  const yForPercent = (remainingPercent: number): number => {
    const shown = mode === "used" ? 100 - remainingPercent : remainingPercent;
    return plot.bottom - (clamp(shown, 0, 100) / 100) * plot.height;
  };

  const linePaths: string[] = [];
  const measurementDots: { x: number; y: number }[] = [];
  const gapBands: { startMs: number; endMs: number }[] = [];
  const markers: UsageBoundaryMarker[] = [];

  // A conflict inside a flat run has no link of its own, so it is carried on
  // that run's interval. The affected span is not drawn; its reading keeps a
  // dot and the conflict time gets a marker.
  const conflictsByPoint = new Map<number, number[]>();
  for (const interval of intervals) {
    if (interval.fromPoint !== interval.toPoint || interval.conflictAtMs === undefined) continue;
    const times = conflictsByPoint.get(interval.fromPoint);
    if (times === undefined) conflictsByPoint.set(interval.fromPoint, [interval.conflictAtMs]);
    else times.push(interval.conflictAtMs);
  }
  // Series-level markers also cover a zero-duration run, where no positive
  // interval exists to carry `conflictAtMs`.
  for (const conflict of input.conflicts ?? []) {
    const index = points.findIndex(
      (point) => conflict.atMs >= point.startMs && conflict.atMs <= point.endMs,
    );
    if (index < 0) continue;
    const times = conflictsByPoint.get(index);
    if (times === undefined) conflictsByPoint.set(index, [conflict.atMs]);
    else if (!times.includes(conflict.atMs)) times.push(conflict.atMs);
  }

  // One open run accumulates its plateau corners; each corner is a stored
  // observation, so the curve passes exactly through them and nothing else.
  let knots: { x: number; y: number }[] = [];
  const addKnot = (x: number, y: number): void => {
    const last = knots.at(-1);
    // A monotone curve needs a rising x, so a zero-width run adds one corner.
    if (last === undefined || x > last.x + 0.005) knots.push({ x, y });
  };
  const closeRun = (): void => {
    if (knots.length >= 2) linePaths.push(toMonotoneLinePath(knots));
    knots = [];
  };

  for (let index = 0; index < points.length; index += 1) {
    const point = points[index];
    if (!point) continue;
    const y = yForPercent(point.remainingPercent);
    const startX = xAt(point.startMs);
    const endX = xAt(point.endMs);
    const conflictTimes = conflictsByPoint.get(index);
    if (conflictTimes === undefined) {
      addKnot(startX, y);
      addKnot(endX, y);
    } else {
      // End the trustworthy run at the measured endpoint; do not draw the
      // uncertain flat span. Its reading still carries a dot.
      closeRun();
      for (const atMs of conflictTimes) {
        markers.push({ x: xAt(atMs), atMs, boundary: "uncertain", between: false });
      }
    }

    // A reading is never lost where it is the whole evidence: an edge, or
    // either side of a break. Every other reading keeps a dot only where there
    // is room for one, so a densely polled run stays a line instead of a bead.
    const forced =
      index === 0 ||
      index === points.length - 1 ||
      conflictTimes !== undefined ||
      conflictsByPoint.has(index - 1) ||
      links[index - 1]?.kind === "boundary" ||
      links[index]?.kind === "boundary";
    addMeasurementDot(measurementDots, { x: startX, y }, forced);

    const link = links[index];
    if (!link) {
      closeRun();
      break;
    }
    if (link.kind === "observed") continue;
    const next = points[index + 1];
    if (link.kind === "unobserved") {
      // Both endpoints are stored readings of one epoch, so the line crosses the
      // gap; the unobserved span is reported for inspection, never shaded.
      if (next !== undefined && xAt(next.startMs) > endX + 0.005) {
        gapBands.push({ startMs: point.endMs, endMs: next.startMs });
      }
      continue;
    }

    closeRun();
    if (!next) continue;
    const nextX = xAt(next.startMs);
    markers.push({
      x: link.atMs === undefined ? (endX + nextX) / 2 : xAt(link.atMs),
      ...(link.atMs === undefined ? {} : { atMs: link.atMs }),
      boundary: link.boundary,
      between: link.atMs === undefined,
    });
  }
  closeRun();

  const first = points[0];
  const last = points[points.length - 1];
  const historyEndMs = Math.min(input.historyEndMs ?? axis.endMs, axis.endMs);
  const unavailable: { startMs: number; endMs: number }[] = [];
  if (!first || !last) {
    unavailable.push({ startMs: axis.startMs, endMs: historyEndMs });
  } else {
    if (first.startMs > axis.startMs) {
      unavailable.push({ startMs: axis.startMs, endMs: Math.min(first.startMs, axis.endMs) });
    }
    if (last.endMs < historyEndMs) {
      unavailable.push({ startMs: Math.max(last.endMs, axis.startMs), endMs: historyEndMs });
    }
  }

  const units: UsageInspectionUnit[] =
    intervals.length > 0
      ? intervals
          .map((interval, intervalIndex) => ({
            intervalIndex,
            startMs: interval.startMs,
            endMs: interval.endMs,
            anchorMs: interval.endMs,
            kind: interval.link,
          }))
          .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs)
      : [
          ...points.map((point, pointIndex) => ({
            intervalIndex: pointIndex,
            startMs: point.startMs,
            endMs: point.endMs,
            anchorMs: point.endMs,
            kind: "observed" as const,
          })),
          ...links.map((link, linkIndex) => ({
            intervalIndex: points.length + linkIndex,
            startMs: points[linkIndex]?.endMs ?? axis.startMs,
            endMs: points[linkIndex + 1]?.startMs ?? axis.endMs,
            anchorMs: points[linkIndex + 1]?.startMs ?? axis.endMs,
            kind: link.kind,
          })),
        ].sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);

  /**
   * Pointer inspection follows the measured instant, not the unit's geometric
   * centre: hovering the latest dot selects the interval that ends there, and
   * the crosshair can therefore sit exactly on the dot.
   */
  const unitAtX = (x: number): number | undefined => {
    if (units.length === 0) return undefined;
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    units.forEach((unit, unitIndex) => {
      const distance = Math.abs(x - xAt(unit.anchorMs));
      if (distance < bestDistance) {
        best = unitIndex;
        bestDistance = distance;
      }
    });
    return best;
  };

  const latest =
    last === undefined ? undefined : { x: xAt(last.endMs), y: yForPercent(last.remainingPercent) };

  let projectionPath: string | undefined;
  let projectionEnd: { x: number; y: number } | undefined;
  const projection = input.projection;
  if (
    projection !== undefined &&
    projection.toMs > projection.fromMs &&
    projection.fromMs >= axis.startMs &&
    projection.fromMs <= axis.endMs &&
    projection.toMs <= axis.endMs
  ) {
    const start = {
      x: xAt(projection.fromMs),
      y: yForPercent(projection.fromRemainingPercent),
    };
    const endRemaining = projection.toRemainingPercent ?? projection.fromRemainingPercent;
    projectionEnd = { x: xAt(projection.toMs), y: yForPercent(endRemaining) };
    projectionPath = `M ${coordinate(start.x)} ${coordinate(start.y)} L ${coordinate(projectionEnd.x)} ${coordinate(projectionEnd.y)}`;
  }

  return {
    plot,
    linePaths,
    measurementDots,
    gapBands,
    markers,
    unavailable,
    units,
    ...(latest === undefined ? {} : { latest }),
    ...(projectionPath === undefined ? {} : { projectionPath }),
    ...(projectionEnd === undefined ? {} : { projectionEnd }),
    xForMs: xAt,
    yForPercent,
    unitAtX,
  };
}
