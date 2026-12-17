/**
 * The steps a Psychoscript Usage plot is read in, in the window's own zone.
 *
 * v1.4.0 decides a step in `src/ui/usage-step-grid.ts`, and that module asks
 * `src/contracts/time-zone.ts` for a local day's start, which is an
 * `Intl.DateTimeFormat` at runtime — the one thing the window VM does not have.
 * The gate fails the folder over a single occurrence
 * (`scripts/verify-psychoscript-bundle.mjs:96-107`), and the geometry reaches it
 * too, which is why the geometry's own core now lives in
 * `src/shared/usage-step-geometry.ts` and takes a prebuilt grid.
 *
 * So this module is the grid builder the window hands that core: the same
 * decisions, with the zone as the offset function `src/shared/date-format.ts`
 * takes (`startOfZonedUnit`, `nextZonedUnitStart`), reading the payload's own
 * `utcOffsets`. The clock ladder, its width rule and its wording are not repeated
 * here — `src/shared/usage-time-step.ts` owns them, moved out of the dashboard for
 * exactly this caller — and the step kinds are the dashboard's own types, so a
 * change there is a compile error here.
 *
 * The rules are unchanged: a window of a day or less is read per stored reading, a
 * weekly window per five-hour session, a monthly one per week, and any other row by
 * the width ladder. `tests/psychoscript.ui-chart-usage-step.test.ts` builds each
 * grid through this module and through the dashboard's, in three zones across a DST
 * change, and compares them span for span. The two halves it builds on — the clock
 * ladder and the window-kind decision — are the dashboard's own modules
 * (`src/ui/usage-time-step-ladder.ts`, `src/ui/usage-window-kind.ts`), split out
 * without a change so both layers read one implementation.
 */
import type { UsageWindowSeries } from "../../../contracts/usage.js";
import {
  nextZonedUnitStart,
  startOfZonedUnit,
  type ZoneOffset,
} from "../../../shared/date-format.js";
import { USAGE_MARK_PAINT_WIDTH } from "../../../ui/usage-mark.js";
import type { UsageStepKind, UsageTimeStepGrid } from "../../../ui/usage-step-grid.js";
import {
  chooseUsageTimeStepMs,
  type UsageTimeStepSpan,
  usageTimeStepLengthText,
} from "../../../ui/usage-time-step-ladder.js";
import {
  type UsageWindowStepRule,
  usageWindowKind,
  usageWindowStepRule,
} from "../../../ui/usage-window-kind.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The five-hour quota window one session spans. */
export const USAGE_SESSION_LENGTH_MS = 5 * HOUR_MS;

/** A calendar week, Monday 00:00 to the next Monday. */
const WEEK_MS = 7 * DAY_MS;

/** The nominal month a calendar-month step is drawn and labelled by. */
const MONTH_NOMINAL_MS = 30 * DAY_MS;

/** Above this axis a free range steps by session, week or month, not by clock. */
const CLOCK_LADDER_MAX_SPAN_MS = DAY_MS;

/**
 * The room one ladder step needs before it is drawn: twice the painted mark, so
 * two marks always keep a gap of their own width between them.
 */
export const USAGE_STEP_MIN_WIDTH = USAGE_MARK_PAINT_WIDTH * 2;

/** The plot width assumed before the card has measured itself. */
const ASSUMED_PLOT_WIDTH = 850;

/** One step may cover a month, so a decade still terminates. */
const MAX_CALENDAR_STEPS = 2_000;

/** A walked day count per axis: a month of five-hour steps is a hundred and fifty. */
const MAX_DAY_WALK = 2_000;

/** One window's axis, in the zone's own instants. */
export interface UsageStepAxis {
  startMs: number;
  endMs: number;
}

/** The readings a sibling window recorded, which a session or week step is cut from. */
export type UsageStepSource = Pick<UsageWindowSeries, "points" | "links">;

