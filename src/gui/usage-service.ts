/**
 * Host-side Usage snapshot builder (v1.4.0 workstream E/F).
 *
 * Reads the recorder's quota-history database and derives one
 * `UsageWindowSeries` per stored series (`usage-intervals.ts`). It never polls a
 * provider, never starts the analytics worker and never awaits one: opening
 * Usage reads the plugin's own SQLite history plus the live cards' display
 * labels.
 *
 * Model attribution (D7/D8) is deferred to v1.5.0 and is not computed here.
 * Every interval therefore reports its observed burn as unattributed and
 * `models` stays empty, with no `activity` and no `breakdown` rows. That is the
 * deferred state, not a failed read, so `activityUnavailable` is never set for
 * it. `unattributedReason` stays absent rather than `no-activity`: no activity
 * read happened, so no reason may be claimed.
 *
 * Imported Claude Code / Codex activity (D10) is still reported, from the
 * plugin's own SQLite store, as separate `importedActivity` sections; it never
 * touches analytics, quota intervals or the model dictionary.
 *
 * Account/plan labels are identity-bearing and therefore come only from the
 * current live cards. A stored account without a live card gets a neutral label
 * derived from its opaque card hash; stored account/plan labels are never shown.
 */
import { existsSync } from "node:fs";

import { isPresentationDuplicate } from "../contracts/card-visibility.js";
import type {
  AccountingMetric,
  CostedTokens,
  ProviderCard,
  QuotaCardRow,
} from "../contracts/dashboard.js";
import type { CardId, RowId } from "../contracts/identity.js";
import type {
  UsageAccount,
  UsageBreakdownRow,
  UsageImportedActivity,
  UsageQuery,
  UsageRangeKey,
  UsageSnapshot,
  UsageSource,
  UsageWindowSeries,
} from "../contracts/usage.js";
import type {
  UsageActivityEntry,
  UsageActivityQuery,
  UsageActivityResult,
} from "../contracts/usage-activity.js";
import { getGuiPrivateStatePath } from "../lib/private-state-paths.js";
import { hasUnconfirmedUsageAccountContinuity } from "../lib/provider-metadata.js";
import {
  openUsageStoreReadOnly,
  USAGE_IMPORT_PROVIDER_IDS,
  type UsageHistorySlice,
  type UsageReadStore,
  type UsageSeriesInfo,
  type UsageStoredRun,
} from "../lib/usage-store.js";
import { resolveHostTimeZone } from "./time-zone.js";
import type { UsageImportStatus } from "./usage-import-service.js";
import {
  buildUsageWindowSeries,
  type UsageAxisInput,
  type UsageConflictPoint,
  usagePointsFromRuns,
} from "./usage-intervals.js";
import { USAGE_HISTORY_FILE } from "./usage-recorder.js";

const FINITE_RANGE_MS: Readonly<Record<"24h" | "7d" | "30d", number>> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

/** Inverse of the store's fixed import provider mapping; sections stay per harness. */
const IMPORTED_HARNESS_BY_PROVIDER: Readonly<Record<string, "claude-code" | "codex">> = {
  [USAGE_IMPORT_PROVIDER_IDS["claude-code"]]: "claude-code",
  [USAGE_IMPORT_PROVIDER_IDS.codex]: "codex",
};

const ZERO_TOKENS: CostedTokens = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
  total: 0,
  // Nothing has been priced yet. `null` is the "no priced rows" sentinel;
  // adding any priced row replaces it with its cost.
  apiEquivalentCostUsd: null,
  unpricedTokens: 0,
  unknownTokens: 0,
};

const EMPTY_SLICE: UsageHistorySlice = {
  series: [],
  runs: [],
  preceding: [],
  interruptions: [],
  conflicts: [],
  presenceSpans: [],
};

