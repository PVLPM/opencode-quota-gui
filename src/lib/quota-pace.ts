/**
 * The even-use pace of a quota percentage row.
 *
 * `pacePercentOf` returns the share of the row's window already elapsed, 0–100:
 * a used bar places the even-use mark at this share from the left, a remaining
 * bar at its complement. Valid fixed-window evidence wins; without it only a
 * typed window with a fixed length (`hour`, `five_hour`, `day`, `week`) may
 * infer the window's start from its reset. A row with no percent, no reset or
 * no window evidence carries no mark.
 */
import { isPercentEntry, type QuotaToastEntry } from "./entries.js";
import { isFixedWindowProjectionEvidence } from "./quota-exhaustion-projection.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Fixed lengths only, matching the upstream pace windows; month/year/etc. have none. */
const WINDOW_LENGTH_MS: Readonly<Partial<Record<string, number>>> = {
  hour: HOUR_MS,
  five_hour: 5 * HOUR_MS,
  day: DAY_MS,
  week: 7 * DAY_MS,
};

function elapsedShare(startMs: number, endMs: number, nowMs: number): number | undefined {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(nowMs)) {
    return undefined;
  }
  if (!(startMs < nowMs && nowMs < endMs)) return undefined;
  return ((nowMs - startMs) / (endMs - startMs)) * 100;
}

/** The elapsed share of a percent row's quota window at `nowMs`, when known. */
export function pacePercentOf(entry: QuotaToastEntry, nowMs: number): number | undefined {
  if (
    !Number.isFinite(nowMs) ||
    !isPercentEntry(entry) ||
    !Number.isFinite(entry.percentRemaining)
  ) {
    return undefined;
  }

  const fixedWindow = entry.fixedWindow;
  if (isFixedWindowProjectionEvidence(fixedWindow, entry.resetTimeIso)) {
    return elapsedShare(
      Date.parse(fixedWindow.startedAtIso),
      Date.parse(fixedWindow.endsAtIso),
      nowMs,
    );
  }

  const metric = entry.semantic?.metric;
  if (metric?.kind !== "window") return undefined;
  const lengthMs = WINDOW_LENGTH_MS[metric.window];
  if (lengthMs === undefined) return undefined;
  const endMs = Date.parse(entry.resetTimeIso ?? "");
  if (!Number.isFinite(endMs)) return undefined;
  return elapsedShare(endMs - lengthMs, endMs, nowMs);
}
