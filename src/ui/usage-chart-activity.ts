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
import type { UsageActivityIntervalTotals, UsageActivityModelTotals } from "../contracts/usage";

function sumTokens(entries: readonly CostedTokens[]): CostedTokens {
  const total = emptyCostedTokens();
  for (const entry of entries) addCostedTokens(total, entry);
  return total;
}

function modelKey(row: UsageActivityModelTotals): string {
  return `${row.providerId ?? ""}\u0000${row.modelId}`;
}

/**
 * Merges the models of several intervals by identity, heaviest first, which is
 * the order the tooltip prints and the order its cap expects.
 */
function mergeModels(rows: readonly UsageActivityModelTotals[]): UsageActivityModelTotals[] {
  const merged = new Map<string, UsageActivityModelTotals>();
  for (const row of rows) {
    const key = modelKey(row);
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, {
        modelId: row.modelId,
        ...(row.providerId === undefined ? {} : { providerId: row.providerId }),
        tokens: { ...row.tokens },
        stepCount: row.stepCount,
      });
      continue;
    }
    addCostedTokens(existing.tokens, row.tokens);
    existing.stepCount += row.stepCount;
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
