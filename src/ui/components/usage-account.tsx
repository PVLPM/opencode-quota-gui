import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import type { UsageAccount, UsageAccountActivity, UsageRangeKey } from "../../contracts/usage";
import {
  type QuotaPercentMode,
  type UsageActivityCardState,
  usageActivityCardState,
  usageActivityLine,
} from "../usage-model";
import { type UsageRunwayHint, usageRunwayKey } from "../usage-runway";
import { CardAccountMeta } from "./card-account";
import { ProviderLogo } from "./provider-logo";
import { UsageWindowChart } from "./usage-window-chart";

/**
 * One Usage card per account, using the Quota card's compact identity header.
 * Every quota window stacks full-width. Each window plots the stored quota
 * history only: the view claims no model attribution at all, so the card
 * carries no breakdown and no estimate row.
 *
 * The one recorded-activity line under the header is read from the separate
 * enrichment payload (D13) and is scoped exactly as far as it can prove: this
 * account alone, or every account of the provider. It never claims to explain
 * the observed change.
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
  /** This card's recorded-activity entry; absent until the enrichment lands. */
  activity?: UsageAccountActivity;
  /** The enrichment read failed, so absence is a state, not a loading frame. */
  activityFailed: boolean;
}): JSX.Element {
  const windows = () => props.account.windows;
  const titleId = () => `qg-usage-account-${props.index}`;
  const activityState = (): UsageActivityCardState =>
    usageActivityCardState(props.activity, props.activityFailed);
  const activityLine = () =>
    usageActivityLine({
      record: props.activity,
      failed: props.activityFailed,
      providerLabel: props.account.providerLabel,
    });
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
        <Show when={props.info}>{props.info}</Show>
      </header>

      <p
        class={
          activityLine().muted
            ? "qg-usage-account__activity qg-usage-account__activity--muted"
            : "qg-usage-account__activity"
        }
        data-activity-state={activityState()}
      >
        {activityLine().text}
      </p>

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
