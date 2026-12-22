import type {
  UsageBoundaryKind,
  UsageIdentityChange,
  UsageInterval,
  UsageLink,
  UsagePoint,
} from "../contracts/usage";
import type { PlotRect } from "./chart-geometry";
import { toMonotoneLinePath } from "./monotone-line-path";
import type { UsageTimeStepGrid } from "./usage-step-grid";
import { USAGE_TIME_STEP_MIN_WIDTH, type UsageTimeStepSpan } from "./usage-time-step-ladder";

/**
 * Where one quota window's steps, lines and marks are drawn.
 *
 * It is lifted, unchanged, out of `src/ui/usage-chart-geometry.ts`: the
 * Psychoscript window draws the same figure, and the geometry is number crunching
 * with no zone of its own — the only zone it ever needed was the default grid it
 * built when a caller passed none. So the core takes a prebuilt grid, and
 * `./usage-chart-geometry.ts` keeps that default, where `Intl` is available.
 *
 * It lives here, inside `src/ui`, rather than in `src/shared` because
 * `tests/gui.import-graph.test.ts:132-136` lets the browser layer import only
 * `src/ui`, `src/contracts` and the public library; `src/ui` is the one place the
 * dashboard and the Psychoscript window may both import from. Nothing here reads a
 * clock, a locale or a formatter — importing `./usage-step-grid` here is a type
 * only — which is what lets the window run it at all.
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
 * Marks and inspection are counted in *steps*, and what one step is comes from
 * the window the plot belongs to (`./usage-step-grid.ts`). A window of a day or less
 * is read per reading: every stored reading is its own step, its own mark, its own
 * hover and keyboard stop, and its own tooltip — the polls are the detail that
 * plot exists to show, and nothing is averaged out. A weekly window steps by the
 * five-hour sessions the card actually ran, a monthly one by its weeks, and a row
 * that is not a single quota window by the width ladder (clock step, session, week
 * or month). Each step that holds at least one reading carries one mark, on the
 * reading that closes it: a session that saw forty polls still draws one mark, not
 * forty, and its one mark names the whole session. A step with no reading keeps no
 * mark — the line still crosses the empty span, and the gap stays named by the
 * inspection instead of being drawn. Marks are thinned only where a neighbour
 * would come closer than `MIN_DOT_SEPARATION` and never at an edge or a break, so
 * a reading whose mark is skipped is still a step, still inspected, and still
 * carried by the line.
 *
 * Inspection snaps to the steps that hold readings. A step's change of
 * allowance is what its closing reading measured against the reading before the
 * step, so the per-step changes partition the window's observed burn instead of
 * each step reporting an inside-the-step figure that no cell would own. The
 * relation that enters a step is part of its state, which is why one step may
 * name a reset and the step after it a monitoring gap.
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
  /** The identity part that changed, when an identity-change reported one. */
  change?: UsageIdentityChange;
  /** Bounds of the gap the event sits in, when it has no exact time. */
  fromMs?: number;
  toMs?: number;
  /** Balances on either side of the boundary, when readings bound it. */
  previousRemainingPercent?: number;
  nextRemainingPercent?: number;
  /** The inspection step this event belongs to; set before the geometry returns. */
  stepIndex?: number;
}

/**
 * One time step of the axis that holds at least one stored reading. It is what
 * a mark stands for, what the pointer and the keyboard inspect, and where the
 * chart's recorded activity is summed. On a window of a day or less it is one
 * reading; on a longer one it is one session, week or month of the grid.
 */
export interface UsageTimeStep extends UsageTimeStepSpan {
  /** Indexes into `points` of the readings inside this step, ascending. */
  readings: number[];
  /** The reading the mark and the crosshair sit on: the step's last one. */
  anchorPointIndex: number;
  /** That reading's last recorded instant, which is where the mark is drawn. */
  anchorMs: number;
  /** The closing reading, which is the balance the step reports. */
  remainingPercent: number;
  /**
   * Change of the allowance measured into this step: from the reading before the
   * step to its closing reading. `null` when a boundary or conflicting evidence
   * makes the two incomparable.
   */
  burnPercentPoints: number | null;
  /** The strongest relation inside or around the step. */
  kind: UsageLink["kind"];
  /** The boundary that makes the step incomparable, when one does. */
  boundary?: UsageBoundaryKind;
  /** The boundary's exact time, absent when only the observation pins it. */
  boundaryAtMs?: number;
  /** Intervals closing inside this step, ascending: its recorded activity. */
  intervalIndexes: number[];
}

