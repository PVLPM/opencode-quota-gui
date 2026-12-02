import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import type {
  UsageAccount,
  UsageImportedActivity,
  UsageImportHarness,
} from "../../contracts/usage";
import {
  formatExactCount,
  formatModelIdentity,
  formatTimestampMinutes,
  formatTokenCount,
} from "../format";
import { effortLabel, harnessLabel } from "../usage-model";
import { CostValue } from "./cost-estimate";
import { ProviderLogo } from "./provider-logo";

/**
 * The quota card a harness's own recorded history can be billed by. These are
 * the reviewed runtime-provider entries in `src/gui/usage-attribution.ts:90`
 * (`claude-agent` owns `claude-code`) and `:92` (`openai` owns `codex`); they
 * are restated here only because `src/ui` is browser-safe and never imports
 * `src/gui`. The provider that *prices* an imported model row (`anthropic`,
 * `openai`; `src/lib/usage-store.ts:563-565`) answers a different question and
 * is never used to choose a card.
 */
const HARNESS_QUOTA_PROVIDER: Readonly<Record<UsageImportHarness, string>> = {
  "claude-code": "claude-agent",
  codex: "openai",
};

export interface UsageImportedPlacement {
  /** Harness activity the one card of its own provider owns, by account key. */
  readonly attached: ReadonlyMap<string, UsageImportedActivity[]>;
  /** Harness activity no single card can be proven to own. */
  readonly standalone: UsageImportedActivity[];
}

/**
 * Splits imported harness activity between the provider card that can own it
 * and its own standalone presentation.
 *
 * A harness records activity for a runtime provider id, so the sole card of that
 * provider is the only account it could have been billed to — the same
 * sole-account rule `usage-attribution.ts` already applies to OpenCode
 * activity. Two OpenAI cards (Work, Personal) make that ownership unknowable,
 * and a card of another vendor (Mistral charging for Claude Code) is never a
 * candidate: its section stays standalone instead of inheriting a billing
 * association nothing recorded.
 *
 * Imported Codex quota history is not a rival account here. The host snapshot
 * builder (`src/gui/usage-service.ts`) presents it inside the OpenAI card, or as
 * the OpenAI card itself when there is no live login, so the card is the
 * provider's and the imported tokens it was recorded with belong with it. The
 * importer's own `codex-import` provider id stays only where the readings could
 * not be proven to be the account's, and is then not a candidate either.
 */
export function partitionImportedActivity(
  sections: readonly UsageImportedActivity[],
  accounts: readonly UsageAccount[],
): UsageImportedPlacement {
  const attached = new Map<string, UsageImportedActivity[]>();
  const standalone: UsageImportedActivity[] = [];
  for (const section of sections) {
    const candidates = accounts.filter(
      (account) => account.providerId === HARNESS_QUOTA_PROVIDER[section.harness],
    );
    if (candidates.length !== 1) {
      standalone.push(section);
      continue;
    }
    const [sole] = candidates;
    const placement = attached.get(sole.accountKey) ?? [];
    placement.push(section);
    attached.set(sole.accountKey, placement);
  }
  return { attached, standalone };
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
 *
 * `nested` is the same content inside a provider card's Usage breakdown: it
 * drops the card surface and the card-level heading so the provider card stays
 * the only card on the view, and it keeps the same visible `imported` chip and
 * the same audible qualification, as a named group rather than a section.
 */
export function UsageImportedSection(props: {
  activity: UsageImportedActivity;
  timeZone: string;
  nested?: boolean;
}): JSX.Element {
  const nested = () => props.nested === true;
  const title = (): string =>
    `Imported from ${harnessLabel(props.activity.harness)} — recorded activity, not attributed to quota`;

  return (
    <Dynamic
      component={nested() ? "div" : "section"}
      class={nested() ? "qg-usage-breakdown__harness" : "qg-card qg-usage-imported"}
      data-usage-harness={props.activity.harness}
      // A nested row is not a section of its own, so it states its
      // qualification as a named group instead of relying on a heading outline.
      role={nested() ? "group" : undefined}
      aria-label={title()}
    >
      <header class={nested() ? "qg-usage-breakdown__harness-head" : "qg-card__head"}>
        <div class="qg-card__identity">
          <ProviderLogo providerId={props.activity.harness} class="qg-card__logo" />
          <Dynamic
            component={nested() ? "h3" : "h2"}
            class={nested() ? "qg-usage-breakdown__harness-name" : "qg-card__provider"}
          >
            {harnessLabel(props.activity.harness)}
          </Dynamic>
          <span class={nested() ? "qg-usage-breakdown__meta" : "qg-card__account"}>imported</span>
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
    </Dynamic>
  );
}
