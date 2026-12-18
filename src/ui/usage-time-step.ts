/**
 * Adaptive clock steps for a usage plot's axis, placed in the payload's zone.
 *
 * The ladder itself — which step a span and a width deserve, and how a step's
 * length is named — lives in `src/ui/usage-time-step-ladder.ts`, because the
 * Psychoscript window needs it and this module also asks
 * `src/contracts/time-zone.ts` for a local day's start, which is `Intl` at
 * runtime. Everything below is that half's other side: where the boundaries fall.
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
import { type UsageTimeStepSpan, usageTimeStepLengthText } from "./usage-time-step-ladder";

export {
  chooseUsageTimeStepMs,
  USAGE_TIME_STEP_LADDER_MS,
  USAGE_TIME_STEP_MIN_WIDTH,
  type UsageTimeStepSpan,
  usageTimeStepLengthText,
} from "./usage-time-step-ladder";

/** Marks per plot above which the steps spend the axis on spacing, not readings. */
const MAX_TIME_STEPS = 32;

const DAY_MS = 24 * 60 * 60_000;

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
