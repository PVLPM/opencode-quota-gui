/**
 * The alias pricing sentence, without a locale.
 *
 * The dashboard's `model-alias-pricing.tsx` renders this line inside its tooltip and
 * the Psychoscript window's session chart appends it to a step's reading
 * (`74e8fcfd:src/ui/components/session-chart.tsx:265-266`). The component module
 * reaches `src/ui/format.ts`, whose formatters call `toLocale*`, and the window's VM
 * has no `Intl` (`tests/psychoscript.format-boundary.test.ts`); this module is the
 * line on its own — a target label and two static maps — so both surfaces read one
 * wording and the window can load it.
 */
import type { ClaudeAgentAliasPricingProvenance } from "../contracts/dashboard";

/** The target the resolver chose: its saved name, its identity, or the alias itself. */
export function targetLabel(alias: ClaudeAgentAliasPricingProvenance): string {
  if (alias.targetName) return alias.targetName;
  if (alias.targetProviderId && alias.targetModelId) {
    return `${alias.targetProviderId}/${alias.targetModelId}`;
  }
  return alias.alias;
}

const UNAVAILABLE_SUMMARY = {
  ambiguous: "unresolved target",
  missing: "no confirmed target",
} as const;

const SUMMARY_STATE_LABELS: Record<
  Exclude<ClaudeAgentAliasPricingProvenance["state"], "unavailable">,
  string
> = {
  catalog: "last observed native target, current catalog match",
  "last-confirmed": "last observed native target, no current catalog corroboration",
  "static-fallback": "static fallback",
};

/**
 * One line for surfaces that already show the model (session-chart readout,
 * Desktop pill description). Truthful about an unresolved price.
 */
export function modelAliasPricingSummary(alias: ClaudeAgentAliasPricingProvenance): string {
  if (alias.state === "unavailable") {
    return `Pricing: not estimated (${UNAVAILABLE_SUMMARY[alias.unavailableReason ?? "missing"]})`;
  }
  const label = targetLabel(alias);
  if (alias.priced !== true) {
    return `Pricing: target ${label}, rates unavailable; not estimated; historical version unknown`;
  }
  return `Pricing: ${label} (${SUMMARY_STATE_LABELS[alias.state]}); historical version unknown`;
}
