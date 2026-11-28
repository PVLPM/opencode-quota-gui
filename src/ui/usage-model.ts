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