// What a row is, and how its plot is stepped, is the dashboard's own decision and
// has no zone in it: `src/shared/usage-window-kind.ts` holds it for both callers.
export { usageWindowKind, usageWindowStepRule };
export type { UsageWindowKind, UsageWindowStepRule } from "../../../ui/usage-window-kind.js";

/** The plot width a first paint assumes, and the one a narrow card keeps. */
function plotWidthOf(plotWidth: number): number {
  return Number.isFinite(plotWidth) && plotWidth > 0 ? plotWidth : ASSUMED_PLOT_WIDTH;
}

/**
 * The step boundaries strictly inside the axis, ascending.
 *
 * Whole-day steps are counted from the local midnight the axis starts in, so a day
 * step is exactly one calendar day on both sides of a DST change. A sub-day step
 * divides each local day from its own midnight, so a day DST shortened to 23 hours
 * keeps a midnight boundary and pays for it with one shorter step instead of
 * stretching every step that day.
 */
function zoneBoundaries(axis: UsageStepAxis, durationMs: number, offsetAt: ZoneOffset): number[] {
  const inside = (ms: number): boolean => ms > axis.startMs && ms < axis.endMs;
  const boundaries: number[] = [];
  if (durationMs >= DAY_MS) {
    const anchor = startOfZonedUnit(axis.startMs, "day", offsetAt);
    if (durationMs === DAY_MS) {
      let cursor = nextZonedUnitStart(anchor, "day", offsetAt);
      while (cursor < axis.endMs) {
        if (inside(cursor)) boundaries.push(cursor);
        cursor = nextZonedUnitStart(cursor, "day", offsetAt);
      }
      return boundaries;
    }
    for (let cursor = anchor + durationMs; cursor < axis.endMs; cursor += durationMs) {
      if (inside(cursor)) boundaries.push(cursor);
    }
    return boundaries;
  }
  let dayStart = startOfZonedUnit(axis.startMs, "day", offsetAt);
  for (let guard = 0; guard <= MAX_DAY_WALK && dayStart < axis.endMs; guard += 1) {
    const dayEnd = nextZonedUnitStart(dayStart, "day", offsetAt);
    for (let ms = dayStart + durationMs; ms < dayEnd; ms += durationMs) {
      if (inside(ms)) boundaries.push(ms);
    }
    if (inside(dayEnd)) boundaries.push(dayEnd);
    dayStart = dayEnd;
  }
  return boundaries;
}

/**
 * The axis divided into steps, ascending and covering it exactly. A span is
 * `[startMs, endMs)`, so one instant belongs to one step and no reading is ever
 * counted twice.
 */
export function buildUsageTimeStepSpans(input: {
  axis: UsageStepAxis;
  durationMs: number;
  offsetAt: ZoneOffset;
}): UsageTimeStepSpan[] {
  const { axis, durationMs, offsetAt } = input;
  if (!(axis.endMs > axis.startMs) || !(durationMs > 0)) return [];
  const spans: UsageTimeStepSpan[] = [];
  let startMs = axis.startMs;
  for (const boundary of zoneBoundaries(axis, durationMs, offsetAt)) {
    spans.push({ startMs, endMs: boundary });
    startMs = boundary;
  }
  spans.push({ startMs, endMs: axis.endMs });
  return spans;
}

/**
 * Where each epoch of a sibling window opens: on the window's first reading, or
 * where a boundary between two readings proves a reset — at the boundary's own
 * instant when the provider fixed it, otherwise at the reading that follows.
 */
function epochStarts(source: UsageStepSource): { index: number; startMs: number }[] {
  const starts: { index: number; startMs: number }[] = [];
  source.points.forEach((point, index) => {
    if (index === 0) {
      starts.push({ index, startMs: point.startMs });
      return;
    }
    const boundary = source.links[index - 1];
    if (boundary?.kind !== "boundary") return;
    starts.push({ index, startMs: boundary.atMs ?? point.startMs });
  });
  return starts;
}

