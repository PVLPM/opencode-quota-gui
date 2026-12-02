/**
 * Step grids for one usage plot: what one dot, one hover stop and one keyboard
 * stop stands for, decided by the window the plot belongs to.
 *
 * | the window | one step | where the edges come from |
 * |---|---|---|
 * | a quota window of a day or less — `five_hour`, `hour`, `day` | one stored reading | the readings themselves |
 * | a weekly window — `week`, `weekly` | one five-hour session | the card's own 5h window, else fixed 5h steps from local midnight |
 * | a monthly window — `month` | one week | the card's own weekly window, else calendar weeks from Monday 00:00 local |
 * | any other row — `aggregate`, `component`, `named`, `year`, … | the width ladder, below | sessions, weeks or months, whichever still gets its room |
 *
 * The window decides, because the window is the unit the owner reads in. A plot
 * of a five-hour window is read per poll: the readings arrive minutes apart, they
 * are the detail that plot exists to show, and nothing is averaged out. A weekly
 * plot is read in the five-hour sessions that actually ran; a monthly one in its
 * weeks. None of those three escalates as the card narrows: a narrower plot
 * paints fewer marks (`./usage-chart-geometry` keeps every step reachable
 * regardless), but a week never becomes a month.
 *
 * Only a row that is not a single quota window — an aggregate, a component, a
 * named budget, a year — keeps the width-driven ladder, because such a row has no
 * unit of its own to be read in. There the step is the finest of one five-hour
 * session, one week and one calendar month that still leaves room to paint a mark
 * at this plot's width, in the plot's own pixels (chart units):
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
 * There the choice is a pure function of the axis span, the plot width and the
 * windows the card reports, so the same payload always yields the same grid.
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
 * Nothing here reads the clock or a display label: a window is its own
 * `AccountingMetric` — the provider's typed semantic identity — and, where a
 * payload carries none, its provider-owned row key. Its span is exactly one of
 * those; a label never decides it.
 */
import type { AccountingMetric } from "../contracts/dashboard";
import { rowFieldKey } from "../contracts/identity";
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
 * What one step of a plot is. `reading` means one stored polling reading — the
 * step of a window of a day or less — `session` one five-hour quota window,
 * `week` one calendar week or one recorded weekly epoch, `month` one calendar
 * month, and `time` a clock step of the width ladder.
 */
export type UsageStepKind = "time" | "reading" | "session" | "week" | "month";

export interface UsageTimeStepGrid {
  kind: UsageStepKind;
  /**
   * The step length the grid is drawn with, for the step's own label. A reading
   * grid has none (`0`): its steps are as long as the readings they are.
   */
  lengthMs: number;
  /**
   * Ascending, non-overlapping; a reading outside every span has no step. Empty
   * for a reading grid, whose steps are the stored readings themselves and whose
   * bounds only `./usage-chart-geometry` holds.
   */
  spans: UsageTimeStepSpan[];
}

/**
 * What a row is, in the units a Usage plot is read in. `five_hour` and `short`
 * (any other quota window of a day or less) are read per reading, `week` in
 * five-hour sessions, `month` in weeks, and `open` — a row that is not one quota
 * window at all — by the width ladder.
 */
export type UsageWindowKind = "five_hour" | "short" | "week" | "month" | "open";

/**
 * How one plot of that window is stepped. `reading` gives every stored reading
 * its own step, `session` and `week` step in the card's own recorded epochs, and
 * `adaptive` is the width-driven ladder of a free range.
 */
export type UsageWindowStepRule = "reading" | "session" | "week" | "adaptive";

/**
 * The row-key suffixes that name a quota window, whichever prefix the key
 * carries: the bare key (`five_hour`, as stored series and fixtures hold it), a
 * typed window (`window:five_hour`), or a provider's named bucket whose name ends
 * that way (`named:Fable weekly`). A display label never decides this.
 */
const FIVE_HOUR_ROW_KEY = /(?:^|:|\s)five_hour$/u;
const SUB_DAY_ROW_KEY = /(?:^|:|\s)(?:hour|day)$/u;
const WEEKLY_ROW_KEY = /(?:^|:|\s)(?:week|weekly)$/u;
const MONTHLY_ROW_KEY = /(?:^|:|\s)month$/u;

