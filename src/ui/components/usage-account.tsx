import type { JSX } from "solid-js";
import { For, Show } from "solid-js";
import type {
  UsageAccount,
  UsageAccountActivity,
  UsageAccountActivityRecorded,
  UsageImportedActivity,
  UsageRangeKey,
} from "../../contracts/usage";
import { formatExactCount, formatTokenCount } from "../format";
import {
  harnessLabel,
  type QuotaPercentMode,
  type UsageActivityCardState,
  usageActivityCardState,
} from "../usage-model";
import { type UsageRunwayHint, usageRunwayKey } from "../usage-runway";
import { CardAccountMeta } from "./card-account";
import { CostValue } from "./cost-estimate";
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
  /**
   * The card's own recorded activity, when the enrichment answered for it.
   * Every state other than `recorded` is an absence, never a recorded zero.
   */
  const recorded = (): UsageAccountActivityRecorded | undefined => {
    const activity = props.activity;
    return activity !== undefined && activity.state === "recorded" ? activity : undefined;
  };
  /**
   * The collapsed summary names what it holds, so the drawer is identifiable:
   * the local recorder first when it recorded anything, then the harnesses.
   */
  const breakdownNames = (): string =>
    [
      ...(recorded() === undefined ? [] : ["OpenCode"]),
      ...(props.importedActivity ?? []).map((section) => harnessLabel(section.harness)),
    ].join(", ");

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
            <span class="qg-usage-breakdown__meta">{breakdownNames()}</span>
          </summary>
          <div class="qg-usage-breakdown__harnesses">
            <Show when={recorded()}>
              {(activity) => <UsageOpenCodeRecorded activity={activity()} />}
            </Show>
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

/**
 * The card's own recorded activity: the tokens OpenCode logged through the
 * runtime provider ids that bill this account (`ATTRIBUTION_RUNTIME_IDS`), with
 * their API-equivalent cost. It is the local recorder's side of the breakdown,
 * beside the imported harnesses, and it carries no model rows because model
 * attribution is deferred — the totals are the whole claim.
 */
function UsageOpenCodeRecorded(props: { activity: UsageAccountActivityRecorded }): JSX.Element {
  const tokens = () => props.activity.tokens;
  const total = () => tokens().total + (props.activity.unidentifiedTokens ?? 0);

  return (
    // biome-ignore lint/a11y/useSemanticElements: a harness row of the breakdown is a labelled group inside the card's own disclosure; a fieldset would add a form frame and a legend the drawer already states.
    <div
      class="qg-usage-breakdown__harness"
      data-usage-recorded="opencode"
      role="group"
      aria-label="Recorded by OpenCode — tokens and API-equivalent cost, not attributed to quota"
    >
      <header class="qg-usage-breakdown__harness-head">
        <div class="qg-card__identity">
          <ProviderLogo providerId="opencode" class="qg-card__logo" />
          <h3 class="qg-usage-breakdown__harness-name">OpenCode</h3>
          <span class="qg-usage-breakdown__meta">recorded</span>
        </div>
      </header>

      <p class="qg-usage-view__note">
        {formatExactCount(props.activity.stepCount)} steps · {formatTokenCount(total())} tokens ·" "
        <CostValue tokens={tokens()} /> API-equivalent
        <Show when={props.activity.incomplete}>
          <span title="Some tokens are unpriced or have no model identity"> · partial</span>
        </Show>
      </p>
    </div>
  );
}
