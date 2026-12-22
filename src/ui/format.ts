import type { RunwayProjection, TokenStack } from "../contracts/dashboard";

/**
 * Number and time formatting for the dashboard (design spec §10).
 *
 * Five raw additive categories with a derived total; cost is API-equivalent,
 * rendered as `≈ $x.xx` so a figure can never be mistaken for provider spend
 * (R31, R32, R48). Only visible dashboard USD uses the symbol; internal unit
 * codes and other currencies are unchanged.
 *
 * Only the formatters that read a locale are defined below. The locale-free half
 * — counts, percentages, costs, durations, identities and two chart captions —
 * lives in `./format-no-intl`, because every `toLocale*` call below is an `Intl`
 * formatter at runtime and the Psychoscript window's VM has no `Intl`. The window
 * imports that module directly; the names it used to take from here are
 * re-exported unchanged, so the dashboard keeps one import.
 */

export {
  axisRangeCaption,
  formatApiEquivalentCost,
  formatApiEquivalentCostText,
  formatApiEquivalentCostTick,
  formatElapsed,
  formatModelIdentity,
  formatPercent,
  formatPercentExact,
  formatPercentTick,
  formatTokenCount,
  usageChartTitle,
} from "./format-no-intl";

export interface CategoryDescriptor {
  key: keyof TokenStack;
  label: string;
  /** CSS custom property carrying the category colour. */
  colorVar: string;
}

/**
 * Fixed bottom-to-top stack order and matching legend order. The frozen v1
 * palette is carried by the CSS variables; the legend never reorders by totals.
 */
export const TOKEN_CATEGORIES: readonly CategoryDescriptor[] = [
  { key: "cacheRead", label: "Cache Read", colorVar: "--qg-token-cache-read" },
  { key: "input", label: "Input", colorVar: "--qg-token-input" },
  { key: "reasoning", label: "Reasoning", colorVar: "--qg-token-reasoning" },
  { key: "output", label: "Output", colorVar: "--qg-token-output" },
  { key: "cacheWrite", label: "Cache Write", colorVar: "--qg-token-cache-write" },
];

export function formatExactCount(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString("en-US") : "—";
}

/**
 * Inspection-level cost text keeps a sub-cent estimate from reading as zero.
 * True zero stays `≈ $0.00`; a tiny nonzero value grows to four decimals.
 */
export function formatApiEquivalentCostFine(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "≈ $—";
  if (value === 0) return "≈ $0.00";
  return value < 0.01 ? `≈ $${value.toFixed(4)}` : `≈ $${value.toFixed(2)}`;
}

/** Formats in the explicit host zone supplied by the payload; never the browser default. */
export function formatTimestamp(ms: number | undefined, timeZone: string): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("en-GB", { timeZone });
}

/** Compact tooltip date `23/11/2026` in the payload's host zone. */
export function formatDateOnly(ms: number | undefined, timeZone: string): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleDateString("en-GB", { timeZone });
}

/** `23:05:04` in the payload's host zone, with no date. */
export function formatTimeOnly(ms: number | undefined, timeZone: string): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleTimeString("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/**
 * Quota's Polled footer is intentionally minute-precise. Keep the same explicit
 * host zone and date as formatTimestamp; only the seconds are omitted.
 */
export function formatTimestampMinutes(ms: number | undefined, timeZone: string): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function formatClock(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleTimeString("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatDay(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleDateString("en-GB", {
    timeZone,
    month: "short",
    day: "numeric",
  });
}

/** `Dec 2026`: the calendar month one step of a long history plot stands for. */
export function formatMonth(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleDateString("en-GB", {
    timeZone,
    month: "short",
    year: "numeric",
  });
}

/** Bucket ticks follow the bucket unit the server reported (R28–R30). */
export function formatBucketTick(ms: number, unit: "hour" | "day", timeZone: string): string {
  return unit === "hour" ? formatClock(ms, timeZone) : formatDay(ms, timeZone);
}

/** The last instant actually included by a non-empty half-open boundary. */
function lastIncludedMs(startMs: number, endMs: number): number {
  return endMs > startMs ? endMs - 1 : endMs;
}

/** The inclusive end label for a half-open bucket, including a 23/25-hour DST day. */
export function formatBucketEnd(
  startMs: number,
  endMs: number,
  unit: "hour" | "day",
  timeZone: string,
): string {
  return formatBucketTick(lastIncludedMs(startMs, endMs), unit, timeZone);
}

/**
 * A bucket is half-open, but its printed label is not a duration claim.
 *
 * Day labels compare the exclusive end at `endMs - 1ms`, so a completed local
 * day prints one date; subtracting one millisecond is DST-aware and still
 * collapses a 23/25-hour day. Hour labels keep their existing range semantics.
 * The supplied boundaries are never changed.
 */
export function formatBucketRange(
  startMs: number,
  endMs: number,
  unit: "hour" | "day",
  timeZone: string,
  separator = " – ",
): string {
  const start = formatBucketTick(startMs, unit, timeZone);
  const endMsForLabel = unit === "day" ? lastIncludedMs(startMs, endMs) : endMs;
  const end = formatBucketTick(endMsForLabel, unit, timeZone);
  return start === end ? start : `${start}${separator}${end}`;
}

export function formatRunway(
  runway: RunwayProjection | undefined,
  nowMs: number = Date.now(),
): string | undefined {
  if (!runway) return undefined;
  if (runway.kind === "lasts_past_reset") {
    // The level the shared forecast reaches at the reset, so the sentence and
    // the chart's dashed line describe the same outcome.
    const left = Math.round(runway.projectedRemainingPercent);
    return `Projected to last until reset (~${left}% left)`;
  }
  const projected = Date.parse(runway.projectedAtIso);
  if (!Number.isFinite(projected) || !Number.isFinite(nowMs) || projected <= nowMs)
    return undefined;
  const minutes = Math.ceil((projected - nowMs) / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainder = minutes % 60;
  const duration = [days && `${days}d`, hours && `${hours}h`, remainder && `${remainder}m`]
    .filter(Boolean)
    .join(" ");
  return `Runs out in ~${duration}`;
}

/** Usage keeps its own range vocabulary; "Current window" is not an Analytics RangeKey. */
export const USAGE_RANGE_LABELS: Record<string, string> = {
  current: "Current",
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
  lifetime: "Lifetime",
};

export const RANGE_LABELS: Record<string, string> = {
  "24h": "24h",
  "7d": "7 days",
  "30d": "30 days",
  lifetime: "Lifetime",
};

/** Counts read as prose in the dashboard, so a count of one never says "1 nodes". */
export function pluralize(count: number, singular: string, plural?: string): string {
  const formatted = count.toLocaleString("en-US");
  return count === 1 ? `${formatted} ${singular}` : `${formatted} ${plural ?? `${singular}s`}`;
}
