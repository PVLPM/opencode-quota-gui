/**
 * The Usage semantics that never read a locale.
 *
 * Browser-safe: no Node, no DOM, no `src/lib`, and no `Intl` — every
 * `toLocale*` call is an `Intl` formatter at runtime and the Psychoscript
 * window's VM has no `Intl` at all, so the window takes this module directly
 * the way it takes `./format-no-intl` (`tests/psychoscript.format-boundary.test.ts`).
 * `./usage-model` re-exports every name unchanged for the dashboard, which
 * keeps one import.
 *
 * Percentages arrive as *remaining* percent; the existing
 * `percentDisplayMode` preference flips them only at render time.
 *
 * The Usage view claims no model attribution any more, so nothing here reasons
 * about which activity caused an observed change. Recorded tokens and their
 * API-equivalent cost are an observed quantity read separately (D13): they are
 * shown beside the observed change and are never allocated to it.
 *
 * Every function moved here unchanged from `./usage-model`.
 */

import type { CostedTokens } from "../contracts/dashboard";
import { hasUnpricedTokens } from "../contracts/dashboard";
import type { UsageAccountActivity, UsageActivityIntervalTotals } from "../contracts/usage";
import { formatTokenCount } from "./format-no-intl";
import { upperBoundNote } from "./model-analytics";

export type QuotaPercentMode = "used" | "remaining";

/** The visible value for a stored remaining percent, in the chosen direction. */
export function displayPercent(remainingPercent: number, mode: QuotaPercentMode): number {
  return mode === "used" ? 100 - remainingPercent : remainingPercent;
}

export function percentModeLabel(mode: QuotaPercentMode): string {
  return mode === "used" ? "Used" : "Remaining";
}

/**
 * A change in percentage points of the allowance, printed compactly as a
 * percentage: `16`, `2.5`, `0`. Trailing zeros are dropped; a tenth survives
 * because 0.1% of a 5h window is a real reading. This is display only — the
 * value stays an absolute difference in points of the allowance, never a
 * relative change of a percentage.
 */
export function formatAllowancePercent(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  const rounded = Number(value.toFixed(1));
  return `${rounded === 0 ? 0 : rounded}`;
}

/**
 * A measured endpoint change, never an estimate. Direction follows the display
 * mode, because the same burn raises Used and lowers Remaining.
 */
export function observedChangeText(
  burnPercentPoints: number | null,
  mode: QuotaPercentMode,
): string {
  if (burnPercentPoints === null || !Number.isFinite(burnPercentPoints)) return "—";
  const magnitude = formatAllowancePercent(burnPercentPoints);
  if (magnitude === "0") return "0%";
  return mode === "used" ? `+${magnitude}%` : `−${magnitude}%`;
}

export function effortLabel(effort: string | undefined): string {
  if (effort === undefined) return "Unknown effort";
  if (effort === "default") return "Default effort (recorded)";
  return effort;
}

export function harnessLabel(harness: "claude-code" | "codex"): string {
  return harness === "claude-code" ? "Claude Code" : "Codex";
}

/**
 * Recorded activity shown beside quota consumption (D13). It is an observed
 * quantity from a separate read, never an allocation of an observed change, so
 * every sentence names it as recorded and scopes it to what can be proven.
 */
export type UsageActivityCardState = "loading" | "not-recorded" | "unavailable" | "recorded";

export function usageActivityCardState(
  record: UsageAccountActivity | undefined,
  failed: boolean,
): UsageActivityCardState {
  if (record !== undefined) return record.state;
  // No payload yet: a failed enrichment read is a state of its own, never "no
  // activity"; otherwise the read is simply still loading.
  return failed ? "unavailable" : "loading";
}

/**
 * The legend line that explains a window header's monitored figure, and the
 * sentence it holds. A header points at the element and repeats the sentence
 * as its title, so the definition reaches both a screen reader and a pointer
 * without a marker glyph and without repeating the sentence per chart.
 */
export const USAGE_MONITORED_LEGEND_ID = "qg-usage-legend-monitored";
export const USAGE_MONITORED_LEGEND_TEXT =
  "Monitored usage is the consumption observed within the displayed period.";

