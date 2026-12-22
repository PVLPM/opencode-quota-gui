/**
 * Dates for the client that has no `Intl`.
 *
 * The Psychoscript window's VM has no `Intl`, and every locale-aware date call is
 * an `Intl` formatter at runtime, so the v1.4.0 dashboard's date formatters could
 * not run there at all. These produce the same strings the v1.4.0 dashboard did,
 * `en-GB` and 24-hour, in the server host's zone rather than the window's, using
 * only arithmetic over the offset table a payload carries: `ms + offset * 1000`,
 * read as UTC, is the zone's wall clock.
 *
 * Every function takes the `ZoneOffset` seam rather than a zone name, so the
 * caller decides where the offsets come from — a payload's table, or the
 * window's own offset for a server that predates it. Nothing here touches a
 * clock: an instant is formatted as given, never as "now".
 */

import type { UtcOffsetSpan } from "../contracts/dashboard.js";

/** The zone's offset from UTC in seconds at `ms`. */
export type ZoneOffset = (ms: number) => number;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60_000;

/**
 * `en-GB`'s short month names.
 *
 * September is `Sept` here, not `en-US`'s `Sep`: the month names are the one
 * thing this formatter cannot derive from arithmetic, so they are spelled out
 * and pinned by the parity test across all twelve.
 */
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sept",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * The offset in force at `ms`, read from a payload's table.
 *
 * A table can only cover the span the payload dates, so an instant before the
 * first entry takes the first and one after the last takes the last: the nearest
 * entry, which is the closest claim the payload can make. An empty table is the
 * caller's problem — it has no offset to offer — and reads as UTC.
 */
export function offsetFromSpans(spans: readonly UtcOffsetSpan[]): ZoneOffset {
  if (spans.length === 0) return () => 0;
  const first = spans[0]!;
  const last = spans[spans.length - 1]!;
  return (ms) => {
    if (ms < first.fromMs) return first.offsetSeconds;
    if (ms >= last.fromMs) return last.offsetSeconds;
    let low = 0;
    let high = spans.length - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (spans[middle]!.fromMs <= ms) low = middle;
      else high = middle;
    }
    return spans[low]!.offsetSeconds;
  };
}

/**
 * One server's zone read from two payloads' tables, split at an instant.
 *
 * A table can only claim the span its payload dates: `utcOffsetTable`
 * (`../gui/time-zone.ts:120-154`) starts two days before the earliest instant it
 * was given and stops two days past the latest, and `offsetFromSpans` clamps
 * beyond either end. A Usage answer's table covers the axes it plots; a Quota
 * answer from the same host covers the reset instants its rows carry, which is
 * where the Usage chart's runway projection ends. So an instant up to `splitMs`
 * is dated by the first table, and a later one by the second — the same zone,
 * read from whichever payload actually dates it.
 *
 * The second table has a start of its own, which a quota answer polled well after
 * the Usage answer was generated puts past `splitMs`: its opening entry is then
 * that poll minus the build margin, not a reading of the instants before it. An
 * instant after `splitMs` but before that entry is dated by the first table,
 * whose clamp is what this read before a second table existed. Where neither
 * table reaches an instant, the first table's nearest entry remains the closest
 * claim either payload makes.
 *
 * This is a composition of `offsetFromSpans`, not another offset rule: both
 * tables are built by the host from the same zone name, so where both reach an
 * instant they agree.
 */
export function offsetFromSpansBeyond(
  spans: readonly UtcOffsetSpan[],
  beyond: readonly UtcOffsetSpan[],
  splitMs: number,
): ZoneOffset {
  const within = offsetFromSpans(spans);
  const past = offsetFromSpans(beyond);
  const beyondStartMs = beyond[0]?.fromMs;
  return (ms) =>
    beyondStartMs !== undefined && ms > splitMs && ms >= beyondStartMs ? past(ms) : within(ms);
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/**
 * The zone's wall clock at `ms`, as the fields a calendar label is built from.
 *
 * Sub-second milliseconds are dropped, which is what a formatter with second
 * precision does anyway.
 */
function wallClockOf(ms: number, offsetAt: ZoneOffset): WallClock {
  const date = new Date(ms + offsetAt(ms) * 1000);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

/** A calendar instant as a zone's own clock reads it. */
interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** `23/11/2026, 23:05` — the date-and-minute head both timestamp forms share. */
function dateAndMinute(clock: WallClock): string {
  return `${pad(clock.day)}/${pad(clock.month)}/${clock.year}, ${pad(clock.hour)}:${pad(clock.minute)}`;
}

/** `23/11/2026, 23:05:04` — the v1.4.0 `formatTimestamp`. */
export function formatTimestamp(ms: number | undefined, offsetAt: ZoneOffset): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  const clock = wallClockOf(ms, offsetAt);
  return `${dateAndMinute(clock)}:${pad(clock.second)}`;
}

/**
 * `23/11/2026, 23:05` — the v1.4.0 `formatTimestampMinutes`, which is the same
 * date and clock as `formatTimestamp` with the seconds left off.
 */
export function formatTimestampMinutes(ms: number | undefined, offsetAt: ZoneOffset): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  return dateAndMinute(wallClockOf(ms, offsetAt));
}