/** A runway projection supplied by the already-loaded quota row. */
export interface UsageProjectionGeometry {
  fromMs: number;
  fromRemainingPercent: number;
  toMs: number;
  /**
   * Remaining percent at `toMs`, from the shared forecast: zero where it
   * exhausts, otherwise the level the average burn reaches at the reset. Always
   * a real endpoint, so the dashed line slopes instead of flattening onto the
   * last reading.
   */
  toRemainingPercent: number;
}

export interface UsageStepGeometry {
  plot: PlotRect;
  /**
   * One monotone cubic per epoch. Observed and unobserved links are joined into
   * the same path; only a boundary (or conflicting evidence) starts a new one.
   */
  linePaths: string[];
  /**
   * One dot per step that holds a reading, on the reading that closes it, plus
   * the readings a caller may never lose a mark for: the newest, and either side
   * of a break or a conflict. On a window of a day or less each step is one
   * reading, so every reading owns a dot until two of them would crowd, and a
   * skipped dot's reading stays a step and an inspection stop. On a longer window
   * a reading inside a step that is not that step's closing reading carries no
   * mark of its own — the line passes through it, and the step's mark names the
   * step it belongs to — so a session that saw forty polls still draws one mark,
   * not forty.
   */
  measurementDots: { x: number; y: number }[];
  /** Spans whose trajectory was not observed; reported for inspection, never drawn. */
  gapBands: { startMs: number; endMs: number }[];
  markers: UsageBoundaryMarker[];
  unavailable: { startMs: number; endMs: number }[];
  /** The step length this axis is drawn with; `0` when each step is a reading. */
  timeStepMs: number;
  /**
   * Whether a step is one stored reading, a clock interval, one five-hour quota
   * session, one week or one month.
   */
  stepKind: UsageTimeStepGrid["kind"];
  /** Steps holding at least one reading, chronological: the inspectable units. */
  timeSteps: UsageTimeStep[];
  /** The latest measured sample at the last point's end; the inspection anchor. */
  latest?: { x: number; y: number };
  /** Dashed runway projection path, when one is available and inside this axis. */
  projectionPath?: string;
  projectionEnd?: { x: number; y: number };
  xForMs: (ms: number) => number;
  /** Display-direction y for a stored remaining percent. */
  yForPercent: (remainingPercent: number) => number;
  /** Nearest inspectable step for a plot-local x, measured at each step's mark. */
  stepAtX: (x: number) => number | undefined;
  /**
   * The step owning the nearest boundary event within `tolerance` plot units,
   * so a pointer can land on a marker's line even between two step marks.
   */
  markerStepAtX: (x: number, tolerance: number) => number | undefined;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function coordinate(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(2);
}

/**
 * A dot closer than this to the previous kept dot would touch it. The value is
 * the narrowest step the width ladder may draw (`USAGE_TIME_STEP_MIN_WIDTH`), so
 * a stepped grid's marks always keep the line visible between them and only the
 * forced marks of a break can crowd one. A reading grid has no such floor —
 * polls arrive minutes apart — so there the rule is what it says: a reading's
 * mark is skipped only where it would touch its neighbour, and that reading keeps
 * its step, its hover stop and its keyboard stop.
 */
const MIN_DOT_SEPARATION = USAGE_TIME_STEP_MIN_WIDTH;

/**
 * Keeps a dot unless the previous kept dot is close enough that the two marks
 * would touch, whichever way the curve runs between them. `forced` names the
 * readings a caller may never lose: the first and last of a run, and either
 * side of a break or a conflict, where the dot is the only thing a measurement
 * has left.
 *
 * Dropping a dot never drops a reading: the step list is untouched (so the
 * reading stays a hover and keyboard stop with its own tooltip), the curve still
 * passes through every stored reading, and a reading inside the step that
 * another mark already names is carried by the line.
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

/**
 * A run's knots, thinned to a budget, keeping the first and last knot and the last
 * knot of each bucket in between.
 *
 * This is the one capability the core adds to the code it was lifted from, and it
 * is off unless a caller asks for it. v1.4.0 draws every plateau corner, which a
 * reading grid of a day's polls turns into two knots per poll — a path of hundreds
 * of thousands of bytes for one compact figure. A surface rasterizes that path at
 * the plot's own width, so a knot per chart unit is all a raster of that width can
 * show: a bucket's last knot is kept because it is the level the column ends on.
 * Nothing else moves — the knots are the stored observations, and the steps, marks
 * and markers below keep every reading — and a run under the budget is drawn
 * exactly as the dashboard draws it.
 */
export function sparseKnots(
  knots: readonly { x: number; y: number }[],
  budget: number,
): { x: number; y: number }[] {
  if (!(budget >= 2) || knots.length <= budget) return [...knots];
  const lastIndex = knots.length - 1;
  const kept: { x: number; y: number }[] = [knots[0] as { x: number; y: number }];
  const bucketWidth = lastIndex / (budget - 1);
  let nextBucket = 1;
  for (let index = 1; index < lastIndex; index += 1) {
    if (index < nextBucket * bucketWidth) continue;
    const closure = Math.ceil(nextBucket * bucketWidth);
    const picked = Math.min(closure, lastIndex - 1);
    kept.push(knots[picked] as { x: number; y: number });
    nextBucket = Math.floor(picked / bucketWidth) + 1;
  }
  kept.push(knots[lastIndex] as { x: number; y: number });
  return kept;
}

/** The first item at or after `x` in a list sorted by x; its length when none is. */
function firstIndexAtX(items: readonly { x: number }[], x: number): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((items[middle] as { x: number }).x < x) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function buildUsageStepGeometry(input: {
  axis: UsageStepAxis;
  plot: PlotRect;
  mode: UsageDisplayMode;
  points: UsagePoint[];
  links: UsageLink[];
  intervals: UsageInterval[];
  /**
   * The plot's step grid. Required: the grid this axis implies needs the zone's
   * local midnight, which is the dashboard's `Intl` and never this module's.
   */
  grid: UsageTimeStepGrid;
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
  /**
   * The most knots one drawn run may keep; absent draws every stored corner, as
   * the dashboard always has. A caller whose figure is rasterized passes the
   * plot's own width, because no finer path can survive that raster.
   */
  knotBudget?: number;
}): UsageStepGeometry {
  const { axis, plot, mode, points, links, intervals, grid } = input;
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
    if (knots.length >= 2) {
      const drawn = input.knotBudget === undefined ? knots : sparseKnots(knots, input.knotBudget);
      linePaths.push(toMonotoneLinePath(drawn));
    }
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
      ...(link.change === undefined ? {} : { change: link.change }),
      ...(link.atMs === undefined ? { fromMs: point.endMs, toMs: next.startMs } : {}),
      previousRemainingPercent: point.remainingPercent,
      nextRemainingPercent: next.remainingPercent,
    });
  }
  closeRun();

  // A grid names its buckets, except a reading grid: its steps are the stored
  // readings themselves, so the plot's own list is the step list and the bounds
  // are each reading's own stored span.
  const spans: UsageTimeStepSpan[] =
    grid.kind === "reading"
      ? points.map((point) => ({ startMs: point.startMs, endMs: point.endMs }))
      : grid.spans;
  const timeStepMs = grid.lengthMs;

  // A step is `[startMs, endMs)`. A reading belongs to the first step it
  // overlaps, so a step names the evidence it actually holds: a plateau that
  // began just before a session still counts inside it, and a reading that
  // overlaps no step — an idle stretch the plot has no session for, a reading
  // outside the axis — carries no mark at all. One reading never feeds two steps.
  const readingsBySpan: number[][] = spans.map(() => []);
  const stepIndexByPoint: number[] = points.map(() => -1);
  if (grid.kind === "reading") {
    // One span per reading, in the same order, so the mapping is the identity. A
    // single-sample reading is zero milliseconds wide and could never satisfy the
    // overlap test below, and searching for its bucket would drop the newest poll
    // of a quiet window; identity keeps every reading its own step.
    points.forEach((point, index) => {
      if (point.endMs < axis.startMs || point.startMs > axis.endMs) return;
      readingsBySpan[index] = [index];
      stepIndexByPoint[index] = index;
    });
  } else {
    let readingCursor = 0;
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index] as UsagePoint;
      while (
        readingCursor < spans.length &&
        (spans[readingCursor] as UsageTimeStepSpan).endMs <= point.startMs
      ) {
        readingCursor += 1;
      }
      for (let probe = readingCursor; probe < spans.length; probe += 1) {
        const candidate = spans[probe] as UsageTimeStepSpan;
        if (candidate.startMs >= point.endMs) break;
        if (point.endMs > candidate.startMs && point.startMs < candidate.endMs) {
          readingsBySpan[probe]?.push(index);
          stepIndexByPoint[index] = probe;
          break;
        }
      }
    }
  }

  // An interval's recorded activity belongs to the reading that closes it, so
  // it lands in the same step as the change that reading measured. That is also
  // the only rule that can never orphan an interval: a reading closes exactly
  // one step, while an interval's own end may fall in a step no reading reaches.
  const intervalIndexesBySpan: number[][] = spans.map(() => []);
  intervals.forEach((interval, intervalIndex) => {
    const stepIndex = stepIndexByPoint[interval.toPoint];
    if (stepIndex === undefined || stepIndex < 0) return;
    intervalIndexesBySpan[stepIndex]?.push(intervalIndex);
  });

  const timeSteps: UsageTimeStep[] = [];
  spans.forEach((stepSpan, spanIndex) => {
    const readings = readingsBySpan[spanIndex] ?? [];
    if (readings.length === 0) return;
    const first = readings[0] as number;
    const last = readings[readings.length - 1] as number;
    const anchorPoint = points[last] as UsagePoint;
    const conflicted = readings.some((index) => conflictsByPoint.has(index));
    // The mark sits at the step's last stored instant — the moment its closing
    // reading was last confirmed — so the line passes through it and nothing is
    // inferred. One reading held across several steps therefore marks the step
    // it starts in at the moment it truly reached; the flat line under that
    // stretch is the same reading, never a second value.
    const anchorMs = anchorPoint.endMs;

    // The change carried into this step: from the reading before it, through its
    // own readings, to its closing one. Each reading closes exactly one step, so
    // these deltas partition the window's observed burn.
    let burn = 0;
    let comparable = true;
    for (let linkIndex = first > 0 ? first - 1 : first; linkIndex < last; linkIndex += 1) {
      const link = links[linkIndex];
      const from = points[linkIndex];
      const to = points[linkIndex + 1];
      if (link === undefined || from === undefined || to === undefined) {
        comparable = false;
        break;
      }
      if (link.kind === "boundary") {
        comparable = false;
        break;
      }
      burn += Math.max(0, from.remainingPercent - to.remainingPercent);
    }

    // What enters the step and what sits inside it always describes it. The
    // relation that leaves it only does when it starts before the next step: a
    // held reading followed by a gap that belongs to a later step does not make
    // this step's span a hole, but the boundary that ends the run before the
    // next session starts is named by the step whose readings it follows,
    // because the idle stretch between two sessions belongs to no step at all.
    const nextStepStartMs =
      (spans[spanIndex + 1] as UsageTimeStepSpan | undefined)?.startMs ?? axis.endMs;
    const outgoing = last < points.length - 1 ? links[last] : undefined;
    const outgoingAtMs =
      outgoing === undefined
        ? undefined
        : outgoing.kind === "boundary"
          ? (outgoing.atMs ?? anchorPoint.endMs)
          : anchorPoint.endMs;
    // A reading's own step ends at the next reading, so the relation that follows
    // it is the next reading's incoming one and is named there; only the newest
    // reading has no step to hand it to, and keeps it.
    const outgoingInside =
      outgoingAtMs !== undefined &&
      outgoingAtMs < nextStepStartMs &&
      (grid.kind !== "reading" || spanIndex === spans.length - 1);
    const relations: (UsageLink | undefined)[] = [];
    if (first > 0) relations.push(links[first - 1]);
    for (let index = first; index < last; index += 1) relations.push(links[index]);
    if (outgoingInside) relations.push(outgoing);

    let kind: UsageLink["kind"] = "observed";
    let boundary: UsageBoundaryKind | undefined;
    let boundaryAtMs: number | undefined;
    if (conflicted) {
      kind = "boundary";
      boundary = "uncertain";
    } else {
      const named = relations.find((relation) => relation?.kind === "boundary");
      if (named?.kind === "boundary") {
        kind = "boundary";
        boundary = named.boundary;
        boundaryAtMs = named.atMs;
      } else if (
        relations.some((relation) => relation === undefined || relation.kind === "unobserved")
      ) {
        kind = "unobserved";
      }
    }

    timeSteps.push({
      startMs: stepSpan.startMs,
      endMs: stepSpan.endMs,
      readings,
      anchorPointIndex: last,
      anchorMs,
      remainingPercent: anchorPoint.remainingPercent,
      burnPercentPoints: comparable && !conflicted ? burn : null,
      kind,
      ...(boundary === undefined ? {} : { boundary }),
      ...(boundaryAtMs === undefined ? {} : { boundaryAtMs }),
      intervalIndexes: intervalIndexesBySpan[spanIndex] ?? [],
    });
  });

  // A mark on every step's closing reading, plus the readings a mark may never
  // be lost for: the newest, and either side of a break or a conflict, where the
  // mark is the only evidence left. The first reading of a run is not a mark of
  // its own: it is the line's own start, and it is the first step's mark whenever
  // it closes that step, which is the usual case.
  const anchors = new Set(timeSteps.map((step) => step.anchorPointIndex));
  const forced = new Set<number>();
  if (points.length > 0) forced.add(points.length - 1);
  for (const index of conflictsByPoint.keys()) {
    forced.add(index);
    if (index > 0) forced.add(index - 1);
    if (index + 1 < points.length) forced.add(index + 1);
  }
  links.forEach((link, index) => {
    if (link.kind !== "boundary") return;
    forced.add(index);
    if (index + 1 < points.length) forced.add(index + 1);
  });
  const candidates = [...new Set([...anchors, ...forced])].sort((left, right) => left - right);
  for (const index of candidates) {
    const point = points[index];
    if (point === undefined) continue;
    // The step's mark and the crosshair share the reading's own instant, so
    // inspecting a step always lands on its mark.
    addMeasurementDot(
      measurementDots,
      { x: xAt(point.endMs), y: yForPercent(point.remainingPercent) },
      forced.has(index),
    );
  }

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

  /**
   * Pointer inspection follows the step's mark, not its geometric centre:
   * hovering the newest dot selects the step that closes there, and the
   * crosshair can therefore sit exactly on the dot.
   *
   * Anchors are sorted once by x (then by step) and searched by bisection, so
   * an inspection costs O(log steps) even on a Current axis of 31,700
   * readings. A distance tie keeps the earliest step, exactly what the former
   * linear scan did.
   */
  const anchorByX = timeSteps
    .map((step, index) => ({ x: xAt(step.anchorMs), index }))
    .sort((left, right) => left.x - right.x || left.index - right.index);
  const stepAtX = (x: number): number | undefined => {
    const at = firstIndexAtX(anchorByX, x);
    const before = anchorByX[at - 1];
    let best = anchorByX[at];
    if (before !== undefined) {
      const left = anchorByX[firstIndexAtX(anchorByX, before.x)] ?? before;
      const closer = best === undefined ? -1 : Math.abs(left.x - x) - Math.abs(best.x - x);
      if (best === undefined || closer < 0 || (closer === 0 && left.index < best.index)) {
        best = left;
      }
    }
    return best?.index;
  };

  // Every event belongs to the step a pointer at its x inspects, so a marker is
  // never hovered into a step whose tooltip does not name it, and events that
  // share a spot share one tooltip.
  for (const marker of markers) {
    marker.stepIndex = stepAtX(marker.x);
  }
  // Nearest event by x, so the pointer can snap onto a boundary line: a hit
  // area of its own instead of one only as wide as the step spacing.
  const markersByX = [...markers]
    .filter((marker) => marker.stepIndex !== undefined)
    .sort((left, right) => left.x - right.x);
  const markerStepAtX = (x: number, tolerance: number): number | undefined => {
    const at = firstIndexAtX(markersByX, x);
    const before = markersByX[at - 1];
    let best = markersByX[at];
    if (
      before !== undefined &&
      (best === undefined || Math.abs(before.x - x) <= Math.abs(best.x - x))
    ) {
      best = before;
    }
    if (best === undefined) return undefined;
    const markerDistance = Math.abs(best.x - x);
    if (markerDistance > tolerance) return undefined;
    // A reading mark nearer than the boundary line keeps the pointer: the event
    // is still reachable on its own line, and the dot stays reachable on its own.
    const step = stepAtX(x);
    const anchor = step === undefined ? undefined : timeSteps[step]?.anchorMs;
    const stepDistance =
      anchor === undefined ? Number.POSITIVE_INFINITY : Math.abs(xAt(anchor) - x);
    return markerDistance <= stepDistance ? best.stepIndex : undefined;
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
    projectionEnd = { x: xAt(projection.toMs), y: yForPercent(projection.toRemainingPercent) };
    projectionPath = `M ${coordinate(start.x)} ${coordinate(start.y)} L ${coordinate(projectionEnd.x)} ${coordinate(projectionEnd.y)}`;
  }

  return {
    plot,
    linePaths,
    measurementDots,
    gapBands,
    markers,
    unavailable,
    timeStepMs,
    stepKind: grid.kind,
    timeSteps,
    ...(latest === undefined ? {} : { latest }),
    ...(projectionPath === undefined ? {} : { projectionPath }),
    ...(projectionEnd === undefined ? {} : { projectionEnd }),
    xForMs: xAt,
    yForPercent,
    stepAtX,
    markerStepAtX,
  };
}
