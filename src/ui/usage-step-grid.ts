/**
 * Step grids for one usage plot: a clock step on a short window, then one
 * five-hour session, one week, or one calendar month on a long one.
 *
 * A quota window is polled irregularly and a history axis can run for years, so
 * the step grows with the axis. The ladder picks the finest unit that still
 * leaves room to paint a mark at this plot's width, in the plot's own pixels
 * (chart units):
 *
 * | visible span | step | where the edges come from |
 * |---|---|---|
 * | ≤ 1 day | 15 min … 1 h | clock steps, `./usage-time-step` |
 * | room for a 5 h step | one 5h session | the card's own 5h window |
 * | room for a week | one week | the card's own weekly window, else Monday 00:00 local |
 * | otherwise | one calendar month | local month starts |
 *
 * "Room" is `USAGE_STEP_MIN_WIDTH`: twice the painted mark, so a step always
 * leaves its dot, the line through it and a visible gap between two dots. At the
 * shipped 850-unit plot that means a week of axis steps by session (25 units a
 * step), a month by week (192), a year by week (16) and two years by month (35).
 * The choice is a pure function of the axis span, the plot width and the windows
 * the card reports, so the same payload always yields the same grid.
 *
 * A five-hour step is copied from the card's own recorded windows rather than
 * counted from the clock, because that is the unit the owner works in: an epoch
 * opens on the first reading of the run or on a proven reset, and closes at the
 * provider's reset instant, five hours after it opened, or where the next epoch
 * starts — whichever comes first. The card's weekly window is read the same way
 * in weeks. A stretch with no session keeps no step, so the long plot marks only
 * the sessions that actually ran instead of inventing one. Where a card reports
 * no such window, the step falls back to the calendar: weeks open Monday 00:00
 * and months on their first day, both in the chart's own zone, so a DST change
 * never moves a boundary off local midnight.
 *
 * A window whose axis is at most a day keeps the clock steps of
 * `./usage-time-step` even where the card reports sessions: a 5h plot is read in
 * quarter hours, not in sessions of itself, and a daily plot in hours.
 *
 * Nothing here reads the clock or a display label: a five-hour row is the
 * provider's own `five_hour` row key and a weekly row is its `week`/`weekly` key,
 * and every span comes from stored readings and the axis the caller passes.
 */
import { nextZonedUnitStart, startOfZonedUnit } from "../contracts/time-zone";
import type { UsagePoint, UsageWindowSeries } from "../contracts/usage";
import { formatClock, formatDay, formatMonth } from "./format";
import { USAGE_MARK_PAINT_WIDTH } from "./usage-mark";
import {
  buildUsageTimeStepSpans,
  chooseUsageTimeStepMs,
  type UsageTimeStepSpan,
  usageTimeStepLengthText,
  usageTimeStepSpanText,
} from "./usage-time-step";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The five-hour quota window one session spans. */
export const USAGE_SESSION_LENGTH_MS = 5 * HOUR_MS;

/** A calendar week, Monday 00:00 to the next Monday. */
const WEEK_STEP_MS = 7 * DAY_MS;

/** The nominal month a calendar-month step is drawn and labelled by. */
const MONTH_STEP_MS = 30 * DAY_MS;

/** Above this axis a plot steps by session, week or month instead of by clock. */
const CLOCK_STEP_MAX_SPAN_MS = DAY_MS;

/**
 * The room one step needs before the ladder draws that step: twice the painted
 * mark, so two marks always keep a gap of their own width between them. Chart
 * units are the plot's own pixels.
 */
export const USAGE_STEP_MIN_WIDTH = USAGE_MARK_PAINT_WIDTH * 2;

/**
 * The plot width assumed before the card has measured itself. It is the width the
 * layout gives a full-width window chart on a desktop window, so the ladder a
 * first paint picks is the one the measured chart keeps.
 */
const ASSUMED_PLOT_WIDTH = 850;

/** One step of a long axis may cover a month, so a decade still terminates. */
const MAX_CALENDAR_STEPS = 2_000;

/**
 * What one step of a plot is. `session` means one five-hour quota window,
 * `week` one calendar week or one recorded weekly epoch, `month` one calendar
 * month, and `time` a clock step below a day.
 */
export type UsageStepKind = "time" | "session" | "week" | "month";

export interface UsageTimeStepGrid {
  kind: UsageStepKind;
  /** The step length the grid is drawn with, for the step's own label. */
  lengthMs: number;
  /** Ascending, non-overlapping; a reading outside every span has no step. */
  spans: UsageTimeStepSpan[];
}

/**
 * The row-key suffix that names the five-hour quota window, whether the key is
 * the bare window (`five_hour`, as stored series and fixtures carry it), a typed
 * window (`window:five_hour`) or a named bucket a provider reports
 * (`named:<bucket> five_hour`). A display label never decides this.
 */
const FIVE_HOUR_ROW_KEY = /(?:^|:|\s)five_hour$/u;