/** The one muted line a chart tooltip or card shows when there are no numbers. */
export function usageActivityStateText(state: UsageActivityCardState): string {
  switch (state) {
    case "not-recorded":
      return "Activity not recorded for this span";
    case "unavailable":
      return "Recorded activity unavailable";
    case "recorded":
      return "No recorded activity";
    default:
      return "Loading recorded activity";
  }
}

function tokenText(total: number): string {
  return `${formatTokenCount(total)} tokens`;
}

/**
 * The visible recorded-token total of one card or interval: the named token
 * stack plus any token whose model identity was never recorded. Both are
 * recorded; only the second can never be priced.
 */
export function activityTokenTotal(
  tokens: Pick<CostedTokens, "total">,
  unidentifiedTokens = 0,
): number {
  return tokens.total + unidentifiedTokens;
}

/**
 * One cost for a recorded total. A partial total is never printed as a complete
 * price: unidentified or unpriced tokens make it `>=`, with the reason named. A
 * total whose cache hits were charged at the input price can only be too high,
 * so it prints `<=`; when both apply the lower bound wins and the tooltip names
 * both, because excluded tokens are the larger unknown.
 */
export function activityCostText(tokens: CostedTokens, incomplete: boolean): string {
  if (!(tokens.total > 0)) return "—";
  if (tokens.apiEquivalentCostUsd === null || !Number.isFinite(tokens.apiEquivalentCostUsd)) {
    return "unpriced";
  }
  const amount = `$${tokens.apiEquivalentCostUsd.toFixed(2)}`;
  if (incomplete) return `≥ ${amount}, partly unpriced`;
  return tokens.upperBound === true ? `≤ ${amount}` : `≈ ${amount}`;
}

/** The interval's visible token total, unnamed-model tokens included. */
export function activityIntervalTokens(totals: UsageActivityIntervalTotals): string {
  return tokenText(activityTokenTotal(totals.tokens, totals.unidentifiedTokens));
}

/** The models a tooltip prints before it summarises the rest as one line. */
export const USAGE_TOOLTIP_MODEL_LIMIT = 5;

/**
 * What a tooltip adds below an interval's own totals: one recorded-tokens and
 * API-equivalent-cost line per model, heaviest first, and a single muted line
 * for the models that did not fit. Recorded quantities only — no share of the
 * observed change is named or implied, because attribution stays deferred
 * (D7.2).
 */
export interface IntervalActivityModelLines {
  /** `claude-opus-5-5 · 1.2M tokens · ≈ $0.40` per model, heaviest first. */
  models: string[];
  /** `+2 more · 1.4M tokens · ≥ $1.20` for the models the limit left out. */
  more?: string;
  /** `unidentified · 120k tokens` when no model id was recorded for some tokens. */
  unidentified?: string;
  /**
   * Why the cost above can only be too high, naming the models whose cache
   * hits were charged at the input price.
   */
  upperBound?: string;
}

/**
 * One recorded total's API-equivalent cost in the header's own notation. A
 * partial price is never printed as a complete one: unpriced or unknown tokens
 * make it a lower bound, and tokens with no model identity have no price at all.
 */
function recordedCostText(tokens: CostedTokens): string {
  return compactActivityCost({
    tokens: tokens.total,
    apiEquivalentCostUsd: tokens.apiEquivalentCostUsd ?? undefined,
    incomplete: tokens.apiEquivalentCostUsd === null || hasUnpricedTokens(tokens),
    upperBound: tokens.upperBound === true,
  });
}

/**
 * The tokens and cost of several recorded totals as one figure, for the summary
 * line. Any priced row contributes its cost; a single unpriced or unknown row
 * keeps the sum a lower bound instead of silently dropping what it cannot price.
 */
function summarisedCost(rows: readonly { tokens: CostedTokens }[]): string {
  let tokens = 0;
  let cost = 0;
  let priced = false;
  let incomplete = false;
  let upperBound = false;
  for (const row of rows) {
    tokens += row.tokens.total;
    const usd = row.tokens.apiEquivalentCostUsd;
    if (usd === null) incomplete = true;
    else {
      cost += usd;
      priced = true;
    }
    if (hasUnpricedTokens(row.tokens)) incomplete = true;
    if (row.tokens.upperBound === true) upperBound = true;
  }
  return compactActivityCost({
    tokens,
    apiEquivalentCostUsd: priced ? cost : undefined,
    incomplete,
    upperBound,
  });
}

