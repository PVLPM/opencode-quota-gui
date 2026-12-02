/**
 * Adaptive clock steps for a usage plot's axis.
 *
 * A range that has no unit of its own — an aggregate, a component, a named
 * budget, a tabulated history — is read by the clock. A quota window is not: it
 * is read per stored reading, per five-hour session or per week, whatever the
 * plot's width (`./usage-step-grid`), and this ladder is only what a free range
 * climbing past a day leaves behind.
 *
 * Such a range is polled irregularly: a few minutes apart while the owner is
 * working, days apart when nothing runs. A dot on every stored reading therefore
 * says nothing about how much time a mark stands for, and on a compressed axis it
 * paints a bead over the line. The plot instead divides its axis into equally
 * long steps and marks one reading per step — the step's last one — so the marks
 * are evenly spaced however irregular the polling was, and the crosshair inspects
 * one step at a time.
 *
 * The step is chosen from the visible span and the plot's own width, so it
 * stays legible when the card narrows (the layout's chart width is the rendered
 * pixel width, one SVG unit per CSS pixel):
 *
 * | visible span | step | steps | why |
 * |---|---|---|---|
 * | ≤ 32 min | 1 min | ≤ 32 | the finest step the ladder offers |
 * | 5 h | 15 min | 20 | 5 min would draw 60 marks on one plot |
 * | 24 h | 1 h | 24 | an hour per mark, the axis' own tick |
 * | 7 d | 6 h | 28 | four steps a day, still one line |
 * | 30 d | 1 d | 30 | a day per mark: 12 h would draw 60 |
 * | 120 d (lifetime) | 7 d | 17 | a week per mark |
 *
 * Three rules produce that table, in this order:
 *
 * 1. `MAX_TIME_STEPS` caps the count: past about 32 marks a compressed axis
 *    spends its marks on spacing instead of on the readings they name.
 * 2. `USAGE_TIME_STEP_MIN_WIDTH` keeps each step at least as wide as a painted
 *    mark plus the line between two marks, so two marks never touch. This is
 *    the rule that bites on a narrow card, where the same count no longer fits
 *    the pixel width.
 * 3. The smallest step that satisfies both wins, so the plot shows as much
 *    detail as those two limits allow instead of a fixed density.
 *
 * Steps are aligned to the chart's own time zone: sub-day steps start on
 * multiples of their length from that zone's local midnight, and a one-day step
 * starts at local midnight. A DST-shortened day therefore keeps a midnight
 * boundary, keeps the stated length for every full step, and shows its real
 * length in the step's label instead of pretending the day is 24 hours.
 *
 * The Usage plot uses this ladder for up to a day of a free range's axis. Past
 * that the range climbs to the five-hour session, the week or the month of
 * `./usage-step-grid`, and a quota window never comes here at all: its own kind
 * decides its step.
 *
 * Nothing here reads the clock: every value is derived from the axis the caller
 * passes, so the same axis always yields the same grid.
 */
import { nextZonedUnitStart, startOfZonedUnit } from "../contracts/time-zone";
import { formatClock, formatDay } from "./format";

