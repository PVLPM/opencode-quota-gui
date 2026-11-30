import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import type {
  UsageAccount,
  UsageAccountActivity,
  UsageImportedActivity,
  UsageRangeKey,
} from "../../contracts/usage";
import {
  harnessLabel,
  type QuotaPercentMode,
  type UsageActivityCardState,
  usageActivityCardState,
} from "../usage-model";
import { type UsageRunwayHint, usageRunwayKey } from "../usage-runway";
import { CardAccountMeta } from "./card-account";
import { ProviderLogo } from "./provider-logo";
import { UsageImportedSection } from "./usage-imported";
import { UsageWindowChart } from "./usage-window-chart";

/**
 * One Usage card per account, using the Quota card's compact identity header.
 * Every quota window stacks full-width. Each window plots the stored quota
 * history only and reports its own recorded tokens and API-equivalent cost in
 * its own header, over that window's own intervals (D13).
 *
 * Imported harness activity that provably belongs to this account joins the
 * card as one collapsed Usage breakdown: the harnesses keep their own marks,
 * names, recorded tokens and model/effort rows, and stay recorded evidence that
 * is never attributed to this card's quota. Harness activity no single card can
 * own stays a standalone section of its own. What the numbers mean is explained
 * once, in the view's shared legend, not per card.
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
  /**
   * Imported harness sections this card provably owns, already placed by
   * `partitionImportedActivity`; absent or empty when the card owns none.
   */
  importedActivity?: readonly UsageImportedActivity[];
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
  /** The collapsed summary names what it holds, so the drawer is identifiable. */
  const importedNames = (): string =>
    (props.importedActivity ?? []).map((section) => harnessLabel(section.harness)).join(", ");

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

      <Show when={(props.importedActivity?.length ?? 0) > 0}>
        <details class="qg-details qg-usage-breakdown">
          <summary>
            Usage breakdown
            <span class="qg-usage-breakdown__meta">{importedNames()}</span>
          </summary>
          <div class="qg-usage-breakdown__harnesses">
            <For each={props.importedActivity}>
              {(section) => (
                <UsageImportedSection activity={section} timeZone={props.timeZone} nested />
              )}
            </For>
          </div>
        </details>
      </Show>
    </article>
  );
}
