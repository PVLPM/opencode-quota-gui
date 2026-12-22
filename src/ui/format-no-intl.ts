/**
 * The dashboard's formatters that never read a locale.
 *
 * Every `toLocale*` call is an `Intl` formatter at runtime, and the Psychoscript
 * window's VM has no `Intl` at all, so a formatter that reaches one cannot be in
 * the window's bundle (`scripts/verify-psychoscript-bundle.mjs` scans the built
 * entry for exactly these names). This module is the half of `format.ts` that
 * formats a count, a percentage, a cost, a duration or an identity from
 * arithmetic and string literals alone: no locale, no clock, no zone.
 *
 * It lives beside `format.ts` rather than in `src/shared` because `format.ts`
 * re-exports every name here for the dashboard, and the browser layer may import
 * only `src/ui` and `src/contracts`
 * (`tests/gui.import-graph.test.ts:130-134`). The window imports this module
 * directly, so what it draws no longer depends on a bundler proving that the
 * locale half of `format.ts` went unused: those functions are not in the window's
 * import graph at all, which `tests/psychoscript.format-boundary.test.ts` holds.
 *
 * A formatter that needs a locale stays in `format.ts`, and `format.ts` stays out
 * of the window's graph. Every function moved here unchanged.
 */

const COMPACT_UNITS = [
  { limit: 1e12, suffix: "T" },
  { limit: 1e9, suffix: "B" },
  { limit: 1e6, suffix: "M" },
  { limit: 1e3, suffix: "k" },
] as const;

/** Compact token counts for rows and axes; exact counts stay in tooltips. */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value < 1000) return `${Math.round(value)}`;
  for (const unit of COMPACT_UNITS) {
    if (value >= unit.limit) {
      const scaled = value / unit.limit;
      return `${scaled >= 100 ? scaled.toFixed(0) : scaled.toFixed(1)}${unit.suffix}`;
    }
  }
  return `${Math.round(value)}`;
}

/**
 * `≈ $12.34`; an absent price is reported, never rendered as `0`. A figure
 * whose cache hits were charged at the input price can only overstate the real
 * cost, so it carries `≤` instead — the one place that marker is declared.
 */
export function formatApiEquivalentCost(value: number | null, upperBound = false): string {
  if (value === null || !Number.isFinite(value)) return "≈ $—";
  return `${upperBound ? "≤" : "≈"} $${value.toFixed(2)}`;
}

/**
 * The Inference cost display. A total with usage but no priced tokens is
 * `Unpriced`, not a zero estimate; an empty total carries no currency claim at
 * all. Partial numeric estimates still use the same `≈ $x.xx` form and are
 * qualified separately.
 */
export function formatApiEquivalentCostText(
  value: number | null,
  total: number,
  upperBound = false,
): string {
  if (!(total > 0)) return "—";
  if (value === null || !Number.isFinite(value)) return "Unpriced";
  return formatApiEquivalentCost(value, upperBound);
}

/**
 * Compact right-axis tick for the cost overlay. The axis title carries `$`,
 * so ticks stay bare numerals; the tick step fixes the precision so a tiny
 * scale never mixes `0.005` with `0.01`.
 */
export function formatApiEquivalentCostTick(value: number, step: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  const decimals =
    step >= 1
      ? 0
      : step >= 0.1
        ? 1
        : step >= 0.01
          ? 2
          : step >= 0.001
            ? 3
            : step >= 0.0001
              ? 4
              : step >= 0.00001
                ? 5
                : 6;
  return value.toFixed(decimals);
}

/** Quota labels show whole percents; raw values stay in the row and bar. */
export function formatPercent(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  return `${Math.round(value)}%`;
}

/** Chart inspection always reports two decimals, including exact zeros. */
export function formatPercentExact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(2)}%`;
}

/** `provider/model#effort`; the effort suffix appears only when one was recorded. */
export function formatModelIdentity(identity: {
  providerId: string;
  modelId: string;
  effort?: string;
}): string {
  return `${identity.providerId}/${identity.modelId}${identity.effort ? `#${identity.effort}` : ""}`;
}

/** Right-axis rate ticks stay whole integers. */
export function formatPercentTick(value: number): string {
  return Number.isFinite(value) ? `${Math.round(value)}%` : "—";
}

/** Elapsed time between stored message times: `850 ms`, `4.2s`, `12m 05s`, `2h 03m`. */
export function formatElapsed(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 10) return `${Number(totalSeconds.toFixed(1))}s`;
  const rounded = Math.round(totalSeconds);
  if (rounded < 60) return `${rounded}s`;
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const seconds = rounded % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}h ${pad(minutes)}m` : `${minutes}m ${pad(seconds)}s`;
}

/**
 * A clear caption for an axis whose last bucket is not labelled. It keeps the
 * range end visible at narrow widths without inventing an irregular tick.
 */
export function axisRangeCaption(
  endText: string,
  count: number,
  labelIndexes: readonly number[],
): string | undefined {
  if (count <= 0 || labelIndexes.at(-1) === count - 1) return undefined;
  return `Through ${endText}`;
}

/** Concise, truthful title: Lifetime is day-bucketed too. */
export function usageChartTitle(unit: "hour" | "day"): string {
  return unit === "hour" ? "Hourly token usage" : "Daily token usage";
}
