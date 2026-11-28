/**
 * Browser-safe Usage semantics shared by the account card and the quota-window
 * chart.
 *
 * Percentages arrive as *remaining* percent; the existing
 * `percentDisplayMode` preference flips them only at render time.
 *
 * The Usage view claims no model attribution any more, so nothing here reasons
 * about which activity caused an observed change. Recorded tokens and their
 * API-equivalent cost are an observed quantity read separately (D13): they are
 * shown beside the observed change and are never allocated to it.
 */
import type { CostedTokens } from "../contracts/dashboard";
import type { UsageAccountActivity, UsageActivityIntervalTotals } from "../contracts/usage";
import { formatTokenCount } from "./format";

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
 * price: unidentified or unpriced tokens make it `>=`, with the reason named.
 */
export function activityCostText(tokens: CostedTokens, incomplete: boolean): string {
  if (!(tokens.total > 0)) return "—";
  if (tokens.apiEquivalentCostUsd === null || !Number.isFinite(tokens.apiEquivalentCostUsd)) {
    return "unpriced";
  }
  const amount = `$${tokens.apiEquivalentCostUsd.toFixed(2)}`;
  return incomplete ? `≥ ${amount}, partly unpriced` : `≈ ${amount}`;
}

/**
 * The card's one recorded-activity sentence. `account` scope is only ever
 * claimed when the card was the provider's sole observed account; otherwise the
 * totals cover every account of that provider and the sentence says so.
 */
export function usageActivityLine(input: {
  record: UsageAccountActivity | undefined;
  failed: boolean;
  providerLabel: string;
}): { text: string; muted: boolean } {
  const record = input.record;
  if (record === undefined) {
    return {
      text: usageActivityStateText(usageActivityCardState(undefined, input.failed)),
      muted: true,
    };
  }
  if (record.state !== "recorded") {
    return { text: usageActivityStateText(record.state), muted: true };
  }
  const total = activityTokenTotal(record.tokens, record.unidentifiedTokens);
  if (total <= 0 && record.stepCount <= 0) {
    return { text: usageActivityStateText("recorded"), muted: true };
  }
  const cost = `${activityCostText(record.tokens, record.incomplete)} API equivalent`;
  const head =
    record.scope === "account" ? "Recorded" : `Recorded via ${input.providerLabel}, all accounts`;
  const tail = record.scope === "account" ? " · this account only" : "";
  return { text: `${head} · ${tokenText(total)} · ${cost}${tail}`, muted: false };
}

/** The interval's visible token total, unnamed-model tokens included. */
export function activityIntervalTokens(totals: UsageActivityIntervalTotals): string {
  return tokenText(activityTokenTotal(totals.tokens, totals.unidentifiedTokens));
}
