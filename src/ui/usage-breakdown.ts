/**
 * How one Usage card's breakdown is laid out.
 *
 * The card's one model list is a merged, deduplicated total, but it does not
 * say which allowance a model drew on. Quota windows are not independent: a
 * subscription's five-hour and weekly limits draw on one shared pool, while a
 * Vibe allowance and a Studio API budget are separate pools. The host states
 * that grouping per window (its `pool` ordinal, derived from the attribution
 * rules), and this module turns it into groups for display:
 *
 * - `current` shows one group per window, because the windows are the epochs
 *   on screen and each chart has its own header.
 * - A finite range shows one group per pool: the windows of a pool overlap
 *   over the same axis, so their numbers are never summed; the most complete
 *   read is shown instead.
 * - A card with one pool, or a payload recorded before pools existed, keeps
 *   the one flat list.
 *
 * Group totals come from `recordedWindowTotals`, the same summation the chart
 * header prints, so in `current` a group and its chart header always agree.
 */
import {
  addCostedTokens,
  type CostedTokens,
  emptyCostedTokens,
  hasUnpricedTokens,
} from "../contracts/dashboard";
import type { RowId } from "../contracts/identity";
import type {
  UsageAccountActivityRecorded,
  UsageActivityIntervalTotals,
  UsageActivityModelTotals,
  UsageActivityWindowTotals,
  UsageRangeKey,
  UsageWindowSeries,
} from "../contracts/usage";
import { type RecordedWindowTotals, recordedWindowTotals } from "./usage-chart-activity";

/** One headed group of the breakdown. */
export interface UsageBreakdownGroup {
  /** Heading text: a window label, joined pool labels, or the leftover title. */
  title: string;
  /** The group's own totals; absent when nothing was recorded for it. */
  totals?: RecordedWindowTotals;
  /** Model rows under the heading; may be empty while `totals` is not. */
  models: UsageActivityModelTotals[];
}

export interface UsageBreakdownPlan {
  /** True: render the card's one model list exactly as before. */
  flat: boolean;
  groups: UsageBreakdownGroup[];
}

/** Something was recorded in this interval: steps, tokens or unidentified tokens. */
function intervalRecorded(interval: UsageActivityIntervalTotals): boolean {
  return (
    interval.stepCount > 0 || interval.tokens.total > 0 || (interval.unidentifiedTokens ?? 0) > 0
  );
}

/** The token total a group's line prints: named tokens plus unidentified ones. */
export function groupTokenTotal(totals: RecordedWindowTotals): number {
  return totals.costed.total + totals.unidentified;
}

/** One group's totals from its model rows alone (the leftover group). */
function totalsOfModels(models: readonly UsageActivityModelTotals[]): RecordedWindowTotals {
  const costed: CostedTokens = emptyCostedTokens();
  let stepCount = 0;
  for (const model of models) {
    addCostedTokens(costed, model.tokens);
    stepCount += model.stepCount;
  }
  const cost = costed.apiEquivalentCostUsd;
  return {
    tokens: costed.total,
    unidentified: 0,
    incomplete: hasUnpricedTokens(costed) || (costed.total > 0 && cost === null),
    stepCount,
    models: [...models],
    costed,
    ...(cost === null ? {} : { cost }),
    ...(costed.upperBound === true ? { upperBound: true } : {}),
  };
}

/**
 * Plans one card's breakdown. `windows` is the card's own window list, in its
 * display order; it supplies the labels and the plotted intervals the group
 * totals are matched against. Nothing here reads a label to decide a pool.
 */
export function planUsageBreakdown(input: {
  activity: UsageAccountActivityRecorded;
  windows: readonly UsageWindowSeries[];
  range: UsageRangeKey;
  /** The payload is the host's retained snapshot: its intervals are last known. */
  retained: boolean;
}): UsageBreakdownPlan {
  const flat: UsageBreakdownPlan = { flat: true, groups: [] };
  const activityByRow = new Map<RowId, UsageActivityWindowTotals>(
    input.activity.windows.map((window) => [window.rowId, window]),
  );
  const hasRecordedRows = input.activity.windows.some((window) =>
    window.intervals.some(intervalRecorded),
  );
  // Nothing recorded in any window: there is no group to head, so the card
  // keeps its one model list.
  if (!hasRecordedRows) return flat;

  const totalsFor = (rowId: RowId): RecordedWindowTotals | undefined => {
    const activityWindow = activityByRow.get(rowId);
    const chartWindow = input.windows.find((window) => window.rowId === rowId);
    if (activityWindow === undefined || chartWindow === undefined) return undefined;
    return recordedWindowTotals({
      activityWindow,
      plottedIntervals: chartWindow.intervals,
      retained: input.retained,
    });
  };

  let groups: UsageBreakdownGroup[];
  if (input.range === "current") {
    // A window whose usage could not be read has no number under its chart
    // either, so it gets no group: an empty one would claim a measured zero.
    groups = input.windows.flatMap((window) => {
      const totals = totalsFor(window.rowId);
      return totals === undefined ? [] : [{ title: window.label, totals, models: totals.models }];
    });
  } else {
    // A payload recorded before pools existed says nothing about which windows
    // share an allowance, so every window stays its own unknown pool and the
    // card keeps its flat list.
    if (input.activity.windows.every((window) => window.pool === undefined)) return flat;
    const pools = new Map<string, UsageWindowSeries[]>();
    for (const window of input.windows) {
      const activityWindow = activityByRow.get(window.rowId);
      if (activityWindow === undefined) continue;
      const key =
        activityWindow.pool === undefined ? `row:${window.rowId}` : `pool:${activityWindow.pool}`;
      pools.set(key, [...(pools.get(key) ?? []), window]);
    }
    // One pool is the card's whole picture, already in its one merged list.
    if (pools.size <= 1) return flat;
    groups = [...pools.values()].map((windows) => {
      // Windows of a pool overlap, so their numbers are never summed. Each one
      // reads the same steps over the stretch it was observed, and a narrowed
      // row reads only some models of them, so the largest total is the most
      // complete view of the pool. Ties keep the card's window order.
      const totals = windows
        .map((window) => totalsFor(window.rowId))
        .reduce((best, candidate) =>
          candidate !== undefined &&
          (best === undefined || groupTokenTotal(candidate) > groupTokenTotal(best))
            ? candidate
            : best,
        );
      return {
        title: windows.map((window) => window.label).join(" · "),
        ...(totals === undefined ? {} : { totals }),
        models: totals?.models ?? [],
      };
    });
  }

  // No window to head (a payload that does not describe this card's windows):
  // the one merged list is still the card's whole picture.
  if (groups.length === 0) return flat;
  const cardModels = input.activity.models ?? [];
  // A retained window keeps only its sum, not its model rows. The card's own
  // list still has them, so it stays on screen until the read answers.
  const lostRows = groups.some(
    (group) => group.models.length === 0 && (group.totals?.tokens ?? 0) > 0,
  );
  if (cardModels.length > 0 && lostRows) return flat;

  // Whatever the card total counts but no group shows stays visible: models
  // from a window with no verified billing link. Unidentified tokens stay the
  // card's own note below the groups.
  const covered = new Set(groups.flatMap((group) => group.models.map((model) => model.modelId)));
  const leftovers = cardModels.filter((model) => !covered.has(model.modelId));
  if (leftovers.length > 0) {
    groups.push({
      title: "Other recorded usage",
      totals: totalsOfModels(leftovers),
      models: leftovers,
    });
  }
  return { flat: false, groups };
}