/** `23/11/2026` — the v1.4.0 `formatDateOnly`. */
export function formatDateOnly(ms: number | undefined, offsetAt: ZoneOffset): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  const clock = wallClockOf(ms, offsetAt);
  return `${pad(clock.day)}/${pad(clock.month)}/${clock.year}`;
}

/** `23:05:04` — the v1.4.0 `formatTimeOnly`. */
export function formatTimeOnly(ms: number | undefined, offsetAt: ZoneOffset): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  const clock = wallClockOf(ms, offsetAt);
  return `${pad(clock.hour)}:${pad(clock.minute)}:${pad(clock.second)}`;
}

/**
 * `23:05` — the v1.4.0 `formatClock`, whose hour and minute are both two digits,
 * so midnight reads `00:00`.
 */
export function formatClock(ms: number, offsetAt: ZoneOffset): string {
  const clock = wallClockOf(ms, offsetAt);
  return `${pad(clock.hour)}:${pad(clock.minute)}`;
}

/** `23 Nov` — the v1.4.0 `formatDay`: a short month, a day with no leading zero. */
export function formatDay(ms: number, offsetAt: ZoneOffset): string {
  const clock = wallClockOf(ms, offsetAt);
  return `${clock.day} ${SHORT_MONTHS[clock.month - 1]}`;
}

/** Bucket ticks follow the bucket unit the server reported (R28–R30). */
export function formatBucketTick(ms: number, unit: "hour" | "day", offsetAt: ZoneOffset): string {
  return unit === "hour" ? formatClock(ms, offsetAt) : formatDay(ms, offsetAt);
}

/**
 * A clock range's own minute formatter.
 *
 * The hour is *not* padded, because v1.4.0's temporal range formatter asked ICU
 * for `hour: "numeric"` while its chart ticks asked for two digits; `9:05–23:04`
 * and `09:05` are both that dashboard's own strings. `1440` is the end of a local
 * day and reads `24:00`, never midnight.
 */
export function formatClockMinute(minute: number): string {
  if (minute === 1440) return "24:00";
  const normalized = ((minute % 1440) + 1440) % 1440;
  return `${Math.floor(normalized / 60)}:${pad(normalized % 60)}`;
}

/** `15:04–23:04`, or `all day` for a window that covers a whole local day. */
export function formatClockRange(startMinute: number, endMinute: number): string {
  if (startMinute === 0 && endMinute === 1440) return "all day";
  return `${formatClockMinute(startMinute)}–${formatClockMinute(endMinute)}`;
}

/* Zoned unit boundaries ----------------------------------------------------- */

/** An hour, a calendar day, a Monday-first week, or a calendar month. */
export type ZonedUnit = "hour" | "day" | "week" | "month";

/** The wall-clock label a unit is anchored on, down to the hour it opens at. */
interface WallLabel {
  year: number;
  month: number;
  day: number;
  hour: number;
}

/** A label written as the calendar fields a `Date` reads back. */
function labelOf(date: Date, hour: number): WallLabel {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour,
  };
}

/** The label a unit opens at, from the wall clock that contains `ms`. */
function wallLabelOf(clock: WallClock, unit: ZonedUnit): WallLabel {
  if (unit === "month") return { year: clock.year, month: clock.month, day: 1, hour: 0 };
  if (unit === "week") {
    // Monday first: a local Sunday belongs to the week that opened six days
    // earlier. The weekday of a calendar date is the same in every zone.
    const weekday = new Date(Date.UTC(clock.year, clock.month - 1, clock.day)).getUTCDay();
    return labelOf(
      new Date(Date.UTC(clock.year, clock.month - 1, clock.day - ((weekday + 6) % 7))),
      0,
    );
  }
  const day = unit === "hour" ? clock.hour : 0;
  return { year: clock.year, month: clock.month, day: clock.day, hour: day };
}

function naiveMsOf(label: WallLabel): number {
  return Date.UTC(label.year, label.month - 1, label.day, label.hour);
}

function labelHoldsAt(clock: WallClock, label: WallLabel): boolean {
  return (
    clock.year === label.year &&
    clock.month === label.month &&
    clock.day === label.day &&
    clock.hour === label.hour &&
    clock.minute === 0 &&
    clock.second === 0
  );
}

/**
 * The offsets the zone has around a wall label.
 *
 * A label resolved from one offset alone lands on the wrong side of a transition,
 * so both sides are gathered: probing a day either side reaches the offset before
 * and after a change, including a 30- or 45-minute shift.
 */
function offsetsAround(naiveMs: number, offsetAt: ZoneOffset): number[] {
  const offsets: number[] = [];
  for (const probe of [naiveMs - DAY_MS, naiveMs, naiveMs + DAY_MS]) {
    const offset = offsetAt(probe);
    if (!offsets.includes(offset)) offsets.push(offset);
  }
  return offsets.sort((left, right) => left - right);
}