export interface UsageSnapshotBuilderOptions {
  /** Test/embedding seam: an already-open read store; the builder never closes it. */
  store?: UsageReadStore;
  /** Private usage-history database path; defaults to the recorder's path. */
  path?: string;
  /** Recorder import status; absent reports both harnesses disabled. */
  importStatus?: () => Promise<UsageImportStatus[]>;
  /** Imported Claude Code activity, shown as separate recorded activity only. */
  importedActivity?: (query: UsageActivityQuery) => Promise<UsageActivityResult>;
  now?: () => number;
  timeZone?: string;
  /** Current quota cards, for display labels only. Must never start a poll. */
  latestQuotaCards?: () => ProviderCard[] | undefined;
}

export interface UsageSnapshotBuilder {
  usage(query: UsageQuery): Promise<UsageSnapshot>;
}

interface WindowPlan {
  series: UsageSeriesInfo;
  metric?: AccountingMetric;
  cardRow?: QuotaCardRow;
}

interface SeriesGroup {
  cardId: string;
  providerId: string;
  providerLabel: string;
  source: UsageSource;
  plans: WindowPlan[];
  runsBySeries: ReadonlyMap<string, UsageStoredRun[]>;
}

interface WorkingAccount {
  cardId: string;
  providerId: string;
  providerLabel: string;
  planLabel?: string;
  accountLabel?: string;
  source: UsageSource;
  windows: UsageWindowSeries[];
}

