/**
 * Browser-safe Usage semantics shared by the account card and the quota-window
 * chart.
 *
 * Percentages arrive as *remaining* percent; the existing
 * `percentDisplayMode` preference flips them only at render time.
 *
 * The Usage view claims no model attribution any more, so nothing here reasons
 * about which activity caused an observed change.
 */

export type QuotaPercentMode = "used" | "remaining";

/** The visible value for a stored remaining percent, in the chosen direction. */
export function displayPercent(remainingPercent: number, mode: QuotaPercentMode): number {
  return mode === "used" ? 100 - remainingPercent : remainingPercent;
}

export function percentModeLabel(mode: QuotaPercentMode): string {
  return mode === "used" ? "Used" : "Remaining";
}

export function formatPp(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(2)} pp`;
}

/** A measured endpoint change, never an estimate. Direction follows the mode. */
export function observedChangeText(
  burnPercentPoints: number | null,
  mode: QuotaPercentMode,
): string {
  if (burnPercentPoints === null || !Number.isFinite(burnPercentPoints)) return "—";
  if (burnPercentPoints === 0) return "0.00 pp";
  return mode === "used" ? `+${formatPp(burnPercentPoints)}` : `−${formatPp(burnPercentPoints)}`;
}

export function effortLabel(effort: string | undefined): string {
  if (effort === undefined) return "Unknown effort";
  if (effort === "default") return "Default effort (recorded)";
  return effort;
}

export function harnessLabel(harness: "claude-code" | "codex"): string {
  return harness === "claude-code" ? "Claude Code" : "Codex";
}
