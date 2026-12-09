/**
 * Browser-safe Mistral Vibe subscription row contract.
 *
 * The row ids below are the emitted identity of the two budget rows, so the
 * Settings Visibility declaration and the provider mapping cannot drift apart:
 * both import these constants. Identity is the typed `named` metric, never a
 * display label or an array position.
 *
 * The metric names are identity and stay unchanged; the display labels
 * (`Vibe`, `Studio`) are registered in `EXACT_NAMED_METRIC_LABELS` so a wording
 * change never rewrites a row id or a saved `dashboard.hiddenRows` choice.
 */

/** Stable row key of the Vibe budget (the subscription allowance). */
export const MISTRAL_VIBE_BUDGET_ROW_KEY = "named:Vibe budget";
/** Stable row key of the Mistral Studio API budget. */
export const MISTRAL_VIBE_API_BUDGET_ROW_KEY = "named:API budget";

/** Named metric the rows carry; the row key above is its rendered id. */
export const MISTRAL_VIBE_BUDGET_METRIC_NAME = "Vibe budget";
export const MISTRAL_VIBE_API_BUDGET_METRIC_NAME = "API budget";

/** Short row labels: the Vibe allowance and the Mistral Studio API budget. */
export const MISTRAL_VIBE_BUDGET_LABEL = "Vibe";
export const MISTRAL_VIBE_API_BUDGET_LABEL = "Studio";

/** Both rows are percent budgets, so their declared control is a percent row. */
export const MISTRAL_VIBE_ROW_RESULT_TYPE = "budget";
export const MISTRAL_VIBE_ROW_KIND = "percent";

export const MISTRAL_VIBE_BUDGET_INFO =
  "Your Vibe subscription allowance for the current billing period, as reported by Mistral.";
export const MISTRAL_VIBE_API_BUDGET_INFO =
  "Your Mistral Studio API budget for the current billing period, shown when Mistral reports a limit for it.";
