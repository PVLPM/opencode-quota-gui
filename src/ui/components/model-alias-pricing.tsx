import { For, type JSX } from "solid-js";
import type { ClaudeAgentAliasPricingProvenance } from "../../contracts/dashboard";
import { formatModelIdentity } from "../format";
import { targetLabel } from "../model-alias-summary";

export interface ModelAliasPricingModel {
  providerId: string;
  modelId: string;
  effort?: string;
}

const UNAVAILABLE_COPY = {
  ambiguous:
    "The observed alias evidence does not identify one pricing target; pricing needs a single unambiguous match.",
  missing: "No confirmed target could be verified for this alias.",
} as const;

/**
 * `catalog` only establishes that the last observed native display name still
 * matches the current models.dev catalog. It is not a fresh observation of the
 * native alias, so neither state claims the alias's current target.
 */
const SOURCE_LABELS: Record<
  Exclude<ClaudeAgentAliasPricingProvenance["state"], "unavailable">,
  string
> = {
  catalog: "last observed native alias name + current models.dev catalog match",
  "last-confirmed":
    "last observed native alias target; current models.dev catalog does not corroborate",
  "static-fallback": "static alias fallback + models.dev rates",
};

/**
 * The one-line summary, re-exported for the dashboard's existing imports.
 *
 * It lives in `src/ui/model-alias-summary.ts`, which reaches no formatter, because
 * the Psychoscript window appends the same line to a step's reading and its VM has
 * no `Intl` (`tests/psychoscript.format-boundary.test.ts`).
 */
export { modelAliasPricingSummary } from "../model-alias-summary";

/**
 * One wording for both surfaces. The alias is always the stored identity; only
 * the resolution metadata changes with the evidence state.
 */
export function modelAliasPricingLines(
  model: ModelAliasPricingModel,
  alias: ClaudeAgentAliasPricingProvenance,
): string[] {
  const lines = [`Model: ${formatModelIdentity(model)}`];
  switch (alias.state) {
    case "catalog":
      lines.push(
        `Last observed native alias target: ${targetLabel(alias)}`,
        "The observed name matches the current models.dev catalog; the alias's current native target is not verified.",
      );
      break;
    case "last-confirmed":
      lines.push(
        `Last observed native alias target: ${targetLabel(alias)}`,
        "The current models.dev catalog does not corroborate this observed name; the last observed target is retained for pricing.",
      );
      break;
    case "static-fallback":
      lines.push(
        `Static fallback target: ${targetLabel(alias)}`,
        "Not observed from the native alias; no current native target is verified.",
      );
      break;
    case "unavailable":
      lines.push(
        "Pricing target unavailable",
        UNAVAILABLE_COPY[alias.unavailableReason ?? "missing"],
      );
      break;
  }
  lines.push(
    alias.state === "unavailable"
      ? "Pricing: Not estimated"
      : alias.priced === true
        ? "Pricing: API-equivalent estimate"
        : "Pricing: Not estimated (no rate is available for this target)",
  );
  if (alias.state !== "unavailable") {
    lines.push(`Source: ${SOURCE_LABELS[alias.state]}`);
  }
  lines.push(
    "Historical model version: unknown — usage was recorded under the alias and may predate the current pricing target.",
  );
  return lines;
}

/** Shared tooltip body; each surface supplies its own Tooltip wrapper. */
export function ModelAliasPricingDetails(props: {
  model: ModelAliasPricingModel;
  pricingAlias: ClaudeAgentAliasPricingProvenance;
}): JSX.Element {
  return (
    <For each={modelAliasPricingLines(props.model, props.pricingAlias)}>
      {(line) => <p>{line}</p>}
    </For>
  );
}