/** Every instant whose wall clock reads exactly `label`, ascending. */
function instantsOfLabel(label: WallLabel, offsetAt: ZoneOffset): number[] {
  const naiveMs = naiveMsOf(label);
  const instants: number[] = [];
  for (const offset of offsetsAround(naiveMs, offsetAt)) {
    const instant = naiveMs - offset * 1000;
    if (!labelHoldsAt(wallClockOf(instant, offsetAt), label)) continue;
    if (!instants.includes(instant)) instants.push(instant);
  }
  return instants.sort((left, right) => left - right);
}

/** The earliest instant on a local date; undefined for a date that is skipped whole. */
function firstInstantOfDate(label: WallLabel, offsetAt: ZoneOffset): number | undefined {
  const naiveMs = Date.UTC(label.year, label.month - 1, label.day);
  let first: number | undefined;
  for (const offset of offsetsAround(naiveMs, offsetAt)) {
    const instant = naiveMs - offset * 1000;
    const clock = wallClockOf(instant, offsetAt);
    if (clock.year !== label.year || clock.month !== label.month || clock.day !== label.day) {
      continue;
    }
    if (first === undefined || instant < first) first = instant;
  }
  return first;
}

/**
 * The first instant inside a unit whose exact start never happens.
 *
 * A skipped local midnight opens the day at the transition instead; a skipped
 * hour opens at the first minute that belongs to it.
 */
function firstInstantAfterGap(ms: number, unit: ZonedUnit, offsetAt: ZoneOffset): number {
  const label = wallLabelOf(wallClockOf(ms, offsetAt), unit);
  if (unit !== "hour") return firstInstantOfDate(label, offsetAt) ?? ms;
  const naiveMs = naiveMsOf(label);
  for (let offset = -2 * HOUR_MS; offset <= 2 * HOUR_MS; offset += MINUTE_MS) {
    const clock = wallClockOf(naiveMs + offset, offsetAt);
    if (
      clock.year === label.year &&
      clock.month === label.month &&
      clock.day === label.day &&
      clock.hour === label.hour
    ) {
      return naiveMs + offset;
    }
  }
  return naiveMs;
}

/** The next label of the same unit: one hour, one day, seven days, one month. */
function shiftLabel(label: WallLabel, unit: ZonedUnit): WallLabel {
  const next =
    unit === "hour"
      ? new Date(Date.UTC(label.year, label.month - 1, label.day, label.hour + 1))
      : unit === "month"
        ? new Date(Date.UTC(label.year, label.month, 1))
        : new Date(Date.UTC(label.year, label.month - 1, label.day + (unit === "week" ? 7 : 1)));
  return labelOf(next, unit === "hour" ? next.getUTCHours() : 0);
}

/**
 * The instant the zone's local hour/day/week/month containing `ms` begins.
 *
 * Signature-compatible with `contracts/time-zone`'s own `startOfZonedUnit`, with
 * the zone given as an offset function: a day keeps the earliest instant of its
 * local date, so a repeated midnight cannot split one calendar day in two, and an
 * hour keeps the occurrence that contains `ms`, so the second pass of a repeated
 * hour floors to its own start.
 */
export function startOfZonedUnit(ms: number, unit: ZonedUnit, offsetAt: ZoneOffset): number {
  if (!Number.isFinite(ms)) {
    throw new RangeError("ms must be a finite epoch-millisecond timestamp");
  }
  const instants = instantsOfLabel(wallLabelOf(wallClockOf(ms, offsetAt), unit), offsetAt);
  const before = instants.filter((instant) => instant <= ms);
  if (before.length > 0) {
    return unit === "hour" ? (before[before.length - 1] as number) : (before[0] as number);
  }
  return firstInstantAfterGap(ms, unit, offsetAt);
}

/**
 * The start of the next local hour/day/week/month strictly after `startMs`.
 *
 * For hours, every matching instant of the current wall label is emitted before
 * the label advances, which keeps both passes of a repeated hour. A date whose
 * midnight is skipped still starts at its first real instant; a date that the
 * zone skips whole has none and is skipped.
 */
export function nextZonedUnitStart(startMs: number, unit: ZonedUnit, offsetAt: ZoneOffset): number {
  let label = wallLabelOf(wallClockOf(startMs, offsetAt), unit);
  const limit = unit === "hour" ? 72 : 800;
  for (let step = 0; step < limit; step += 1) {
    const instants = instantsOfLabel(label, offsetAt);
    const next =
      unit === "hour"
        ? instants.find((instant) => instant > startMs)
        : (instants[0] ?? firstInstantOfDate(label, offsetAt));
    if (next !== undefined && next > startMs) return next;
    label = shiftLabel(label, unit);
  }
  throw new RangeError(`Could not find the next ${unit} boundary after ${startMs}`);
}
