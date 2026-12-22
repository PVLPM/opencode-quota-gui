/**
 * What a Usage row is, in the units its plot is read in.
 *
 * A quota window is its own `AccountingMetric` — the provider's typed semantic
 * identity — and, where a payload carries none, its provider-owned row key. Its
 * span is exactly one of those; a display label never decides it.
 *
 * | the window | one step | where the edges come from |
 * |---|---|---|
 * | `five_hour`, `hour`, `day` | one stored reading | the readings themselves |
 * | `week`, `weekly` | one five-hour session | the card's own 5h window, else fixed 5h steps |
 * | `month` | one week | the card's own weekly window, else calendar weeks |
 * | any other row — `aggregate`, `component`, `named`, `year`, … | the width ladder |
 *
 * This part of `src/ui/usage-step-grid.ts` has no zone in it, and the Psychoscript
 * window needs the same answer, so it has a module of its own inside `src/ui` —
 * the one place both layers may import (`tests/gui.import-graph.test.ts:132-136`)
 * — and the step grid re-exports it under the names it has always exported. The
 * code is the dashboard's, moved unchanged; only the grid that lays steps out
 * stayed behind, because that one asks a zone where a local midnight is.
 */
import type { AccountingMetric } from "../contracts/dashboard";
import { rowFieldKey } from "../contracts/identity";
import type { UsageWindowSeries } from "../contracts/usage";

/**
 * What a row is, in the units a Usage plot is read in. `five_hour` and `short`
 * (any other quota window of a day or less) are read per reading, `week` in
 * five-hour sessions, `month` in weeks, and `open` — a row that is not one quota
 * window at all — by the width ladder.
 */
export type UsageWindowKind = "five_hour" | "short" | "week" | "month" | "open";

/**
 * How one plot of that window is stepped. `reading` gives every stored reading its
 * own step, `session` and `week` step in the card's own recorded epochs, and
 * `adaptive` is the width-driven ladder of a free range.
 */
export type UsageWindowStepRule = "reading" | "session" | "week" | "adaptive";

/**
 * The row-key suffixes that name a quota window, whichever prefix the key
 * carries: the bare key (`five_hour`, as stored series and fixtures hold it), a
 * typed window (`window:five_hour`), or a provider's named bucket whose name ends
 * that way (`named:Fable weekly`). A display label never decides this.
 */
const FIVE_HOUR_ROW_KEY = /(?:^|:|\s)five_hour$/u;
const SUB_DAY_ROW_KEY = /(?:^|:|\s)(?:hour|day)$/u;
const WEEKLY_ROW_KEY = /(?:^|:|\s)(?:week|weekly)$/u;
const MONTHLY_ROW_KEY = /(?:^|:|\s)month$/u;

/** The kind a provider's typed window names, when it names a quota window. */
function kindFromMetric(metric: AccountingMetric | undefined): UsageWindowKind | undefined {
  if (metric?.kind !== "window") return undefined;
  switch (metric.window) {
    case "five_hour":
      return "five_hour";
    case "hour":
    case "day":
      return "short";
    case "week":
      return "week";
    case "month":
      return "month";
    default:
      // A rate limit, a year or a modelling window has no length a plot is read
      // in, so its row is a free range.
      return "open";
  }
}

function kindFromRowKey(rowKey: string): UsageWindowKind | undefined {
  if (FIVE_HOUR_ROW_KEY.test(rowKey)) return "five_hour";
  if (WEEKLY_ROW_KEY.test(rowKey)) return "week";
  if (MONTHLY_ROW_KEY.test(rowKey)) return "month";
  if (SUB_DAY_ROW_KEY.test(rowKey)) return "short";
  return undefined;
}

/**
 * The window a series is: its own typed metric first, because that is the
 * provider's semantic identity and survives a rename; then the row key inside its
 * row id (`cardId#rowKey|resultType:kind`), which a series with no parsed metric
 * still carries; and `open` for a row that names no quota window at all.
 */
export function usageWindowKind(
  series: Pick<UsageWindowSeries, "rowId" | "metric">,
): UsageWindowKind {
  return kindFromMetric(series.metric) ?? kindFromRowKey(rowFieldKey(series.rowId)) ?? "open";
}

/** How one plot of this window is stepped: its kind, never its width. */
export function usageWindowStepRule(
  series: Pick<UsageWindowSeries, "rowId" | "metric">,
): UsageWindowStepRule {
  switch (usageWindowKind(series)) {
    case "five_hour":
    case "short":
      return "reading";
    case "week":
      return "session";
    case "month":
      return "week";
    default:
      return "adaptive";
  }
}