/**
 * One step per epoch the series recorded, clipped to `axis` and at most `capMs`
 * long. An epoch closes at the earliest of its own provider reset, `capMs` after
 * it opened, the next epoch's start and the axis end, so steps never overlap and
 * the idle stretch between two of them is covered by none.
 */
function epochSpans(
  source: UsageStepSource,
  axis: UsageStepAxis,
  capMs: number,
): UsageTimeStepSpan[] {
  const starts = epochStarts(source);
  const spans: UsageTimeStepSpan[] = [];
  for (const [position, epoch] of starts.entries()) {
    const closing = source.points[epoch.index];
    if (closing === undefined) continue;
    const reset = closing.resetAtMs !== undefined && closing.resetAtMs > epoch.startMs;
    const endMs = Math.min(
      epoch.startMs + capMs,
      reset ? (closing.resetAtMs as number) : Number.POSITIVE_INFINITY,
      starts[position + 1]?.startMs ?? Number.POSITIVE_INFINITY,
      axis.endMs,
    );
    const fromMs = Math.max(epoch.startMs, axis.startMs);
    if (endMs <= fromMs) continue;
    spans.push({ startMs: fromMs, endMs });
  }
  return spans;
}

/** The five-hour sessions a sibling window recorded, clipped to `axis`. */
export function usageSessionSpans(input: {
  source: UsageStepSource;
  axis: UsageStepAxis;
}): UsageTimeStepSpan[] {
  return epochSpans(input.source, input.axis, USAGE_SESSION_LENGTH_MS);
}

/** The weekly epochs a sibling window recorded, clipped to `axis`. */
export function usageWeekSpans(input: {
  source: UsageStepSource;
  axis: UsageStepAxis;
}): UsageTimeStepSpan[] {
  return epochSpans(input.source, input.axis, WEEK_MS);
}

/** Calendar weeks (Monday first) or months, in the payload's own zone. */
function calendarSpans(
  axis: UsageStepAxis,
  unit: "week" | "month",
  offsetAt: ZoneOffset,
): UsageTimeStepSpan[] {
  if (!(axis.endMs > axis.startMs)) return [];
  const spans: UsageTimeStepSpan[] = [];
  let cursor = startOfZonedUnit(axis.startMs, unit, offsetAt);
  for (let guard = 0; guard <= MAX_CALENDAR_STEPS && cursor < axis.endMs; guard += 1) {
    const next = nextZonedUnitStart(cursor, unit, offsetAt);
    spans.push({ startMs: Math.max(cursor, axis.startMs), endMs: Math.min(next, axis.endMs) });
    cursor = next;
  }
  return spans;
}

/**
 * The epochs a sibling window recorded, or the clock's own steps when it recorded
 * none in this range: a card that ran no session in the window still reads one
 * mark per session, and one that ran them marks only the sessions that happened.
 */
function recordedOrClock(input: {
  axis: UsageStepAxis;
  offsetAt: ZoneOffset;
  recorded: UsageTimeStepSpan[];
  durationMs: number;
}): UsageTimeStepSpan[] {
  if (input.recorded.length > 0) return input.recorded;
  return buildUsageTimeStepSpans({
    axis: input.axis,
    durationMs: input.durationMs,
    offsetAt: input.offsetAt,
  });
}

/** One step per five-hour session, cut from the card's own 5h window when it has one. */
function sessionGrid(input: UsageGridInput): UsageTimeStepGrid {
  const recorded =
    input.sessions === undefined
      ? []
      : usageSessionSpans({ source: input.sessions, axis: input.axis });
  return {
    kind: "session",
    lengthMs: USAGE_SESSION_LENGTH_MS,
    spans: recordedOrClock({ ...input, recorded, durationMs: USAGE_SESSION_LENGTH_MS }),
  };
}