/** The same for the weekly window: `week`, `weekly`, `window:week`. */
const WEEKLY_ROW_KEY = /(?:^|:|\s)(?:week|weekly)$/u;

/** Whether a row key names a five-hour window. */
export function isFiveHourSessionRow(rowId: string): boolean {
  return FIVE_HOUR_ROW_KEY.test(rowId);
}

/** Whether a row key names a weekly window. */
export function isWeeklyWindowRow(rowId: string): boolean {
  return WEEKLY_ROW_KEY.test(rowId);
}

/**
 * One step per epoch the series recorded, clipped to `axis`, each at most `capMs`
 * long.
 *
 * An epoch opens where an epoch opens: on the first reading of the series, or
 * where a boundary between two readings proves a reset — at the boundary's own
 * instant when the provider fixed it, otherwise at the reading that follows. It
 * closes at the earliest of the epoch's own reset instant (the last reading of
 * the epoch carries the provider's reset for its cycle), `capMs` after it opened,
 * the next epoch's start, and the axis end. Steps therefore never overlap, and
 * the idle stretch between two of them is covered by none.
 */
function epochSpans(input: {
  source: Pick<UsageWindowSeries, "points" | "links">;
  axis: { startMs: number; endMs: number };
  capMs: number;
}): UsageTimeStepSpan[] {
  const { source, axis, capMs } = input;
  const { points, links } = source;
  const spans: UsageTimeStepSpan[] = [];
  const epochStarts: { index: number; startMs: number }[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index] as UsagePoint;
    if (index === 0) {
      epochStarts.push({ index, startMs: point.startMs });
      continue;
    }
    const boundary = links[index - 1];
    if (boundary?.kind !== "boundary") continue;
    epochStarts.push({ index, startMs: boundary.atMs ?? point.startMs });
  }
  epochStarts.forEach((epoch, position) => {
    const last = points[epoch.index] as UsagePoint;
    const next = epochStarts[position + 1];
    const providerReset =
      last.resetAtMs !== undefined && last.resetAtMs > epoch.startMs ? last.resetAtMs : undefined;
    const endMs = Math.min(
      epoch.startMs + capMs,
      providerReset ?? Number.POSITIVE_INFINITY,
      next?.startMs ?? Number.POSITIVE_INFINITY,
      axis.endMs,
    );
    if (endMs <= Math.max(epoch.startMs, axis.startMs)) return;
    spans.push({ startMs: Math.max(epoch.startMs, axis.startMs), endMs });
  });
  return spans;
}

/** The five-hour sessions a sibling window recorded, clipped to `axis`. */
export function usageSessionSpans(input: {
  source: Pick<UsageWindowSeries, "points" | "links">;
  axis: { startMs: number; endMs: number };
}): UsageTimeStepSpan[] {
  return epochSpans({ ...input, capMs: USAGE_SESSION_LENGTH_MS });
}

/** The weekly epochs a sibling window recorded, clipped to `axis`. */
export function usageWeekSpans(input: {
  source: Pick<UsageWindowSeries, "points" | "links">;
  axis: { startMs: number; endMs: number };
}): UsageTimeStepSpan[] {
  return epochSpans({ ...input, capMs: WEEK_STEP_MS });
}

/** Calendar weeks (Monday first) or months, in the chart's own zone. */
function calendarSpans(
  axis: { startMs: number; endMs: number },
  unit: "week" | "month",
  timeZone: string,
): UsageTimeStepSpan[] {
  if (!(axis.endMs > axis.startMs)) return [];
  const spans: UsageTimeStepSpan[] = [];
  let cursor = startOfZonedUnit(axis.startMs, unit, timeZone);
  for (let guard = 0; guard <= MAX_CALENDAR_STEPS && cursor < axis.endMs; guard += 1) {
    const next = nextZonedUnitStart(cursor, unit, timeZone);
    spans.push({ startMs: Math.max(cursor, axis.startMs), endMs: Math.min(next, axis.endMs) });
    cursor = next;
  }
  return spans;
}

/**
 * The grid one plot steps by: clock steps up to a day of axis, then the finest
 * of session, week and month that gets its room at this width. A card whose
 * five-hour or weekly window recorded nothing in this range steps by the calendar
 * instead of losing every mark.
 */
