/**
 * Browser-safe Usage semantics shared by the account card and the quota-window
 * chart.
 *
 * The values live in `./usage-model-no-intl`, the half of this module that
 * reads no locale: every `toLocale*` call is an `Intl` formatter at runtime and
 * the Psychoscript window's VM has no `Intl`, so the window imports that module
 * directly, exactly as it imports `./format-no-intl` instead of `./format`.
 * Every name is re-exported here unchanged, so the dashboard keeps one import.
 */

export {
  activityCostText,
  activityIntervalTokens,
  activityModelLines,
  activityTokenTotal,
  compactActivityCost,
  displayPercent,
  effortLabel,
  formatAllowancePercent,
  harnessLabel,
  type IntervalActivityModelLines,
  observedChangeText,
  percentModeLabel,
  type QuotaPercentMode,
  USAGE_MONITORED_LEGEND_ID,
  USAGE_MONITORED_LEGEND_TEXT,
  USAGE_TOOLTIP_MODEL_LIMIT,
  type UsageActivityCardState,
  usageActivityCardState,
  usageActivityStateText,
  type WindowRecordedTotals,
  windowHeaderStats,
} from "./usage-model-no-intl";
