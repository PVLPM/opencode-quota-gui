/**
 * Host timezone resolution and the zone's offset table.
 *
 * The Node host that serves the dashboard is the single source of truth. The
 * browser never resolves its own zone, so a remote browser in a different zone
 * still receives and renders the host's calendar.
 *
 * A dated payload carries the host zone by name and, beside it, the offsets that
 * zone had over the instants the payload dates. The name is what the browser
 * dashboard formats with; the table is what the Psychoscript window formats with,
 * because that window's VM has no `Intl` and cannot resolve a name at all. The
 * table is computed here, on the one side that does have `Intl`.
 */

import type { UtcOffsetSpan } from "../contracts/dashboard.js";
import { isValidTimeZone } from "../contracts/time-zone.js";

/** IANA zone of the machine hosting the plugin; `"UTC"` only if Intl is unusable. */
export function resolveHostTimeZone(): string {
  try {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (isValidTimeZone(zone)) return zone;
  } catch {
    // An Intl failure must not break analytics; UTC is the last-resort tie-break.
  }
  return "UTC";
}

/**
 * How far outside a payload's own dated instants its table still covers.
 *
 * A Home payload's poll time can land a little after the bucket boundaries it
 * was built with (`homeSnapshotWithStaleness` moves it to the read's own time),
 * and a client formats instants stored to the millisecond. Two days covers that
 * drift without widening a table enough to hide a transition.
 */
const TABLE_MARGIN_MS = 2 * 24 * 3_600_000;

/**
 * The grid a table's transitions are searched on: one day.
 *
 * A zone changes offset at most twice a year in practice, and never twice inside
 * a day in the modern tz database, so a day step cannot step over a transition;
 * each step that does show a change is refined to the exact second below.
 */
const TRANSITION_PROBE_STEP_MS = 24 * 3_600_000;

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function offsetFormatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = offsetFormatters.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  offsetFormatters.set(timeZone, formatter);
  return formatter;
}

function readPart(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number {
  const part = parts.find((entry) => entry.type === type);
  const value = part === undefined ? Number.NaN : Number(part.value);
  return Number.isFinite(value) ? value : Number.NaN;
}

/**
 * The zone's offset from UTC at `ms`, in seconds: the wall clock there minus the
 * instant, so `ms + offsetSeconds * 1000` read as UTC is that wall clock.
 *
 * Truncated to the whole second first, because the parts carry no milliseconds
 * and a sub-second instant would otherwise look like an offset change.
 */
export function utcOffsetSeconds(ms: number, timeZone: string): number {
  const whole = Math.floor(ms / 1000) * 1000;
  const parts = offsetFormatterFor(timeZone).formatToParts(new Date(whole));
  const wallClockMs = Date.UTC(
    readPart(parts, "year"),
    readPart(parts, "month") - 1,
    readPart(parts, "day"),
    readPart(parts, "hour") % 24,
    readPart(parts, "minute"),
    readPart(parts, "second"),
  );
  return Math.round((wallClockMs - whole) / 1000);
}

/** The first whole second in `(low, high]` whose offset is `highOffset`. */
function firstSecondWithOffset(
  low: number,
  high: number,
  highOffset: number,
  timeZone: string,
): number {
  let before = low;
  let after = high;
  while (after - before > 1000) {
    const middle = before + Math.floor((after - before) / 2000) * 1000;
    if (utcOffsetSeconds(middle, timeZone) === highOffset) after = middle;
    else before = middle;
  }
  return after;
}

/**
 * The zone's offset table covering `instants`, in ascending `fromMs` order.
 *
 * The first entry starts a margin before the earliest instant and the last runs
 * past the latest one, so a client's nearest-entry lookup is exact everywhere the
 * payload can date and sane just outside it. Every transition inside that span is
 * its own entry: without it a table would format a local hour on the wrong side
 * of the change for up to half the year.
 *
 * An unusable zone falls back to `"UTC"`, matching `resolveHostTimeZone`, so a
 * payload never carries a table the platform refused to compute.
 */
export function utcOffsetTable(instants: readonly number[], timeZone: string): UtcOffsetSpan[] {
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  for (const instant of instants) {
    if (!Number.isFinite(instant)) continue;
    if (instant < earliest) earliest = instant;
    if (instant > latest) latest = instant;
  }
  if (earliest > latest) return [];

  const zone = isValidTimeZone(timeZone) ? timeZone : "UTC";
  const startMs = Math.floor((earliest - TABLE_MARGIN_MS) / 1000) * 1000;
  const endMs = Math.ceil((latest + TABLE_MARGIN_MS) / 1000) * 1000;
  const spans: UtcOffsetSpan[] = [
    { fromMs: startMs, offsetSeconds: utcOffsetSeconds(startMs, zone) },
  ];
  let current = spans[0]!.offsetSeconds;

  for (let probe = startMs; probe < endMs; probe += TRANSITION_PROBE_STEP_MS) {
    const next = Math.min(probe + TRANSITION_PROBE_STEP_MS, endMs);
    const nextOffset = utcOffsetSeconds(next, zone);
    if (nextOffset === current) continue;
    const transitionMs = firstSecondWithOffset(probe, next, nextOffset, zone);
    spans.push({ fromMs: transitionMs, offsetSeconds: nextOffset });
    current = nextOffset;
  }
  return spans;
}