export function buildUsageChartGrid(input: {
  axis: { startMs: number; endMs: number };
  plotWidth: number;
  timeZone: string;
  /**
   * The row is itself a five-hour window: it keeps clock steps even where a
   * long requested range gives it a long axis, because its own quarters of an
   * hour are the detail it exists to show.
   */
  clockOnly?: boolean;
  /** The card's own five-hour window series, when it has one. */
  sessions?: Pick<UsageWindowSeries, "points" | "links"> | undefined;
  /** The card's own weekly window series, when it has one. */
  weeks?: Pick<UsageWindowSeries, "points" | "links"> | undefined;
}): UsageTimeStepGrid {
  const { axis, timeZone } = input;
  const spanMs = axis.endMs - axis.startMs;
  const width =
    Number.isFinite(input.plotWidth) && input.plotWidth > 0 ? input.plotWidth : ASSUMED_PLOT_WIDTH;
  if (input.clockOnly === true || spanMs <= CLOCK_STEP_MAX_SPAN_MS) {
    const lengthMs = chooseUsageTimeStepMs({ spanMs, plotWidth: width });
    return {
      kind: "time",
      lengthMs,
      spans: buildUsageTimeStepSpans({ axis, durationMs: lengthMs, timeZone }),
    };
  }
  /** The width one step of this length would paint at. */
  const roomFor = (stepMs: number): number => (width * stepMs) / spanMs;

  if (roomFor(USAGE_SESSION_LENGTH_MS) >= USAGE_STEP_MIN_WIDTH) {
    const recorded =
      input.sessions === undefined ? [] : usageSessionSpans({ source: input.sessions, axis });
    return {
      kind: "session",
      lengthMs: USAGE_SESSION_LENGTH_MS,
      spans:
        recorded.length > 0
          ? recorded
          : buildUsageTimeStepSpans({
              axis,
              durationMs: USAGE_SESSION_LENGTH_MS,
              timeZone,
            }),
    };
  }
  if (roomFor(WEEK_STEP_MS) >= USAGE_STEP_MIN_WIDTH) {
    const recorded = input.weeks === undefined ? [] : usageWeekSpans({ source: input.weeks, axis });
    return {
      kind: "week",
      lengthMs: WEEK_STEP_MS,
      spans: recorded.length > 0 ? recorded : calendarSpans(axis, "week", timeZone),
    };
  }
  return {
    kind: "month",
    lengthMs: MONTH_STEP_MS,
    spans: calendarSpans(axis, "month", timeZone),
  };
}

/** `5h session`: the window a session step names, never a measured duration. */
export function usageSessionLabel(lengthMs: number): string {
  const hours = lengthMs / HOUR_MS;
  return Number.isInteger(hours)
    ? `${hours}h session`
    : `${usageTimeStepLengthText(lengthMs)} session`;
}

/**
 * The session's own span, exactly as stored: `1 Dec 09:00–14:00`. The clocks
 * carry the real length of a session that ended early, so the label above can
 * keep naming the window without claiming a duration this one did not have.
 */
export function usageSessionSpanText(span: UsageTimeStepSpan, timeZone: string): string {
  const startDay = formatDay(span.startMs, timeZone);
  const endDay = formatDay(span.endMs, timeZone);
  const prefix = startDay === endDay ? "" : `${endDay} `;
  return `${startDay} ${formatClock(span.startMs, timeZone)}–${prefix}${formatClock(span.endMs, timeZone)}`;
}

/**
 * A week's days, as the axis labels them: `1–7 Dec` while the week stays inside
 * one month, `29 Nov–5 Dec` when it crosses into the next. The half-open end is
 * the last day the week actually includes.
 */
export function usageWeekSpanText(span: UsageTimeStepSpan, timeZone: string): string {
  const startDay = formatDay(span.startMs, timeZone);
  const endDay = formatDay(Math.max(span.startMs, span.endMs - 1), timeZone);
  const at = startDay.indexOf(" ");
  const startMonth = at < 0 ? startDay : startDay.slice(at + 1);
  const endAt = endDay.indexOf(" ");
  const endMonth = endAt < 0 ? endDay : endDay.slice(endAt + 1);
  return startMonth === endMonth ? `${startDay.slice(0, at)}–${endDay}` : `${startDay}–${endDay}`;
}

/** The calendar month a month step stands for: `Dec 2026`. */
export function usageMonthSpanText(span: UsageTimeStepSpan, timeZone: string): string {
  return formatMonth(span.startMs, timeZone);
}

/**
 * How one step is named in the tooltip, in one line: `5h session · 1 Dec
 * 05:00–10:00`, `Week · 1–7 Dec`, `Month · Dec 2026`, or the clock step's own
 * `1 Dec 18:00 · 6 h`. The long form is the screen-reader sentence, where `·` is
 * not punctuation a reader would hear.
 */
export function usageStepText(
  kind: UsageStepKind,
  span: UsageTimeStepSpan,
  timeZone: string,
  lengthMs: number,
  style: "short" | "long" = "short",
): string {
  const separator = style === "long" ? ", " : " · ";
  if (kind === "session") {
    return `${usageSessionLabel(lengthMs)}${separator}${usageSessionSpanText(span, timeZone)}`;
  }
  if (kind === "week") return `Week${separator}${usageWeekSpanText(span, timeZone)}`;
  if (kind === "month") return `Month${separator}${usageMonthSpanText(span, timeZone)}`;
  return usageTimeStepSpanText(span, timeZone, style);
}

/** `5h session`, `a week`, `a month`: what one dot of this plot stands for. */
export function usageStepNoun(kind: UsageStepKind, lengthMs: number): string {
  if (kind === "session") return usageSessionLabel(lengthMs);
  if (kind === "week") return "week";
  if (kind === "month") return "month";
  return usageTimeStepLengthText(lengthMs, "long");
}