export interface UsageTimeStepSpan {
  startMs: number;
  endMs: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * The step ladder, coarsest last. Every rung up to a day divides a local day
 * evenly, which is what lets a sub-day step start on local clock boundaries;
 * the rungs above a day are whole local days.
 */
export const USAGE_TIME_STEP_LADDER_MS: readonly number[] = [
  MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
  HOUR_MS,
  3 * HOUR_MS,
  6 * HOUR_MS,
  12 * HOUR_MS,
  DAY_MS,
  2 * DAY_MS,
  7 * DAY_MS,
  14 * DAY_MS,
  30 * DAY_MS,
];

/** Marks per plot above which the steps spend the axis on spacing, not readings. */
const MAX_TIME_STEPS = 32;

/**
 * The narrowest a step may be drawn, in chart units: a painted mark spans
 * `2 * USAGE_MEASUREMENT_DOT_RADIUS + 1` units and the line has to stay visible
 * between two of them, so a step that could not leave that room is too fine for
 * the plot. Chart units are the plot's own pixels, because the layout renders
 * one SVG unit per CSS pixel.
 */
export const USAGE_TIME_STEP_MIN_WIDTH = 8;

/**
 * The step this axis is drawn with: the smallest ladder rung that keeps the
 * marks sparse enough to separate and few enough to read. A span or plot width
 * that no rung satisfies falls back to the coarsest rung, which is the most a
 * plot can show rather than an unbounded number of marks.
 */
export function chooseUsageTimeStepMs(input: { spanMs: number; plotWidth: number }): number {
  const coarsest = USAGE_TIME_STEP_LADDER_MS[USAGE_TIME_STEP_LADDER_MS.length - 1] as number;
  const { spanMs, plotWidth } = input;
  if (!(spanMs > 0)) return coarsest;
  const widthKnown = Number.isFinite(plotWidth) && plotWidth > 0;
  for (const durationMs of USAGE_TIME_STEP_LADDER_MS) {
    if (spanMs / durationMs > MAX_TIME_STEPS) continue;
    if (widthKnown && (plotWidth * durationMs) / spanMs < USAGE_TIME_STEP_MIN_WIDTH) continue;
    return durationMs;
  }
  return coarsest;
}

/**
 * The boundary instants strictly inside the axis, ascending. Each one starts a
 * step; the axis start and end are boundaries of their own, so the first and
 * last step may be shorter than the step length when the requested range does
 * not fall on one.
 */
function stepBoundaries(input: {
  axis: { startMs: number; endMs: number };
  durationMs: number;
  timeZone: string;
}): number[] {
  const { axis, durationMs, timeZone } = input;
  const boundaries: number[] = [];
  const keep = (ms: number): void => {
    if (ms > axis.startMs && ms < axis.endMs) boundaries.push(ms);
  };
  if (durationMs >= DAY_MS) {
    // Whole local days: a day step is exactly one calendar day on both sides of
    // a DST change, and a multi-day step counts local midnights from the anchor
    // the axis start falls in.
    let cursor = startOfZonedUnit(axis.startMs, "day", timeZone);
    if (durationMs === DAY_MS) {
      while (cursor < axis.endMs) {
        cursor = nextZonedUnitStart(cursor, "day", timeZone);
        keep(cursor);
      }
      return boundaries;
    }
    while (cursor < axis.endMs) {
      cursor += durationMs;
      keep(cursor);
    }
    return boundaries;
  }
  // Sub-day: each local day is divided from its own midnight. A day that DST
  // shortened to 23 hours keeps a midnight boundary and pays for it with one
  // shorter step, so no step is ever stretched or mislabelled.
  let dayStart = startOfZonedUnit(axis.startMs, "day", timeZone);
  for (let guard = 0; guard <= MAX_TIME_STEPS + 2; guard += 1) {
    const dayEnd = nextZonedUnitStart(dayStart, "day", timeZone);
    for (let ms = dayStart + durationMs; ms < dayEnd; ms += durationMs) keep(ms);
    keep(dayEnd);
    if (dayEnd >= axis.endMs) break;
    dayStart = dayEnd;
  }
  return boundaries;
}

/**
 * The axis divided into steps, ascending and covering it exactly. Adjacent
 * spans share their boundary instant: a span is `[startMs, endMs)`, so one
 * instant belongs to one step and no reading is ever counted twice.
 */
export function buildUsageTimeStepSpans(input: {
  axis: { startMs: number; endMs: number };
  durationMs: number;
  timeZone: string;
}): UsageTimeStepSpan[] {
  const { axis, durationMs } = input;
  if (!(axis.endMs > axis.startMs) || !(durationMs > 0)) return [];
  const starts = [axis.startMs, ...stepBoundaries(input)];
  return starts.map((startMs, index) => ({ startMs, endMs: starts[index + 1] ?? axis.endMs }));
}

/**
 * How long a step lasts, in the short form a tooltip uses: `15 min`, `6 h`,
 * `1 day`. The long form is for a screen-reader sentence, where `h` is a letter
 * rather than an abbreviation a reader would expand.
 */
export function usageTimeStepLengthText(
  durationMs: number,
  style: "short" | "long" = "short",
): string {
  const minutes = Math.max(0, Math.round(durationMs / MINUTE_MS));
  if (minutes < 60) {
    if (style === "long") return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    return `${minutes} min`;
  }
  const hours = Math.round(durationMs / HOUR_MS);
  if (hours < 24) {
    if (style === "long") return `${hours} ${hours === 1 ? "hour" : "hours"}`;
    return `${hours} h`;
  }
  const days = Math.round(durationMs / DAY_MS);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/**
 * The step named once, in one line: `1 Dec 18:00 · 6 h`, or `1 Dec · 1 day`
 * when the step is a whole local day and its midnight needs no clock. A step
 * that covers several local days names the first and last of them. Naming the
 * start plus the length keeps a step that crosses midnight readable without
 * repeating the date, and it states the step's real length, which a
 * DST-shortened day does not share with the step length.
 */
export function usageTimeStepSpanText(
  span: UsageTimeStepSpan,
  timeZone: string,
  style: "short" | "long" = "short",
): string {
  const lengthMs = Math.max(0, span.endMs - span.startMs);
  const length = usageTimeStepLengthText(lengthMs, style);
  const separator = style === "long" ? ", " : " · ";
  const startDay = formatDay(span.startMs, timeZone);
  if (lengthMs < DAY_MS) {
    return `${startDay} ${formatClock(span.startMs, timeZone)}${separator}${length}`;
  }
  const lastDay = formatDay(Math.max(span.startMs, span.endMs - 1), timeZone);
  return `${startDay === lastDay ? startDay : `${startDay}–${lastDay}`}${separator}${length}`;
}