/**
 * The tooltip's per-model lines for one interval. The payload arrives heaviest
 * first, so the limit keeps the heaviest models; the summary line accounts for
 * the rest instead of hiding them. Each line is the recorded quantity and its
 * API-equivalent cost — the two numbers the owner reads — never a share of the
 * observed change and never an effort breakdown.
 */
export function activityModelLines(
  totals: UsageActivityIntervalTotals,
  limit = USAGE_TOOLTIP_MODEL_LIMIT,
): IntervalActivityModelLines {
  const rows = totals.models ?? [];
  const shown = rows.slice(0, limit);
  const rest = rows.slice(limit);
  const unidentified = totals.unidentifiedTokens ?? 0;
  // The note covers every model in the total, not only the ones the limit kept:
  // the figure it explains is the whole interval's.
  const upperBoundModels = rows
    .filter((row) => row.tokens.upperBound === true)
    .map((row) => row.modelId);
  return {
    models: shown.map(
      (row) => `${row.modelId} · ${tokenText(row.tokens.total)} · ${recordedCostText(row.tokens)}`,
    ),
    ...(rest.length === 0
      ? {}
      : {
          more: `+${rest.length} more · ${tokenText(
            rest.reduce((sum, row) => sum + row.tokens.total, 0),
          )} · ${summarisedCost(rest)}`,
        }),
    ...(unidentified > 0 ? { unidentified: `unidentified · ${tokenText(unidentified)}` } : {}),
    ...(upperBoundModels.length > 0
      ? { upperBound: upperBoundNote(upperBoundModels.join(", ")) }
      : {}),
  };
}

/**
 * The compact cost one window header prints beside its token total: `≈ $3.92`
 * for a complete price, `≥ $1.10` when part of it is unpriced, `Unpriced` when
 * the recorded tokens carry no price at all, `Free` for a priced zero and `—`
 * when nothing was recorded. Shorter than `activityCostText` on purpose: the
 * header has one line, and the reason for a lower bound is never hidden.
 */
export function compactActivityCost(input: {
  tokens: number;
  apiEquivalentCostUsd: number | undefined;
  incomplete: boolean;
  /** Cache hits were charged at the input price, so the figure can only be high. */
  upperBound?: boolean;
}): string {
  if (!(input.tokens > 0)) return "—";
  const usd = input.apiEquivalentCostUsd;
  if (usd === undefined || !Number.isFinite(usd)) return "Unpriced";
  if (usd === 0) return "Free";
  return `${input.incomplete ? "≥" : input.upperBound === true ? "≤" : "≈"} $${usd.toFixed(2)}`;
}

/** Recorded tokens and cost for one window, or `undefined` while its read is open. */
export interface WindowRecordedTotals {
  tokens: number;
  unidentified: number;
  cost?: number;
  incomplete: boolean;
  /** At least one entry's cache hits were charged at the input price. */
  upperBound?: boolean;
}

/**
 * The compact header's right side, one entry per number: the monitored burn
 * from the quota history, then the recorded tokens and their API-equivalent
 * cost. The two sources are independent, so an absent enrichment never hides
 * an available measurement, and an enrichment that answered adds its numbers
 * whether or not this window has a measured burn.
 *
 * Each entry is an atom the view keeps whole, which is how a narrow card wraps
 * the line instead of cutting the last number off.
 */
export function windowHeaderStats(input: {
  observedBurnPercentPoints: number | null;
  recorded: WindowRecordedTotals | undefined;
}): string[] | undefined {
  const parts: string[] = [];
  const points = input.observedBurnPercentPoints;
  if (points !== null) {
    const rounded = Math.round(points);
    parts.push(`Monitored ${rounded === 0 && points > 0 ? "<1" : String(rounded)}% usage`);
  }
  const recorded = input.recorded;
  if (recorded !== undefined) {
    const total = recorded.tokens + recorded.unidentified;
    // A recorded zero is a measurement, so it says "0 tokens"; only an absent
    // read omits the number. `formatTokenCount` prints a dash for zero.
    parts.push(total === 0 ? "0 tokens" : `${formatTokenCount(total)} tokens`);
    parts.push(
      compactActivityCost({
        tokens: total,
        apiEquivalentCostUsd: recorded.cost,
        incomplete: recorded.incomplete,
        upperBound: recorded.upperBound,
      }),
    );
  }
  return parts.length === 0 ? undefined : parts;
}
