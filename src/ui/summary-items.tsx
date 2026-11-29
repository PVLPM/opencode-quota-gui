import type { ChartSummaryItem } from "./components/chart-shell";
import { CostInfo } from "./components/cost-estimate";
import { formatExactCount } from "./format";
import { type CostBearingTokens, costValueTitle, formatCostText } from "./model-analytics";

/**
 * The token, estimate and session summaries every Analytics detail page shows.
 * Shared so the model and provider pages cannot drift: a page appends its own
 * extra rows (cache hit rate, model count) to this list.
 */
export function totalsSummaryItems(
  totals: CostBearingTokens,
  sessionCount: number,
): ChartSummaryItem[] {
  return [
    {
      label: "Total tokens",
      value: formatExactCount(totals.total),
      emphasis: "primary",
    },
    {
      label: "API-equivalent estimate",
      value: formatCostText(totals),
      info: <CostInfo />,
      title: costValueTitle(totals),
    },
    {
      label: "Sessions",
      value: formatExactCount(sessionCount),
    },
  ];
}