/** The kind a provider's typed window names, when it names a quota window. */
function kindFromMetric(metric: AccountingMetric | undefined): UsageWindowKind | undefined {
  if (metric?.kind !== "window") return undefined;
  switch (metric.window) {
    case "five_hour":
      return "five_hour";
    case "hour":
    case "day":
      return "short";
    case "week":
      return "week";
    case "month":
      return "month";
    default:
      // A rate limit, a year or a modelling window has no length a plot is read
      // in, so its row is a free range.
      return "open";
  }
}

function kindFromRowKey(rowKey: string): UsageWindowKind | undefined {
  if (FIVE_HOUR_ROW_KEY.test(rowKey)) return "five_hour";
  if (WEEKLY_ROW_KEY.test(rowKey)) return "week";
  if (MONTHLY_ROW_KEY.test(rowKey)) return "month";
  if (SUB_DAY_ROW_KEY.test(rowKey)) return "short";
  return undefined;
}

/**
 * The window a series is: its own typed metric first, because that is the
 * provider's semantic identity and survives a rename; then the row key inside its
 * row id (`cardId#rowKey|resultType:kind`), which a series with no parsed metric
 * still carries; and `open` for a row that names no quota window at all.
 */
export function usageWindowKind(
  series: Pick<UsageWindowSeries, "rowId" | "metric">,
): UsageWindowKind {
  return kindFromMetric(series.metric) ?? kindFromRowKey(rowFieldKey(series.rowId)) ?? "open";
}

