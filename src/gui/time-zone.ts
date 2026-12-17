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
import { isValidTimeZone, zoneOffsetSeconds } from "../contracts/time-zone.js";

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
 * each step that does show a change is refined to the exact second below. A span
 * far longer than a year — a payload dating a reset in 2099, or an error whose
 * retry time sits near the end of the epoch — would otherwise cost one `Intl`
 * read per day of it, so the step stretches with the span instead and the probe
 * count stays bounded. Real transitions are months apart, so a stretched grid
 * still separates them.
 */
const TRANSITION_PROBE_STEP_MS = 24 * 3_600_000;

/** The most probes one table costs, however far apart its instants are. */
const MAX_PROBE_COUNT = 750;

/**
 * The window a table can date, and the reason it is not the whole epoch.
 *
 * Outside it the platform's rules are extrapolation, no dated field of a real
 * payload lands there, and an instant near the edge of `Date`'s range would cost
 * a hundred thousand years of probing for nothing. An instant outside the window
 * is dated with the nearest entry, which is the window's own edge.
 */
const TABLE_WINDOW_START_MS = Date.UTC(1900, 0, 1);
const TABLE_WINDOW_END_MS = Date.UTC(2100, 0, 1);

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
    const middle = before + Math.max(1000, Math.floor((after - before) / 2000) * 1000);
    if (zoneOffsetSeconds(middle, timeZone) === highOffset) after = middle;
    else before = middle;
  }
  return after;
}

/** The probe step a span earns: a day when it can afford one, stretched otherwise. */
function probeStepMs(spanMs: number): number {
  return Math.ceil(Math.max(TRANSITION_PROBE_STEP_MS, spanMs / MAX_PROBE_COUNT) / 1000) * 1000;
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
 * Exact only while a probe step holds at most one transition. The search reads
 * one step at a time: the first second whose offset matches the step's end is
 * recorded as the change, and a step whose two ends agree in offset is read as
 * no change at all. While the step is a day — any span up to
 * {@link MAX_PROBE_COUNT} days, about two years — that holds for the zones and
 * years a payload dates. Past it the step stretches with the span
 * ({@link probeStepMs}), so a table for an instant a century away probes in
 * steps of a month or more and collapses transitions closer together than the
 * step into one entry, dropping a pair entirely when it returns to the offset
 * the step opened in. Europe/London's 1947 double summer time is the case to
 * keep in mind: four changes that year, two of them a month apart (16 March to
 * +01:00, 13 April to +02:00, 10 August back to +01:00). Every dated field of a
 * real payload is one poll, one reset or one expiry, so its span stays inside a
 * year and inside the exact range; the stretched table is for the pathological
 * instant, where a transition-coarse answer is still better than an unbounded
 * number of `Intl` reads.
 *
 * An unusable zone falls back to `"UTC"`, matching `resolveHostTimeZone`, so a
 * payload never carries a table the platform refused to compute. An instant
 * outside {@link TABLE_WINDOW_START_MS}..{@link TABLE_WINDOW_END_MS} is dated
 * with the nearest entry rather than widening the search.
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
  const startMs = Math.min(
    TABLE_WINDOW_END_MS,
    Math.max(TABLE_WINDOW_START_MS, Math.floor((earliest - TABLE_MARGIN_MS) / 1000) * 1000),
  );
  const endMs = Math.min(
    TABLE_WINDOW_END_MS,
    Math.max(TABLE_WINDOW_START_MS, Math.ceil((latest + TABLE_MARGIN_MS) / 1000) * 1000),
  );
  const spans: UtcOffsetSpan[] = [
    { fromMs: startMs, offsetSeconds: zoneOffsetSeconds(startMs, zone) },
  ];
  let current = spans[0]!.offsetSeconds;
  const stepMs = probeStepMs(endMs - startMs);

  for (let probe = startMs; probe < endMs; probe += stepMs) {
    const next = Math.min(probe + stepMs, endMs);
    const nextOffset = zoneOffsetSeconds(next, zone);
    if (nextOffset === current) continue;
    const transitionMs = firstSecondWithOffset(probe, next, nextOffset, zone);
    spans.push({ fromMs: transitionMs, offsetSeconds: nextOffset });
    current = nextOffset;
  }
  return spans;
}
