import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import type { UsageAccount, UsageAccountActivity, UsageRangeKey } from "../../contracts/usage";
import {
  type QuotaPercentMode,
  type UsageActivityCardState,
  usageActivityCardState,
} from "../usage-model";
import { type UsageRunwayHint, usageRunwayKey } from "../usage-runway";
import { CardAccountMeta } from "./card-account";
import { ProviderLogo } from "./provider-logo";
import { UsageWindowChart } from "./usage-window-chart";

/**
 * One Usage card per account, using the Quota card's compact identity header.
 * Every quota window stacks full-width. Each window plots the stored quota
 * history only: the view claims no model attribution at all, so the card
 * carries neither a breakdown nor an estimate row.
 *
 * Recorded tokens and their API-equivalent cost are reported per window, in
 * that window's own header, over that window's own intervals (D13). What the
 * numbers mean is explained once, in the view's shared legend, not per card.
 */
export function UsageAccountCard(props: {
  account: UsageAccount;
  mode: QuotaPercentMode;
  timeZone: string;
  range: UsageRangeKey;
  nowMs: number;
  runwayIndex?: ReadonlyMap<string, UsageRunwayHint>;
  index: number;
  /** This card's recorded-activity entry; absent until the enrichment lands. */
  activity?: UsageAccountActivity;
  /** The enrichment read failed, so absence is a state, not a loading frame. */
  activityFailed: boolean;
}): JSX.Element {
  const windows = () => props.account.windows;
  const titleId = () => `qg-usage-account-${props.index}`;
  const activityState = (): UsageActivityCardState =>
    usageActivityCardState(props.activity, props.activityFailed);
  /** Window totals only exist for a certified read; both reads derive the rows. */
  const windowActivity = (rowId: string) => {
    const activity = props.activity;
    if (activity === undefined || activity.state !== "recorded") return undefined;
    return activity.windows.find((window) => window.rowId === rowId);
  };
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
                activityWindow={windowActivity(window.rowId)}
                activityState={activityState()}
              />
            )}
          </For>
        </div>
      </Show>
    </article>
  );
}