/** How one plot of this window is stepped: its kind, never its width. */
export function usageWindowStepRule(
  series: Pick<UsageWindowSeries, "rowId" | "metric">,
): UsageWindowStepRule {
  switch (usageWindowKind(series)) {
    case "five_hour":
    case "short":
      return "reading";
    case "week":
      return "session";
    case "month":
      return "week";
    default:
      return "adaptive";
  }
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
 * The grid one plot steps by. A window of its own kind keeps that kind's step at
 * every width; a free range steps by the finest of session, week and month that
 * gets its room, and by the clock up to a day of axis. A card whose five-hour or
 * weekly window recorded nothing in this range steps by the calendar instead of
 * losing every mark.
 */
export function buildUsageChartGrid(input: {
  axis: { startMs: number; endMs: number };
  plotWidth: number;
  timeZone: string;
  /**
   * What one step of this plot stands for, from `usageWindowStepRule`. Absent
   * means a free range: the width ladder decides.
   */
  rule?: UsageWindowStepRule;
  /** The card's own five-hour window series, when it has one. */
  sessions?: Pick<UsageWindowSeries, "points" | "links"> | undefined;
  /** The card's own weekly window series, when it has one. */
  weeks?: Pick<UsageWindowSeries, "points" | "links"> | undefined;
}): UsageTimeStepGrid {
  const { axis, timeZone } = input;
  const spanMs = axis.endMs - axis.startMs;
  const rule = input.rule ?? "adaptive";
  if (rule === "reading") {
    // Every stored reading is a step of its own, and only the geometry holds
    // them: a single-sample reading is zero milliseconds wide, so no grid of
    // buckets could ever name it.
    return { kind: "reading", lengthMs: 0, spans: [] };
  }
  if (rule === "session") {
    return sessionGrid({
      axis,
      timeZone,
      ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
    });
  }
  if (rule === "week") {
    return weekGrid({
      axis,
      timeZone,
      ...(input.weeks === undefined ? {} : { weeks: input.weeks }),
    });
  }
  const width =
    Number.isFinite(input.plotWidth) && input.plotWidth > 0 ? input.plotWidth : ASSUMED_PLOT_WIDTH;
  if (spanMs <= CLOCK_STEP_MAX_SPAN_MS) {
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
    return sessionGrid({
      axis,
      timeZone,
      ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
    });
  }
  if (roomFor(WEEK_STEP_MS) >= USAGE_STEP_MIN_WIDTH) {
    return weekGrid({
      axis,
      timeZone,
      ...(input.weeks === undefined ? {} : { weeks: input.weeks }),
    });
  }
  return {
    kind: "month",
    lengthMs: MONTH_STEP_MS,
    spans: calendarSpans(axis, "month", timeZone),
  };
}

/**
 * One step per five-hour session: the epochs the card's own 5h window recorded,
 * else fixed five-hour steps counted from local midnight so a card without one
 * still reads one session per mark.
 */
function sessionGrid(input: {
  axis: { startMs: number; endMs: number };
  timeZone: string;
  sessions?: Pick<UsageWindowSeries, "points" | "links">;
}): UsageTimeStepGrid {
  const recorded =
    input.sessions === undefined
      ? []
      : usageSessionSpans({ source: input.sessions, axis: input.axis });
  return {
    kind: "session",
    lengthMs: USAGE_SESSION_LENGTH_MS,
    spans:
      recorded.length > 0
        ? recorded
        : buildUsageTimeStepSpans({
            axis: input.axis,
            durationMs: USAGE_SESSION_LENGTH_MS,
            timeZone: input.timeZone,
          }),
  };
}

/**
 * One step per week: the epochs the card's own weekly window recorded, else the
 * calendar's weeks, which open Monday 00:00 in the chart's own zone.
 */
function weekGrid(input: {
  axis: { startMs: number; endMs: number };
  timeZone: string;
  weeks?: Pick<UsageWindowSeries, "points" | "links">;
}): UsageTimeStepGrid {
  const recorded =
    input.weeks === undefined ? [] : usageWeekSpans({ source: input.weeks, axis: input.axis });
  return {
    kind: "week",
    lengthMs: WEEK_STEP_MS,
    spans: recorded.length > 0 ? recorded : calendarSpans(input.axis, "week", input.timeZone),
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
 * A span of time named by its own clocks: `1 Dec 09:00–14:00`, naming the day it
 * ends on when it crosses midnight, and `1 Dec 10:00` for a span that never moved.
 *
 * The clocks carry what a step really covers. A session that ended early prints
 * the hours it ran, so the label above can keep naming its window without claiming
 * a duration this one did not have; a single reading prints the instant it was
 * polled, because a reading is not a bucket of time.
 */
export function usageClockSpanText(span: UsageTimeStepSpan, timeZone: string): string {
  const startDay = formatDay(span.startMs, timeZone);
  const start = `${startDay} ${formatClock(span.startMs, timeZone)}`;
  if (span.endMs <= span.startMs) return start;
  const endDay = formatDay(span.endMs, timeZone);
  const prefix = startDay === endDay ? "" : `${endDay} `;
  return `${start}–${prefix}${formatClock(span.endMs, timeZone)}`;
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
 * 05:00–10:00`, `Week · 1–7 Dec`, `Month · Dec 2026`, the clock step's own
 * `1 Dec 18:00 · 6 h`, or a single reading's own `1 Dec 10:00`. The long form is
 * the screen-reader sentence, where `·` is not punctuation a reader would hear.
 */
export function usageStepText(
  kind: UsageStepKind,
  span: UsageTimeStepSpan,
  timeZone: string,
  lengthMs: number,
  style: "short" | "long" = "short",
): string {
  const separator = style === "long" ? ", " : " · ";
  if (kind === "reading") return usageClockSpanText(span, timeZone);
  if (kind === "session") {
    return `${usageSessionLabel(lengthMs)}${separator}${usageClockSpanText(span, timeZone)}`;
  }
  if (kind === "week") return `Week${separator}${usageWeekSpanText(span, timeZone)}`;
  if (kind === "month") return `Month${separator}${usageMonthSpanText(span, timeZone)}`;
  return usageTimeStepSpanText(span, timeZone, style);
}

/** `5h session`, `a week`, `a month`, `a reading`: what one dot stands for. */
export function usageStepNoun(kind: UsageStepKind, lengthMs: number): string {
  if (kind === "reading") return "reading";
  if (kind === "session") return usageSessionLabel(lengthMs);
  if (kind === "week") return "week";
  if (kind === "month") return "month";
  return usageTimeStepLengthText(lengthMs, "long");
}
