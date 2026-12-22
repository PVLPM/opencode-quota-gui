/**
 * One time step's recorded activity, summed from the intervals that close in it.
 *
 * The enrichment read reports recorded activity per quota interval, and a step
 * of an adaptive time grid holds however many readings — and therefore
 * intervals — the polling produced inside it. Hovering or stepping to a step
 * has to answer for the step, not for whichever interval happens to be first,
 * so the totals are added here: recorded tokens add up, a partial price stays a
 * lower bound if any part of it is unpriced, and the per-model lines merge by
 * model identity so the same model is never printed twice.
 *
 * Nothing is allocated: these are recorded quantities summed over recorded
 * quantities, never a share of the observed change (attribution stays deferred,
 * D7.2). A step that holds one interval is that interval's own totals.
 */
import { addCostedTokens, type CostedTokens, emptyCostedTokens } from "../contracts/dashboard";
import type {
  UsageActivityIntervalTotals,
  UsageActivityModelTotals,
  UsageActivityWindowTotals,
} from "../contracts/usage";
import type { WindowRecordedTotals } from "./usage-model-no-intl";

function sumTokens(entries: readonly CostedTokens[]): CostedTokens {
  const total = emptyCostedTokens();
  for (const entry of entries) addCostedTokens(total, entry);
  return total;
}

/**
 * Merges the models of several intervals by model id, heaviest first, which is
 * the order the tooltip prints and the order its cap expects. As in the host's
 * own list, a model recorded through several providers is one row naming none.
 */
function mergeModels(rows: readonly UsageActivityModelTotals[]): UsageActivityModelTotals[] {
  const merged = new Map<string, UsageActivityModelTotals>();
  for (const row of rows) {
    const existing = merged.get(row.modelId);
    if (existing === undefined) {
      merged.set(row.modelId, {
        modelId: row.modelId,
        ...(row.providerId === undefined ? {} : { providerId: row.providerId }),
        tokens: { ...row.tokens },
        stepCount: row.stepCount,
      });
      continue;
    }
    addCostedTokens(existing.tokens, row.tokens);
    existing.stepCount += row.stepCount;
    if (existing.providerId !== row.providerId) delete existing.providerId;
  }
  return [...merged.values()].sort(
    (left, right) =>
      right.tokens.total - left.tokens.total || left.modelId.localeCompare(right.modelId),
  );
}

/**
 * The step's totals, or `undefined` when no interval closed in it. Its
 * `startMs`/`endMs`/`index` are the step's own, so the merged figure is
 * addressed by the step it answers for rather than by one of its intervals.
 */
export function mergeUsageIntervalActivity(input: {
  entries: readonly UsageActivityIntervalTotals[];
  span: { startMs: number; endMs: number };
  index: number;
}): UsageActivityIntervalTotals | undefined {
  const { entries, span, index } = input;
  if (entries.length === 0) return undefined;
  const unidentifiedTokens = entries.reduce(
    (total, entry) => total + (entry.unidentifiedTokens ?? 0),
    0,
  );
  const models = mergeModels(entries.flatMap((entry) => entry.models ?? []));
  return {
    index,
    startMs: span.startMs,
    endMs: span.endMs,
    tokens: sumTokens(entries.map((entry) => entry.tokens)),
    stepCount: entries.reduce((total, entry) => total + entry.stepCount, 0),
    incomplete: entries.some((entry) => entry.incomplete),
    ...(unidentifiedTokens > 0 ? { unidentifiedTokens } : {}),
    ...(models.length > 0 ? { models } : {}),
  };
}

/** One window's recorded totals, with the details the breakdown group prints. */
export interface RecordedWindowTotals extends WindowRecordedTotals {
  /** Steps recorded in the same matched intervals. */
  stepCount: number;
  /** The matched intervals' model rows, merged by identity, heaviest first. */
  models: UsageActivityModelTotals[];
  /** The matched intervals' merged token stack, for the cost formatter. */
  costed: CostedTokens;
}

/**
 * One window's recorded totals over the intervals that still describe the
 * plotted ones. This is the one summation behind both the chart header and the
 * Usage breakdown group: the header prints `tokens`/`unidentified`/`cost`, the
 * group prints the same numbers plus steps and model rows, and the two can
 * never disagree.
 *
 * A payload whose list shifted since the chart read is not this window's
 * numbers: the two reads carry their own clock, and a finite range clips each
 * interval to `[now - duration, now]`, so an interval at the axis edge
 * legitimately moves by the milliseconds between them: overlapping spans are
 * the same interval, an interval that does not overlap at all is another
 * read's. A dropped interval makes the total a lower bound, and dropping all
 * of them would print no number for a card that recorded plenty.
 *
 * A retained payload is a read from before this plot by definition, so its
 * own intervals are this window's last known totals even where the grid has
 * moved since: every one of them counts, including the whole window when
 * none lines up any more.
 */
export function recordedWindowTotals(input: {
  activityWindow: UsageActivityWindowTotals;
  plottedIntervals: readonly { startMs: number; endMs: number }[];
  retained: boolean;
}): RecordedWindowTotals | undefined {
  const { activityWindow, plottedIntervals, retained } = input;
  let matched = 0;
  let tokens = 0;
  let unidentified = 0;
  let cost = 0;
  let priced = false;
  let incomplete = false;
  let upperBound = false;
  let stepCount = 0;
  const costed = emptyCostedTokens();
  const modelRows: UsageActivityModelTotals[] = [];
  for (const entry of activityWindow.intervals) {
    const plotted = plottedIntervals[entry.index];
    if (plotted !== undefined) {
      if (!retained && (entry.endMs <= plotted.startMs || entry.startMs >= plotted.endMs)) {
        continue;
      }
      matched += 1;
    }
    tokens += entry.tokens.total;
    unidentified += entry.unidentifiedTokens ?? 0;
    incomplete ||= entry.incomplete;
    upperBound ||= entry.tokens.upperBound === true;
    stepCount += entry.stepCount;
    addCostedTokens(costed, entry.tokens);
    modelRows.push(...(entry.models ?? []));
    const usd = entry.tokens.apiEquivalentCostUsd;
    if (typeof usd === "number" && Number.isFinite(usd)) {
      cost += usd;
      priced = true;
    }
  }
  // A payload whose intervals match none of the plotted ones describes another
  // read, not a recorded zero, so it contributes no number at all.
  if (!retained && activityWindow.intervals.length > 0 && matched === 0) return undefined;
  return {
    tokens,
    unidentified,
    incomplete: incomplete || (!retained && matched < plottedIntervals.length),
    stepCount,
    models: mergeModels(modelRows),
    costed,
    ...(priced ? { cost } : {}),
    ...(upperBound ? { upperBound } : {}),
  };
}
