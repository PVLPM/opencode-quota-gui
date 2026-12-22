import type { JSX } from "solid-js";
import { createMemo, For, Show } from "solid-js";
import { orderCardsByPreference } from "../../contracts/card-order";
import type { ProviderCard } from "../../contracts/dashboard";
import type { UsageActivitySnapshot, UsageSnapshot } from "../../contracts/usage";
import type { DisplayPreferences } from "../components/quota-card";
import { EmptyNotice, Skeleton } from "../components/states";
import { UsageAccountCard } from "../components/usage-account";
import { standaloneImportedActivity, UsageImportedSection } from "../components/usage-imported";
import { USAGE_MONITORED_LEGEND_ID, USAGE_MONITORED_LEGEND_TEXT } from "../usage-model";
import { usageRunwayIndex } from "../usage-runway";

/** The view's one caveat legend; it sits below every provider card. */
function UsageLegend(): JSX.Element {
  return (
    <footer class="qg-usage-legend">
      <p id={USAGE_MONITORED_LEGEND_ID}>{USAGE_MONITORED_LEGEND_TEXT}</p>
      <p>Tokens and cost are recorded provider activity; API-equivalent cost is not the charge.</p>
      <p>
        Dots mark each step's latest reading — one per five-hour session, week or month on a long
        window — the tooltip names a monitoring gap, amber dashes project runway, green marks a
        reset, and a neutral mark is a break in the series: a changed identity, a replenished
        allowance or an uncertain boundary.
      </p>
    </footer>
  );
}

/**
 * Usage is a Quota-area view, not Analytics: it reads the stored observation
 * history the existing poll collected, so opening it performs no provider
 * request. One compact card per account; the tab already names the view, so the
 * page keeps no heading and no counts. What the plots and their numbers mean is
 * explained once, in the shared legend below every card, never once per card.
 *
 * Imported harness activity is grouped into the provider card that bills it:
 * the host snapshot builder already merged each card's span of it into the
 * card's own recorded total and its one Usage breakdown, so the view renders a
 * section on its own only when no card of that harness's provider exists at
 * all (`standaloneImportedActivity`) — the import stays visible instead of
 * being dropped. Nothing here names a billing association the payload never
 * recorded.
 */
export function UsageView(props: {
  snapshot: UsageSnapshot;
  preferences: DisplayPreferences;
  /** Already-loaded quota cards supply the same runway data the cards show. */
  cards?: readonly ProviderCard[];
  /** A stale quota payload suppresses that runway, exactly as the cards do. */
  cardsStale?: boolean;
  /**
   * Recorded activity for the same range, from its own read (D13). Absent while
   * that read is loading or after it failed; nothing here waits for it.
   */
  activity?: UsageActivitySnapshot;
  /** The enrichment read failed, so its absence is a state and not a frame. */
  activityFailed?: boolean;
  /**
   * The enrichment is revalidating the payload already on screen. Every card
   * keeps its last known numbers and shows a small spinner beside them.
   */
  activityRefreshing?: boolean;
  /** The chart read is revalidating its latest balance; it keeps showing it. */
  usageRefreshing?: boolean;
}): JSX.Element {
  const runway = createMemo(() => usageRunwayIndex(props.cards, { stale: props.cardsStale }));
  /**
   * Cards follow the same saved order as Quota's, applied here to the received
   * payload on render: a Settings reorder shows at once, before the next quota
   * poll (the backend order stays the fallback). Usage accounts key on
   * `accountKey`, so the shared orderer projects that as the card id.
   */
  const orderedAccounts = createMemo(() =>
    orderCardsByPreference(
      props.snapshot.accounts,
      props.preferences.cardOrder,
      props.preferences.providerOrder,
      (account) => ({ cardId: account.accountKey, providerId: account.providerId }),
    ),
  );
  /** An enrichment payload from another range is not this range's activity. */
  const activity = () =>
    props.activity !== undefined && props.activity.range === props.snapshot.range
      ? props.activity
      : undefined;
  const activityFor = (accountKey: string) =>
    activity()?.accounts.find((entry) => entry.accountKey === accountKey);
  /** A section stands alone only when no card of its provider exists for it. */
  const standalone = createMemo(() =>
    standaloneImportedActivity(activity()?.importedActivity ?? [], props.snapshot.accounts),
  );

  return (
    <section class="qg-section qg-usage-view" aria-label="Usage">
      <Show when={props.snapshot.historyUnavailable}>
        <output class="qg-usage-view__notice">
          Usage history could not be read. Existing observations are unavailable until the history
          database is readable again.
        </output>
      </Show>

      <Show
        when={props.snapshot.accounts.length > 0}
        fallback={
          <EmptyNotice message="No usage history has been collected yet. Open Quota and let the existing provider poll record observations." />
        }
      >
        <div class="qg-usage-accounts">
          <For each={orderedAccounts()}>
            {(account, index) => (
              <UsageAccountCard
                account={account}
                mode={props.preferences.percentMode}
                timeZone={props.snapshot.timeZone}
                range={props.snapshot.range}
                nowMs={props.snapshot.generatedAtMs}
                runwayIndex={runway()}
                index={index()}
                activity={activityFor(account.accountKey)}
                activityFailed={props.activityFailed === true}
                activityRefreshing={props.activityRefreshing === true}
                activityStale={activity()?.stale === true}
                usageRefreshing={props.usageRefreshing === true}
              />
            )}
          </For>
        </div>
      </Show>

      <div class="qg-usage-imported-activity">
        <For each={standalone()}>
          {(section) => (
            <UsageImportedSection activity={section} timeZone={props.snapshot.timeZone} />
          )}
        </For>
      </div>

      <Show when={props.snapshot.accounts.length > 0}>
        <UsageLegend />
      </Show>
    </section>
  );
}

export function UsageLoading(): JSX.Element {
  return (
    <section class="qg-section" aria-label="Usage">
      <Skeleton label="Loading usage history" />
    </section>
  );
}
