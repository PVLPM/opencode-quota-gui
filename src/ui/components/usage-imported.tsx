import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import type { UsageAccount, UsageImportedActivity } from "../../contracts/usage";
import { USAGE_HARNESS_QUOTA_PROVIDER } from "../../contracts/usage";
import { formatExactCount, formatModelIdentity, formatTokenCount } from "../format";
import { effortLabel, harnessLabel } from "../usage-model";
import { CostValue } from "./cost-estimate";
import { ProviderLogo } from "./provider-logo";

/**
 * The imported harness activity the view must still render as its own section:
 * the sections no card of their harness's quota provider exists for.
 *
 * A harness's recorded activity bills the card of `USAGE_HARNESS_QUOTA_PROVIDER`
 * — the host snapshot builder has already merged that card's own span of it
 * into its recorded total and its one Usage breakdown — so a card of that
 * provider is where the harness's numbers live. No such card at all (no live
 * login, no import-created card) means nobody shows them, and the section keeps
 * its own surface instead of dropping recorded history. A card of another
 * vendor (Mistral charging for a Claude Code session) is never a candidate:
 * nothing recorded says its provider bills the harness.
 */
export function standaloneImportedActivity(
  sections: readonly UsageImportedActivity[],
  accounts: readonly UsageAccount[],
): UsageImportedActivity[] {
  const providers = new Set(accounts.map((account) => account.providerId));
  return sections.filter(
    (section) => !providers.has(USAGE_HARNESS_QUOTA_PROVIDER[section.harness]),
  );
}

/**
 * Imported harness activity is recorded evidence only: it is never merged into
 * quota attribution weights and never appears inside a quota-window interval.
 * The header stays as quiet as an account card; the full qualification is its
 * accessible name.
 *
 * This row's identity is the import source, so both its name and its mark come
 * from the harness id and never from the quota provider that bills the same
 * tokens: a Claude Code row keeps the Claude Agent mark and the `Claude Code`
 * name even when the Mistral card is the vendor that charges for it.
 */
export function UsageImportedSection(props: {
  activity: UsageImportedActivity;
  timeZone: string;
}): JSX.Element {
  const title = (): string =>
    `Imported from ${harnessLabel(props.activity.harness)} — recorded activity, not attributed to quota`;

  return (
    <section
      class="qg-card qg-usage-imported"
      data-usage-harness={props.activity.harness}
      aria-label={title()}
    >
      <header class="qg-card__head">
        <div class="qg-card__identity">
          <ProviderLogo providerId={props.activity.harness} class="qg-card__logo" />
          <h2 class="qg-card__provider">{harnessLabel(props.activity.harness)}</h2>
          <span class="qg-card__account">imported</span>
        </div>
      </header>

      <p class="qg-usage-view__note">
        {formatExactCount(props.activity.stepCount)} steps ·{" "}
        {formatTokenCount(props.activity.totals.total)} tokens ·{" "}
        <CostValue tokens={props.activity.totals} /> API-equivalent
        <Show when={props.activity.incomplete}>
          <span title="Some tokens are unpriced, so the total is partial"> · partial</span>
        </Show>
      </p>

      <For each={props.activity.models}>
        {(model) => (
          <details class="qg-usage-breakdown__model">
            <summary>
              <span class="qg-usage-breakdown__model-name">{formatModelIdentity(model)}</span>
              <span class="qg-usage-breakdown__tokens" title={formatExactCount(model.tokens.total)}>
                {formatTokenCount(model.tokens.total)} tokens
              </span>
              <CostValue tokens={model.tokens} class="qg-usage-breakdown__cost" />
            </summary>
            <div class="qg-usage-breakdown__body">
              <p class="qg-usage-breakdown__meta">{formatExactCount(model.stepCount)} steps</p>
              <For each={model.efforts}>
                {(effort) => (
                  <div class="qg-usage-breakdown__effort">
                    <span class="qg-usage-breakdown__effort-name">
                      {effortLabel(effort.effort)}
                    </span>
                    <span
                      class="qg-usage-breakdown__tokens"
                      title={formatExactCount(effort.tokens.total)}
                    >
                      {formatTokenCount(effort.tokens.total)} tokens
                    </span>
                    <CostValue tokens={effort.tokens} class="qg-usage-breakdown__cost" />
                    <span class="qg-usage-breakdown__meta">
                      {formatExactCount(effort.stepCount)} steps
                    </span>
                  </div>
                )}
              </For>
            </div>
          </details>
        )}
      </For>

      <Show when={props.activity.models.length === 0}>
        <p class="qg-usage-account__empty">No imported token activity in this range.</p>
      </Show>
    </section>
  );
}