function finiteDuration(range: UsageRangeKey): number | undefined {
  return range === "24h" || range === "7d" || range === "30d" ? FINITE_RANGE_MS[range] : undefined;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Provider, model, then effort with unknown effort last. */
function compareModelIdentity(
  left: { providerId: string; modelId: string; effort?: string },
  right: { providerId: string; modelId: string; effort?: string },
): number {
  if (left.providerId !== right.providerId) return compareIds(left.providerId, right.providerId);
  if (left.modelId !== right.modelId) return compareIds(left.modelId, right.modelId);
  if (left.effort === right.effort) return 0;
  if (left.effort === undefined) return 1;
  if (right.effort === undefined) return -1;
  return compareIds(left.effort, right.effort);
}

function metricRank(metric: AccountingMetric | undefined): number {
  if (metric?.kind === "named") return 5;
  if (metric?.kind !== "window") return 6;
  const order: Partial<Record<string, number>> = {
    five_hour: 0,
    day: 1,
    week: 2,
    month: 3,
  };
  return order[metric.window] ?? 4;
}

/** Parse the stored last-seen metric; a malformed value is ignored, never trusted. */
function storedMetric(series: UsageSeriesInfo): AccountingMetric | undefined {
  if (series.metricJson === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(series.metricJson);
    if (typeof value !== "object" || value === null) return undefined;
    const kind = (value as { kind?: unknown }).kind;
    if (kind === "aggregate" || kind === "window" || kind === "component" || kind === "named") {
      return value as AccountingMetric;
    }
  } catch {
    // fall through to card metadata
  }
  return undefined;
}

function neutralAccountLabel(providerLabel: string, cardId: string): string {
  const separator = cardId.indexOf(":");
  const hash = separator >= 0 ? cardId.slice(separator + 1) : cardId;
  // Identity-less imports are scoped per session (`<source>:unknown:<session>`):
  // name them as an unknown account and tell the sessions apart by their hash.
  if (hash === "unknown" || hash.startsWith("unknown:")) {
    const session = hash.slice("unknown:".length);
    return session.length > 0
      ? `${providerLabel} unknown account ${session.slice(0, 6)}`
      : `${providerLabel} unknown account`;
  }
  return `${providerLabel} account ${hash.slice(0, 6)}`;
}

function orderPlans(plans: readonly WindowPlan[], card: ProviderCard | undefined): WindowPlan[] {
  const position = new Map<string, number>(
    card?.rows.map((row, index) => [row.rowId, index]) ?? [],
  );
  return [...plans].sort((left, right) => {
    const leftPosition = position.get(left.series.rowId);
    const rightPosition = position.get(right.series.rowId);
    if (leftPosition !== undefined || rightPosition !== undefined) {
      if (leftPosition === undefined) return 1;
      if (rightPosition === undefined) return -1;
      if (leftPosition !== rightPosition) return leftPosition - rightPosition;
    }
    const byMetric = metricRank(left.metric) - metricRank(right.metric);
    return byMetric !== 0 ? byMetric : compareIds(left.series.rowId, right.series.rowId);
  });
}

function groupSeries(
  slice: UsageHistorySlice,
  cards: readonly ProviderCard[],
): { groups: SeriesGroup[]; cardById: Map<string, ProviderCard> } {
  const cardById = new Map<string, ProviderCard>(cards.map((card) => [card.cardId, card] as const));
  const runsBySeries = new Map<string, UsageStoredRun[]>();
  for (const run of slice.runs) {
    const runs = runsBySeries.get(run.seriesId);
    if (runs === undefined) runsBySeries.set(run.seriesId, [run]);
    else runs.push(run);
  }
  const groups = new Map<string, SeriesGroup>();
  for (const series of slice.series) {
    let group = groups.get(series.cardId);
    if (group === undefined) {
      group = {
        cardId: series.cardId,
        providerId: series.providerId,
        providerLabel: series.providerLabel,
        source: series.source,
        plans: [],
        runsBySeries,
      };
      groups.set(series.cardId, group);
    }
    const cardRow = cardById.get(series.cardId)?.rows.find((row) => row.rowId === series.rowId);
    const metric = storedMetric(series) ?? cardRow?.metric;
    group.plans.push({
      series,
      ...(metric !== undefined ? { metric } : {}),
      ...(cardRow ? { cardRow } : {}),
    });
  }
  return { groups: [...groups.values()], cardById };
}

function optionalSum(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left + right;
}

const COSTED_TOKEN_KEYS = [
  "input",
  "output",
  "reasoning",
  "cacheRead",
  "cacheWrite",
  "total",
  "unpricedTokens",
  "unknownTokens",
] as const;

function combinedTokens(left: CostedTokens, right: CostedTokens): CostedTokens {
  const total = { ...left };
  for (const key of COSTED_TOKEN_KEYS) total[key] = left[key] + right[key];
  // Mirror the dashboard's CostedTokens semantics: partial pricing sums every
  // available cost and reports remaining tokens as unpriced/unknown; `null`
  // means no row in this total was priced at all.
  if (left.apiEquivalentCostUsd === null && right.apiEquivalentCostUsd === null) {
    total.apiEquivalentCostUsd = null;
  } else {
    total.apiEquivalentCostUsd =
      (left.apiEquivalentCostUsd ?? 0) + (right.apiEquivalentCostUsd ?? 0);
  }
  const recordedCostUsd = optionalSum(left.recordedCostUsd, right.recordedCostUsd);
  if (recordedCostUsd !== undefined) total.recordedCostUsd = recordedCostUsd;
  const recordedCostTokens = optionalSum(left.recordedCostTokens, right.recordedCostTokens);
  if (recordedCostTokens !== undefined) total.recordedCostTokens = recordedCostTokens;
  return total;
}

export function createUsageSnapshotBuilder(
  options: UsageSnapshotBuilderOptions = {},
): UsageSnapshotBuilder {
  const now = options.now ?? Date.now;
  const timeZone = options.timeZone ?? resolveHostTimeZone();
  const path = options.path ?? getGuiPrivateStatePath(USAGE_HISTORY_FILE);

  async function readSlice(
    range: UsageRangeKey,
    nowMs: number,
  ): Promise<{ slice: UsageHistorySlice; historyUnavailable: boolean }> {
    const duration = finiteDuration(range);
    const span =
      duration === undefined
        ? { startMs: 0, endMs: Number.MAX_SAFE_INTEGER }
        : { startMs: nowMs - duration, endMs: nowMs };
    const store = options.store;
    if (store !== undefined) {
      try {
        return {
          slice: range === "current" ? store.queryLatestEpochs() : store.query(span),
          historyUnavailable: false,
        };
      } catch {
        return { slice: EMPTY_SLICE, historyUnavailable: true };
      }
    }
    // A missing file is a fresh install, not an error. An existing but
    // unreadable store is reported so the UI can distinguish it from "no
    // history collected yet" while still showing the (empty) view.
    if (!existsSync(path)) return { slice: EMPTY_SLICE, historyUnavailable: false };
    try {
      const opened = await openUsageStoreReadOnly(path);
      try {
        return {
          slice: range === "current" ? opened.queryLatestEpochs() : opened.query(span),
          historyUnavailable: false,
        };
      } finally {
        opened.close();
      }
    } catch {
      return { slice: EMPTY_SLICE, historyUnavailable: true };
    }
  }

  function latestCards(): readonly ProviderCard[] {
    try {
      return options.latestQuotaCards?.() ?? [];
    } catch {
      return [];
    }
  }

  function buildAccounts(
    slice: UsageHistorySlice,
    range: UsageRangeKey,
    nowMs: number,
    span: { startMs: number; endMs: number } | undefined,
  ): WorkingAccount[] {
    const cards = latestCards();
    const { groups, cardById } = groupSeries(slice, cards);
    const conflictsBySeries = new Map<string, UsageConflictPoint[]>();
    for (const conflict of slice.conflicts) {
      const list = conflictsBySeries.get(conflict.seriesId) ?? [];
      list.push({ atMs: conflict.atMs, remainingPercent: conflict.remainingPercent });
      conflictsBySeries.set(conflict.seriesId, list);
    }
    // For `current` the reader also returns the run that opened each series'
    // latest epoch, so a proven exact reset can fix the window start.
    const precedingBySeries = new Map(slice.preceding.map((run) => [run.seriesId, run] as const));
    const cardRank = new Map<string, number>(
      cards.map((card, index) => [card.cardId, index] as const),
    );

    groups.sort((left, right) => {
      const leftRank = cardRank.get(left.cardId) ?? Number.POSITIVE_INFINITY;
      const rightRank = cardRank.get(right.cardId) ?? Number.POSITIVE_INFINITY;
      if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1;
      return compareIds(left.providerId, right.providerId) || compareIds(left.cardId, right.cardId);
    });

    const axis: UsageAxisInput = {
      range,
      nowMs,
      ...(span !== undefined ? { span } : {}),
    };

    const accounts: WorkingAccount[] = [];
    for (const group of groups) {
      const card = cardById.get(group.cardId);
      // A card that another card stands in for belongs to the same billing
      // account, so this list names that account once. Its rows stay recorded
      // under its own id and return the moment the provider stops marking it.
      if (card !== undefined && isPresentationDuplicate(card)) continue;
      const providerLabel = card?.providerLabel ?? group.providerLabel;
      const account: WorkingAccount = {
        cardId: group.cardId,
        providerId: group.providerId,
        providerLabel,
        // Live cards are the only source of identity-bearing labels. Stored
        // account/plan labels are never displayed (they may contain emails).
        ...(card?.accountLabel !== undefined
          ? { accountLabel: card.accountLabel }
          : card === undefined
            ? { accountLabel: neutralAccountLabel(providerLabel, group.cardId) }
            : {}),
        ...(card?.planLabel !== undefined ? { planLabel: card.planLabel } : {}),
        source: group.source,
        windows: [],
      };

      for (const plan of orderPlans(group.plans, card)) {
        const conflicts = conflictsBySeries.get(plan.series.rowId);
        const stored = group.runsBySeries.get(plan.series.rowId) ?? [];
        // `current` also receives the run that opened the latest epoch: the
        // derivation slices it off again, and keeps it only as evidence for a
        // proven exact window start.
        const preceding =
          range === "current" ? precedingBySeries.get(plan.series.rowId) : undefined;
        account.windows.push(
          buildUsageWindowSeries(
            {
              rowId: plan.series.rowId as RowId,
              label: plan.cardRow?.label ?? plan.series.label,
              ...(plan.metric !== undefined ? { metric: plan.metric } : {}),
              measurement: plan.series.measurement,
              source: plan.series.source,
              points: usagePointsFromRuns(
                preceding === undefined ? stored : [preceding, ...stored],
              ),
              ...(conflicts !== undefined ? { conflicts } : {}),
              ...(hasUnconfirmedUsageAccountContinuity(group.providerId)
                ? { accountContinuity: "unconfirmed" as const }
                : {}),
            },
            axis,
          ),
        );
      }
      accounts.push(account);
    }

    return accounts;
  }

  /** Model-first rows for one imported harness; never merged into attribution. */
  function importedModels(entries: readonly UsageActivityEntry[]): UsageBreakdownRow[] {
    const models = new Map<string, UsageBreakdownRow>();
    for (const entry of entries) {
      const modelKey = `${entry.providerId}\u0000${entry.modelId}`;
      let model = models.get(modelKey);
      if (model === undefined) {
        model = {
          providerId: entry.providerId,
          modelId: entry.modelId,
          tokens: { ...ZERO_TOKENS },
          stepCount: 0,
          efforts: [],
        };
        models.set(modelKey, model);
      }
      model.tokens = combinedTokens(model.tokens, entry.tokens);
      model.stepCount += entry.stepCount;
      const effortKey = entry.effort ?? "";
      let effort = model.efforts.find((item) => (item.effort ?? "") === effortKey);
      if (effort === undefined) {
        effort = {
          ...(entry.effort === undefined ? {} : { effort: entry.effort }),
          tokens: { ...ZERO_TOKENS },
          stepCount: 0,
        };
        model.efforts.push(effort);
      }
      effort.tokens = combinedTokens(effort.tokens, entry.tokens);
      effort.stepCount += entry.stepCount;
    }
    return [...models.values()].sort(compareModelIdentity);
  }

  function importedSection(
    harness: UsageImportedActivity["harness"],
    entries: readonly UsageActivityEntry[],
    span: { startMs: number; endMs: number },
  ): UsageImportedActivity | undefined {
    const models = importedModels(entries);
    if (models.length === 0) return undefined;
    // The query span is an envelope. For Lifetime it starts at the epoch, so
    // report the actual recorded range when the read carried timestamps.
    let firstAtMs: number | undefined;
    let lastAtMs: number | undefined;
    for (const entry of entries) {
      if (entry.firstAtMs !== undefined) {
        firstAtMs =
          firstAtMs === undefined ? entry.firstAtMs : Math.min(firstAtMs, entry.firstAtMs);
      }
      if (entry.lastAtMs !== undefined) {
        lastAtMs = lastAtMs === undefined ? entry.lastAtMs : Math.max(lastAtMs, entry.lastAtMs);
      }
    }
    const sectionSpan =
      firstAtMs !== undefined && lastAtMs !== undefined && lastAtMs >= firstAtMs
        ? { startMs: firstAtMs, endMs: lastAtMs }
        : span;
    let totals = { ...ZERO_TOKENS };
    let stepCount = 0;
    let incomplete = false;
    for (const model of models) {
      totals = combinedTokens(totals, model.tokens);
      stepCount += model.stepCount;
      if (
        model.tokens.apiEquivalentCostUsd === null ||
        model.tokens.unpricedTokens > 0 ||
        model.tokens.unknownTokens > 0
      ) {
        incomplete = true;
      }
    }
    return { harness, span: sectionSpan, models, totals, stepCount, incomplete };
  }

  /**
   * Imported activity is its own source-labelled section over the requested
   * range. It never touches quota intervals, attribution weights or `models`.
   */
  async function loadImportedActivity(
    imports: readonly UsageImportStatus[],
    span: { startMs: number; endMs: number } | undefined,
  ): Promise<UsageImportedActivity[]> {
    const read = options.importedActivity;
    if (read === undefined || span === undefined) return [];
    const enabled = imports.filter((entry) => entry.enabled);
    if (enabled.length === 0) return [];
    try {
      const result = await read({
        intervals: [span],
        providerIds: [...new Set(enabled.map((entry) => USAGE_IMPORT_PROVIDER_IDS[entry.harness]))],
      });
      const part = result.intervals[0];
      if (part === undefined || part.startMs !== span.startMs || part.endMs !== span.endMs) {
        return [];
      }
      const byHarness = new Map<UsageImportedActivity["harness"], UsageActivityEntry[]>();
      for (const entry of part.entries) {
        const harness = IMPORTED_HARNESS_BY_PROVIDER[entry.providerId];
        if (harness === undefined) continue;
        const list = byHarness.get(harness);
        if (list === undefined) byHarness.set(harness, [entry]);
        else list.push(entry);
      }
      const sections: UsageImportedActivity[] = [];
      for (const harness of ["claude-code", "codex"] as const) {
        const entries = byHarness.get(harness);
        if (entries === undefined) continue;
        const section = importedSection(harness, entries, span);
        if (section !== undefined) sections.push(section);
      }
      return sections;
    } catch {
      // Imported activity is additive; a failure never hides quota history.
      return [];
    }
  }

  /** `current` has no snapshot span, so cover the union of its window axes. */
  function importedSpan(
    range: UsageRangeKey,
    span: { startMs: number; endMs: number } | undefined,
    nowMs: number,
    accounts: readonly WorkingAccount[],
  ): { startMs: number; endMs: number } | undefined {
    if (span !== undefined) return span;
    // Lifetime is all imported history, not the union of whatever quota
    // windows happen to exist. This also lets an import-only user see it.
    if (range === "lifetime") return { startMs: 0, endMs: nowMs };
    let startMs: number | undefined;
    let endMs: number | undefined;
    for (const account of accounts) {
      for (const window of account.windows) {
        const axis = window.axis;
        startMs = startMs === undefined ? axis.startMs : Math.min(startMs, axis.startMs);
        endMs = endMs === undefined ? axis.endMs : Math.max(endMs, axis.endMs);
      }
    }
    if (startMs === undefined || endMs === undefined || endMs <= startMs) return undefined;
    return { startMs, endMs };
  }

  function disabledImports(): UsageImportStatus[] {
    return [
      { harness: "claude-code", enabled: false, status: "disabled" },
      { harness: "codex", enabled: false, status: "disabled" },
    ];
  }

  async function importStatus(): Promise<UsageImportStatus[]> {
    if (options.importStatus === undefined) return disabledImports();
    try {
      return await options.importStatus();
    } catch {
      return disabledImports();
    }
  }

  return {
    async usage(query): Promise<UsageSnapshot> {
      const nowMs = now();
      const duration = finiteDuration(query.range);
      const span = duration === undefined ? undefined : { startMs: nowMs - duration, endMs: nowMs };
      const { slice, historyUnavailable } = await readSlice(query.range, nowMs);
      const imports = await importStatus();
      const accounts = buildAccounts(slice, query.range, nowMs, span);
      // Imported activity reads the plugin's own store only. Nothing here waits
      // for analytics: attribution is deferred (D7.2), so opening Usage never
      // starts or blocks on the analytics worker.
      const importedActivity = await loadImportedActivity(
        imports,
        importedSpan(query.range, span, nowMs, accounts),
      );

      return {
        generatedAtMs: nowMs,
        range: query.range,
        timeZone,
        ...(span !== undefined ? { span } : {}),
        accounts: accounts.map((account) => {
          const output: UsageAccount = {
            accountKey: account.cardId as CardId,
            providerId: account.providerId,
            providerLabel: account.providerLabel,
            ...(account.planLabel !== undefined ? { planLabel: account.planLabel } : {}),
            ...(account.accountLabel !== undefined ? { accountLabel: account.accountLabel } : {}),
            source: account.source,
            windows: account.windows,
          };
          return output;
        }),
        // Attribution is deferred to v1.5.0: an empty dictionary, no per-interval
        // activity and no breakdown rows are the deferred state, never a failure.
        models: [],
        imports,
        ...(historyUnavailable ? { historyUnavailable: true as const } : {}),
        importedActivity,
      };
    },
  };
}