/** One step per week, cut from the card's own weekly window when it has one. */
function weekGrid(input: UsageGridInput): UsageTimeStepGrid {
  const recorded =
    input.weeks === undefined ? [] : usageWeekSpans({ source: input.weeks, axis: input.axis });
  return {
    kind: "week",
    lengthMs: WEEK_MS,
    spans: recorded.length > 0 ? recorded : calendarSpans(input.axis, "week", input.offsetAt),
  };
}

/**
 * A free range: the clock up to a day of axis, then the finest of one five-hour
 * session, one week and one calendar month that still leaves room to paint a mark
 * at this plot's width, in the plot's own chart units.
 */
function adaptiveGrid(input: UsageGridInput): UsageTimeStepGrid {
  const spanMs = input.axis.endMs - input.axis.startMs;
  const width = plotWidthOf(input.plotWidth);
  if (spanMs <= CLOCK_LADDER_MAX_SPAN_MS) {
    const lengthMs = chooseUsageTimeStepMs({ spanMs, plotWidth: width });
    return {
      kind: "time",
      lengthMs,
      spans: buildUsageTimeStepSpans({
        axis: input.axis,
        durationMs: lengthMs,
        offsetAt: input.offsetAt,
      }),
    };
  }
  /** The width one step of this length would paint at. */
  const roomFor = (stepMs: number): number => (width * stepMs) / spanMs;
  if (roomFor(USAGE_SESSION_LENGTH_MS) >= USAGE_STEP_MIN_WIDTH) return sessionGrid(input);
  if (roomFor(WEEK_MS) >= USAGE_STEP_MIN_WIDTH) return weekGrid(input);
  return {
    kind: "month",
    lengthMs: MONTH_NOMINAL_MS,
    spans: calendarSpans(input.axis, "month", input.offsetAt),
  };
}

export interface UsageGridInput {
  axis: UsageStepAxis;
  /** The plot's own width, in chart units (one SVG unit per CSS pixel). */
  plotWidth: number;
  /** The payload's zone, as the offset in force at an instant. */
  offsetAt: ZoneOffset;
  /** What one step of this plot stands for; absent means a free range. */
  rule?: UsageWindowStepRule;
  /** The card's own five-hour window series, when it has one. */
  sessions?: UsageStepSource;
  /** The card's own weekly window series, when it has one. */
  weeks?: UsageStepSource;
}

/**
 * The grid one plot steps by. A window of its own kind keeps that kind's step at
 * every width; a free range steps by the finest of session, week and month that
 * gets its room, and by the clock up to a day of axis.
 */
export function buildUsageChartGrid(input: UsageGridInput): UsageTimeStepGrid {
  switch (input.rule ?? "adaptive") {
    case "reading":
      // Every stored reading is a step of its own, and only the geometry holds
      // them: a single-sample reading is zero milliseconds wide, so no grid of
      // buckets could ever name it.
      return { kind: "reading", lengthMs: 0, spans: [] };
    case "session":
      return sessionGrid(input);
    case "week":
      return weekGrid(input);
    default:
      return adaptiveGrid(input);
  }
}

/** The quota window a session step names: `5h session`, never a measured duration. */
function sessionNoun(lengthMs: number): string {
  const hours = lengthMs / HOUR_MS;
  return Number.isInteger(hours)
    ? `${hours}h session`
    : `${usageTimeStepLengthText(lengthMs)} session`;
}

/** A bare name for the kinds that need no length: what one mark stands for. */
const STEP_NOUNS: Readonly<Record<"reading" | "week" | "month", string>> = {
  reading: "reading",
  week: "week",
  month: "month",
};

/** `a reading`, `a week`, `5h session`, `6 hours`: what one mark of this kind stands for. */
export function usageStepNoun(kind: UsageStepKind, lengthMs: number): string {
  if (kind === "session") return sessionNoun(lengthMs);
  if (kind === "time") return usageTimeStepLengthText(lengthMs, "long");
  return STEP_NOUNS[kind];
}
