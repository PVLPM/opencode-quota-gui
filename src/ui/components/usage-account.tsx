import type { JSX } from "solid-js";
import { createMemo, For, Show } from "solid-js";
import type {
  UsageAccount,
  UsageAccountActivity,
  UsageAccountActivityRecorded,
  UsageActivityModelTotals,
  UsageActivitySource,
  UsageRangeKey,
} from "../../contracts/usage";
import { formatExactCount, formatTokenCount } from "../format";
import { groupTokenTotal, planUsageBreakdown, type UsageBreakdownGroup } from "../usage-breakdown";
import {
  harnessLabel,
  type QuotaPercentMode,
  type UsageActivityCardState,
  usageActivityCardState,
  usageActivityStateText,
} from "../usage-model";
import { type UsageRunwayHint, usageRunwayKey } from "../usage-runway";
import { usageWindowKind } from "../usage-step-grid";
import { CardAccountMeta } from "./card-account";
import { CostValue } from "./cost-estimate";
import { ProviderLogo } from "./provider-logo";
import { UsageWindowChart } from "./usage-window-chart";

/** The display name of one recorded-activity source. */
function activitySourceLabel(source: UsageActivitySource): string {
  return source === "opencode" ? "OpenCode" : harnessLabel(source);
}

/**
 * The muted provenance lines under the header: which recorders actually
 * contributed to this card's merged total, and which harness's history could
 * not be read. Only the sources that contributed are named, so a card the local
 * recorder alone feeds says nothing, and the plugin's own recorder is named only
 * when it contributed beside an imported harness.
 */
function usageSourceNotes(activity: UsageAccountActivityRecorded): string[] {
  const notes: string[] = [];
  if (activity.sources.some((source) => source !== "opencode")) {
    const names = activity.sources.map(activitySourceLabel);
    const last = names[names.length - 1] as string;
    const list = names.length === 1 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
    notes.push(`Includes ${list} history`);
  }
  for (const source of activity.unavailableHarnesses ?? []) {
    // A source the running sync can still complete is not unreadable.
    if (source === "opencode" && activity.syncing === true) continue;
    notes.push(`${activitySourceLabel(source)} history could not be read`);
  }
  return notes;
}

/** The four columns of one model row, shared by the flat list and a group. */
function breakdownModelCells(model: UsageActivityModelTotals): JSX.Element {
  return (
    <>
      <span class="qg-usage-breakdown__model-name">{model.modelId}</span>
      <span class="qg-usage-breakdown__tokens" title={formatExactCount(model.tokens.total)}>
        {formatTokenCount(model.tokens.total)} tokens
      </span>
      <CostValue tokens={model.tokens} class="qg-usage-breakdown__cost" label={model.modelId} />
      <span class="qg-usage-breakdown__meta">{formatExactCount(model.stepCount)} steps</span>
    </>
  );
}

/** A group with steps or tokens is recorded; an empty window is not. */
function groupHasRecordedUsage(group: UsageBreakdownGroup): boolean {
  return (
    group.totals !== undefined && (group.totals.stepCount > 0 || groupTokenTotal(group.totals) > 0)
  );
}

