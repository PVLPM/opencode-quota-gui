/**
 * Step grids for one usage plot: a clock step on a short window, one five-hour
 * session on a long one.
 *
 * A five-hour quota window is the unit the owner works in, so a weekly or
 * monthly plot steps by that window rather than by an arbitrary bucket: each
 * mark is one 5h session, and the marks line up with the sessions a reader
 * already sees on the 5h plot of the same card.
 *
 * Where the card reports a five-hour window, its own recorded windows are the
 * step edges — an epoch opens on the first reading of the run or on a proven
 * reset, and it closes at the provider's reset instant, five hours after it
 * opened, or where the next epoch starts, whichever comes first. A stretch with
 * no session (the app was simply not running) therefore has no step, and the
 * long plot marks only the sessions that actually happened. Where the card has
 * no five-hour window (a Mistral budget, a named monthly allowance), the plot
 * falls back to fixed five-hour steps counted from local midnight in the
 * chart's zone, so it still reads as one session per mark.
 *
 * A window whose axis is at most a day keeps the clock steps of
 * `./usage-time-step`: a 5h plot is read in quarter hours, not in sessions of
 * itself, and a daily plot in hours. The whole table, then:
 *
 * | visible span | step | steps |
 * |---|---|---|
 * | 5 h | 15 min, on the clock | 20 |
 * | 24 h | 1 h, on the clock | 24 |
 * | 7 d | one 5h session | as many as ran |
 * | 30 d, or longer | one 5h session | as many as ran |
 *
 * The session rungs are counted in sessions, not in marks: a week of continuous
 * polling holds 34 of them, so the marks that fit are what the plot can separate
 * (see the mark spacing in `./usage-chart-geometry`), and a month holds more
 * sessions than a chart can draw as separate marks at all.
 *
 * Nothing here reads a display label or the clock: a five-hour row is the
 * provider's own `five_hour` row key, and every span comes from stored readings
 * and the axis the caller passes.
 */
import type { UsagePoint, UsageWindowSeries } from "../contracts/usage";
import { formatClock, formatDay } from "./format";
import {
  buildUsageTimeStepSpans,
  chooseUsageTimeStepMs,
  type UsageTimeStepSpan,
  usageTimeStepLengthText,
} from "./usage-time-step";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The five-hour quota window one session spans. */
export const USAGE_SESSION_LENGTH_MS = 5 * HOUR_MS;

/** Above this axis a plot may step by session instead of by clock. */
const CLOCK_STEP_MAX_SPAN_MS = DAY_MS;

/**
 * What one step of a plot is, and how long the step it names lasts. `session`
 * means one five-hour quota window, which is copied from the card's own 5h
 * readings when they exist and counted from local midnight when they do not.
 */
export interface UsageTimeStepGrid {
  kind: "time" | "session";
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

/** Whether a row key names a five-hour window. */
export function isFiveHourSessionRow(rowId: string): boolean {
  return FIVE_HOUR_ROW_KEY.test(rowId);
}

/**
 * The five-hour sessions a sibling window recorded, clipped to `axis`.
 *
 * A session opens where an epoch opens: on the first reading of the series, or
 * where a boundary between two readings proves a reset — at the boundary's own
 * instant when the provider fixed it, otherwise at the reading that follows.
 * It closes at the earliest of the epoch's own reset instant (the last reading
 * of the epoch carries the provider's reset for its cycle), five hours after it
 * opened, the next epoch's start, and the axis end. Sessions therefore never
 * overlap, and the idle stretch between two of them is covered by none.
 */
export function usageSessionSpans(input: {
  source: Pick<UsageWindowSeries, "points" | "links">;
  axis: { startMs: number; endMs: number };
}): UsageTimeStepSpan[] {
  const { source, axis } = input;
  const { points, links } = source;
  const sessions: UsageTimeStepSpan[] = [];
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
      epoch.startMs + USAGE_SESSION_LENGTH_MS,
      providerReset ?? Number.POSITIVE_INFINITY,
      next?.startMs ?? Number.POSITIVE_INFINITY,
      axis.endMs,
    );
    if (endMs <= Math.max(epoch.startMs, axis.startMs)) return;
    sessions.push({ startMs: Math.max(epoch.startMs, axis.startMs), endMs });
  });
  return sessions;
}

/** The fixed five-hour steps of a card that reports no five-hour window. */
function fixedSessionSpans(
  axis: {
    startMs: number;
    endMs: number;
  },
  timeZone: string,
): UsageTimeStepSpan[] {
  return buildUsageTimeStepSpans({ axis, durationMs: USAGE_SESSION_LENGTH_MS, timeZone });
}

/**
 * The grid one plot steps by: clock steps up to a day of axis, then one session
 * per step. A card whose five-hour window recorded nothing in this range steps
 * by the fixed five-hour clock rather than losing every mark.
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
}): UsageTimeStepGrid {
  const { axis } = input;
  const spanMs = axis.endMs - axis.startMs;
  if (input.clockOnly === true || spanMs <= CLOCK_STEP_MAX_SPAN_MS) {
    const lengthMs = chooseUsageTimeStepMs({ spanMs, plotWidth: input.plotWidth });
    return {
      kind: "time",
      lengthMs,
      spans: buildUsageTimeStepSpans({ axis, durationMs: lengthMs, timeZone: input.timeZone }),
    };
  }
  const recorded =
    input.sessions === undefined ? [] : usageSessionSpans({ source: input.sessions, axis });
  return {
    kind: "session",
    lengthMs: USAGE_SESSION_LENGTH_MS,
    spans: recorded.length > 0 ? recorded : fixedSessionSpans(axis, input.timeZone),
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
