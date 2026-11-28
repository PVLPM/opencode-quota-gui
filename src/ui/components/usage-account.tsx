import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import type { UsageAccount, UsageRangeKey } from "../../contracts/usage";
import type { QuotaPercentMode } from "../usage-model";
import { type UsageRunwayHint, usageRunwayKey } from "../usage-runway";
import { CardAccountMeta } from "./card-account";
import { ProviderLogo } from "./provider-logo";
import { UsageWindowChart } from "./usage-window-chart";

/**
 * One Usage card per account, using the Quota card's compact identity header.
 * Every quota window stacks full-width. Each window plots the stored quota
 * history only: the view now claims no model attribution at all, so the card
 * carries no breakdown, no estimate row and no attribution reasoning.
 */
export function UsageAccountCard(props: {
  account: UsageAccount;
  mode: QuotaPercentMode;
  timeZone: string;
  range: UsageRangeKey;
  nowMs: number;
  runwayIndex?: ReadonlyMap<string, UsageRunwayHint>;
  index: number;
  /** The view's single caveat trigger, seated in the first card's header. */
  info?: JSX.Element;
}): JSX.Element {
  const windows = () => props.account.windows;
  const titleId = () => `qg-usage-account-${props.index}`;
  const runwayFor = (rowId: string): UsageRunwayHint | undefined =>
    props.runwayIndex?.get(usageRunwayKey(props.account.accountKey, rowId));

  return (
    <article class="qg-card qg-usage-account" aria-labelledby={titleId()}>
      <header class="qg-card__head">
        <div class="qg-card__identity">
          <ProviderLogo providerId={props.account.providerId} class="qg-card__logo" />
          <h2 class="qg-card__provider qg-usage-account__title" id={titleId()}>
            {props.account.providerLabel}
          </h2>
          <CardAccountMeta
            providerLabel={props.account.providerLabel}
            planLabel={props.account.planLabel}
            accountLabel={props.account.accountLabel}
          />
        </div>
        <Show when={props.info}>{props.info}</Show>
      </header>

      <Show
        when={windows().length > 0}
        fallback={
          <p class="qg-usage-account__empty">
            No quota windows have been observed for this account yet.
          </p>
        }
      >
        <div class="qg-usage-account__windows">
          <For each={windows()}>
            {(window, index) => (
              <UsageWindowChart
                window={window}
                accountLabel={props.account.accountLabel ?? props.account.providerLabel}
                mode={props.mode}
                timeZone={props.timeZone}
                range={props.range}
                nowMs={props.nowMs}
                runway={runwayFor(window.rowId)}
                headingId={`qg-usage-window-${props.index}-${index()}`}
              />
            )}
          </For>
        </div>
      </Show>
    </article>
  );
}