/**
 * One Usage card per account, using the Quota card's compact identity header.
 * Every quota window stacks full-width. Each window plots the stored quota
 * history only and reports its own recorded tokens and API-equivalent cost in
 * its own header, over that window's own intervals (D13).
 *
 * The card groups usage per provider, not per harness (owner decision): its
 * recorded total and its one Usage breakdown list merge the local recorder's
 * activity with the imported harness activity that bills the same provider,
 * deduplicated by the store's ownership exclusion. A small muted note under the
 * header names the sources that contributed, so the merge never hides where a
 * number came from; no quota share is ever attributed to a model (D7.2).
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
   * The enrichment is revalidating; the last known numbers stay on screen.
   */
  activityRefreshing?: boolean;
  /**
   * The payload on screen is the host's retained snapshot, so every card's
   * numbers are last known and a background read is replacing them.
   */
  activityStale?: boolean;
  /** The chart read is revalidating its latest balance; it stays on screen. */
  usageRefreshing?: boolean;
}): JSX.Element {
  const windows = () => props.account.windows;
  const titleId = () => `qg-usage-account-${props.index}`;
  const activityState = (): UsageActivityCardState =>
    usageActivityCardState(props.activity, props.activityFailed);
  /** Window totals come from any recorded read; an uncertified one is marked incomplete. */
  const windowActivity = (rowId: string) => {
    const activity = props.activity;
    if (activity === undefined || activity.state !== "recorded") return undefined;
    return activity.windows.find((window) => window.rowId === rowId);
  };
  /**
   * The card's five-hour and weekly windows, whose recorded epochs are the steps a
   * longer plot is read in. A window is its own typed metric, else its row key
   * (`window:five_hour`, `window:week`, or a named bucket ending the same way),
   * never a label.
   */
  const sessionSource = () => windows().find((window) => usageWindowKind(window) === "five_hour");
  const weekSource = () => windows().find((window) => usageWindowKind(window) === "week");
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
   * The numbers on screen were recorded earlier than this chart read: either the
   * whole payload is the host's retained snapshot, or this card was kept from
   * the last read that could certify it. They stay, marked busy, and their
   * intervals are the window's own last known totals.
   */
  const retained = (): boolean =>
    props.activityStale === true || recorded()?.retainedAtMs !== undefined;
  /**
   * A global sync that can still complete this card is running right now. A
   * failed enrichment read is never busy: the sync it reported is gone.
   */
  const syncing = (): boolean => props.activityFailed !== true && recorded()?.syncing === true;
  /**
   * The provenance note exists only when the merged picture needs it: a harness
   * contributed, one that bills this card could not be read, or the readings
   * this card shows are the last known ones because its own read failed.
   */
  const sourceNotes = (): string[] => {
    const activity = recorded();
    if (activity === undefined) {
      // A card whose read failed says so instead of standing silently empty; a
      // card still loading, or one nothing can be recorded for, says nothing.
      return activityState() === "unavailable" ? [usageActivityStateText("unavailable")] : [];
    }
    return [
      ...usageSourceNotes(activity),
      ...(activity.retainedAtMs !== undefined ? [usageActivityStateText("unavailable")] : []),
    ];
  };
  /**
   * The breakdown is the provider's one model list, so it exists exactly when
   * the card's span recorded something to list or total.
   */
  const breakdown = (): UsageAccountActivityRecorded | undefined => {
    const activity = recorded();
    if (activity === undefined) return undefined;
    const tokens = activity.tokens.total + (activity.unidentifiedTokens ?? 0);
    return (activity.models?.length ?? 0) > 0 || tokens > 0 || activity.stepCount > 0
      ? activity
      : undefined;
  };
  /**
   * How the breakdown is laid out: one group per window for `current`, one per
   * billing pool for a finite range, or the card's one flat list.
   */
  const plan = createMemo(() => {
    const activity = recorded();
    if (activity === undefined) return undefined;
    return planUsageBreakdown({
      activity,
      windows: props.account.windows,
      range: props.range,
      retained: retained(),
    });
  });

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

      <Show when={sourceNotes().length > 0}>
        <div class="qg-usage-account__sources">
          <For each={sourceNotes()}>{(note) => <p class="qg-usage-view__note">{note}</p>}</For>
        </div>
      </Show>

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
                sessionSource={sessionSource()}
                weekSource={weekSource()}
                activityRefreshing={props.activityRefreshing === true}
                activityRetained={retained()}
                activitySyncing={syncing()}
                percentRefreshing={props.usageRefreshing === true}
              />
            )}
          </For>
        </div>
      </Show>

      <Show when={breakdown()}>
        {(activity) => (
          <details class="qg-details qg-usage-breakdown">
            <summary>
              Usage breakdown
              <span class="qg-usage-breakdown__meta">
                {formatExactCount(activity().stepCount)} steps ·{" "}
                {formatTokenCount(activity().tokens.total + (activity().unidentifiedTokens ?? 0))}{" "}
                tokens · <CostValue tokens={activity().tokens} /> API-equivalent
                <Show when={activity().incomplete}>
                  <span title="Some tokens are missing, unpriced or have no model identity">
                    {" "}
                    · partial
                  </span>
                </Show>
              </span>
            </summary>
            <div class="qg-usage-breakdown__list">
              <Show
                when={plan()?.flat !== false}
                fallback={
                  <For each={plan()?.groups ?? []}>
                    {(group, groupIndex) => {
                      const headingId = () => `qg-usage-breakdown-${props.index}-${groupIndex()}`;
                      return (
                        <section class="qg-usage-breakdown__group" aria-labelledby={headingId()}>
                          <div class="qg-usage-breakdown__group-head">
                            <h4 class="qg-usage-breakdown__group-title" id={headingId()}>
                              {group.title}
                            </h4>
                            <Show when={groupHasRecordedUsage(group) ? group.totals : undefined}>
                              {(totals) => (
                                <span class="qg-usage-breakdown__group-meta">
                                  {formatExactCount(totals().stepCount)} steps ·{" "}
                                  {formatTokenCount(groupTokenTotal(totals()))} tokens ·{" "}
                                  <CostValue tokens={totals().costed} /> API-equivalent
                                  <Show when={totals().incomplete}>
                                    <span title="Some tokens are missing, unpriced or have no model identity">
                                      {" "}
                                      · partial
                                    </span>
                                  </Show>
                                </span>
                              )}
                            </Show>
                          </div>
                          <Show when={group.models.length > 0}>
                            <ul class="qg-usage-breakdown__rows">
                              <For each={group.models}>
                                {(model) => (
                                  <li class="qg-usage-breakdown__row">
                                    {breakdownModelCells(model)}
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                          <Show when={!groupHasRecordedUsage(group)}>
                            <p class="qg-usage-account__empty">No recorded usage</p>
                          </Show>
                        </section>
                      );
                    }}
                  </For>
                }
              >
                <For each={activity().models ?? []}>
                  {(model) => (
                    <div class="qg-usage-breakdown__row">{breakdownModelCells(model)}</div>
                  )}
                </For>
                <Show when={(activity().models?.length ?? 0) === 0}>
                  <p class="qg-usage-account__empty">No modelled token activity in this range.</p>
                </Show>
              </Show>
              <Show when={(activity().unidentifiedTokens ?? 0) > 0}>
                <p class="qg-usage-breakdown__meta">
                  {formatExactCount(activity().unidentifiedTokens ?? 0)} tokens have no recorded
                  model identity and cannot be priced.
                </p>
              </Show>
            </div>
          </details>
        )}
      </Show>
    </article>
  );
}
