/**
 * Host-side Usage snapshot builder (v1.4.0 workstream E/F; D13 enrichment).
 *
 * Two independent reads, deliberately:
 *
 * - `usage()` derives one `UsageWindowSeries` per stored series
 *   (`usage-intervals.ts`) from the recorder's quota-history database. It never
 *   polls a provider, never starts or awaits the analytics worker and never
 *   reads imported activity, so opening Usage paints immediately (6–15 ms on the
 *   owner's history).
 * - `activity()` adds the recorded tokens and their API-equivalent cost
 *   afterwards, from the analytics worker interval query and the importer's own
 *   priced activity. It may be slow on a cold worker and is a separate RPC,
 *   cache key and refresh path, so it can never delay the chart read.
 *
 * Neither read allocates quota burn to a model or an account: model attribution
 * is deferred to v1.5.0 (D7.2), and `usage()` still reports the deferred shape —
 * `models: []`, no per-interval `activity`, no `breakdown` rows,
 * `attributedBurnPercentPoints` 0. That is the deferred state, not a failed
 * read, so `activityUnavailable` is never set for it.
 *
 * `activity()` counts each recorded step once. It queries the analytics worker
 * per provider over the elementary segments that partition the union of that
 * provider's quota-window axes, so overlapping windows are never summed; a card
 * total is the sum of those segments once, and an interval total is the sum of
 * the segments inside that interval. It labels the totals `account` only when
 * the card was the provider's sole observed account for the whole span (D8
 * presence spans), and `provider` otherwise. Imported Claude Code / Codex
 * activity keeps its own harness section and is never added to a card total.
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
  UsageAccountActivity,
  UsageActivityIntervalTotals,
  UsageActivitySnapshot,
  UsageActivityWindowTotals,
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
  UsageActivityInterval,
  UsageActivityQuery,
  UsageActivityResult,
} from "../contracts/usage-activity.js";
import { getGuiPrivateStatePath } from "../lib/private-state-paths.js";
import { hasUnconfirmedUsageAccountContinuity } from "../lib/provider-metadata.js";
import {
  openUsageStoreReadOnly,
  USAGE_IMPORT_PROVIDER_IDS,
  type UsageHistorySlice,
  type UsagePresenceSpan,
  type UsageReadStore,
  type UsageSeriesInfo,
  type UsageStoredRun,
} from "../lib/usage-store.js";
import { resolveHostTimeZone } from "./time-zone.js";
import { attributionScopeForRow } from "./usage-attribution.js";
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
  /**
   * The analytics worker's interval activity. Used by `activity()` only:
   * `usage()` must never start or await the worker (D7.2, D13).
   */
  activity?: (query: UsageActivityQuery) => Promise<UsageActivityResult>;
  now?: () => number;
  timeZone?: string;
  /** Current quota cards, for display labels only. Must never start a poll. */
  latestQuotaCards?: () => ProviderCard[] | undefined;
}

export interface UsageSnapshotBuilder {
  usage(query: UsageQuery): Promise<UsageSnapshot>;
  /** Recorded-activity enrichment for the same range; never blocks `usage()`. */
  activity(query: UsageQuery): Promise<UsageActivitySnapshot>;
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
  /** Runtime provider ids whose recorded activity bills this card (D7 scope). */
  activityProviderIds: string[];
  /** Presence spans of this provider's other accounts, for the D8 sole check. */
  rivalSpans: { firstAtMs: number; lastAtMs: number }[];
  /** A rival card is configured now but has recorded no evidence at all yet. */
  liveRivalWithoutEvidence: boolean;
}

/** One provider's elementary activity segments and their aligned read. */
interface ProviderActivity {
  providerIds: string[];
  segments: { startMs: number; endMs: number }[];
  result?: UsageActivityResult;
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

function entryKey(entry: { providerId: string; modelId: string; effort?: string }): string {
  return `${entry.providerId}\u0000${entry.modelId}\u0000${entry.effort ?? ""}`;
}

/**
 * Sorted, non-overlapping elementary segments over a set of boundaries. The
 * worker query requires exactly that shape, and partitioning once per provider
 * is what makes a range total count every recorded step once instead of once
 * per overlapping quota window.
 */
function segmentsFromBoundaries(
  boundaries: ReadonlySet<number>,
): { startMs: number; endMs: number }[] {
  const points = [...boundaries].sort((left, right) => left - right);
  const segments: { startMs: number; endMs: number }[] = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const startMs = points[index] as number;
    const endMs = points[index + 1] as number;
    if (endMs > startMs) segments.push({ startMs, endMs });
  }
  return segments;
}

/** A segment the worker reported nothing for: never activity, never a price. */
function emptyActivity(interval: { startMs: number; endMs: number }): UsageActivityInterval {
  return {
    startMs: interval.startMs,
    endMs: interval.endMs,
    entries: [],
    incomplete: false,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

/** Sum the elementary activity segments that cover one window interval. */
function combineActivity(
  interval: { startMs: number; endMs: number },
  parts: readonly UsageActivityInterval[],
): UsageActivityInterval {
  const entries = new Map<string, UsageActivityEntry>();
  let incomplete = false;
  let unpricedTokens = 0;
  let unknownTokens = 0;
  let unidentifiedTokens = 0;
  let unidentifiedSteps = 0;
  let unmatchedTokens = 0;
  let unmatchedSteps = 0;
  for (const part of parts) {
    incomplete ||= part.incomplete;
    unpricedTokens += part.unpricedTokens;
    unknownTokens += part.unknownTokens;
    unidentifiedTokens += part.unidentifiedTokens ?? 0;
    unidentifiedSteps += part.unidentifiedSteps ?? 0;
    unmatchedTokens += part.unmatchedTokens ?? 0;
    unmatchedSteps += part.unmatchedSteps ?? 0;
    for (const entry of part.entries) {
      const key = entryKey(entry);
      const existing = entries.get(key);
      if (existing === undefined) {
        entries.set(key, { ...entry, tokens: { ...entry.tokens } });
      } else {
        existing.tokens = combinedTokens(existing.tokens, entry.tokens);
        existing.stepCount += entry.stepCount;
      }
    }
  }
  return {
    startMs: interval.startMs,
    endMs: interval.endMs,
    entries: [...entries.values()].sort(compareModelIdentity),
    incomplete,
    unpricedTokens,
    unknownTokens,
    ...(unidentifiedTokens > 0 ? { unidentifiedTokens } : {}),
    ...(unidentifiedSteps > 0 ? { unidentifiedSteps } : {}),
    ...(unmatchedTokens > 0 ? { unmatchedTokens } : {}),
    ...(unmatchedSteps > 0 ? { unmatchedSteps } : {}),
  };
}

function firstSegmentAtOrAfter(segments: readonly { startMs: number }[], timeMs: number): number {
  let low = 0;
  let high = segments.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((segments[middle]?.startMs ?? 0) < timeMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * One interval's recorded activity. Every interval boundary is a segment
 * boundary, so an interval is always a whole number of segments; anything else
 * means the read did not cover it and is reported as no evidence, not as zero.
 */
function activityForInterval(
  activity: ProviderActivity | undefined,
  interval: { startMs: number; endMs: number },
): UsageActivityInterval {
  if (interval.endMs <= interval.startMs || activity?.result === undefined) {
    return emptyActivity(interval);
  }
  const segments = activity.segments;
  const parts: UsageActivityInterval[] = [];
  for (
    let index = firstSegmentAtOrAfter(segments, interval.startMs);
    index < segments.length;
    index += 1
  ) {
    const segment = segments[index];
    const part = activity.result.intervals[index];
    if (segment === undefined || part === undefined || segment.startMs >= interval.endMs) break;
    if (part.endMs > interval.endMs) break;
    parts.push(part);
  }
  if (parts.length === 0) return emptyActivity(interval);
  if (parts.length === 1) return parts[0] as UsageActivityInterval;
  return combineActivity(interval, parts);
}

/**
 * Recorded tokens of one activity interval. `unidentifiedTokens` are positive
 * tokens of a billing provider whose model id is empty or unknown: they are
 * recorded, so they count toward the token total, but they can never be priced.
 * `unmatchedTokens` carry no provider id, so they belong to no card's scope.
 */
function tokensOfActivity(activity: UsageActivityInterval): {
  tokens: CostedTokens;
  stepCount: number;
  incomplete: boolean;
  unidentifiedTokens?: number;
} {
  let tokens: CostedTokens = { ...ZERO_TOKENS };
  let stepCount = 0;
  for (const entry of activity.entries) {
    tokens = combinedTokens(tokens, entry.tokens);
    stepCount += entry.stepCount;
  }
  const unidentifiedTokens = activity.unidentifiedTokens ?? 0;
  // They stay beside the stack: `CostedTokens.total` is the sum of the named
  // token kinds, and an unidentified step has no kind to name. They are counted
  // in the visible total and can never be priced.
  const incomplete =
    activity.incomplete ||
    unidentifiedTokens > 0 ||
    tokens.unpricedTokens > 0 ||
    tokens.unknownTokens > 0 ||
    (tokens.total > 0 && tokens.apiEquivalentCostUsd === null);
  return {
    tokens,
    stepCount,
    incomplete,
    ...(unidentifiedTokens > 0 ? { unidentifiedTokens } : {}),
  };
}

/** Recorded tokens and steps of one or more aligned activity intervals. */
function sumActivity(parts: readonly UsageActivityInterval[]): {
  tokens: CostedTokens;
  stepCount: number;
  incomplete: boolean;
  unidentifiedTokens?: number;
} {
  let tokens: CostedTokens = { ...ZERO_TOKENS };
  let stepCount = 0;
  let incomplete = false;
  let unidentifiedTokens = 0;
  for (const part of parts) {
    const partTotals = tokensOfActivity(part);
    tokens = combinedTokens(tokens, partTotals.tokens);
    stepCount += partTotals.stepCount;
    incomplete ||= partTotals.incomplete;
    unidentifiedTokens += partTotals.unidentifiedTokens ?? 0;
  }
  return {
    tokens,
    stepCount,
    incomplete,
    ...(unidentifiedTokens > 0 ? { unidentifiedTokens } : {}),
  };
}

/**
 * Rival presence spans of one provider, this card excluded (D8.1). A rival that
 * is still configured keeps an open end: it is present from its first evidence
 * onward, so a later span can never be called sole.
 */
function rivalPresence(
  providerId: string,
  cardId: string,
  spans: readonly UsagePresenceSpan[],
  configuredCardIds: ReadonlySet<string> | undefined,
): { spans: { firstAtMs: number; lastAtMs: number }[]; liveWithoutEvidence: boolean } {
  const rivals: { firstAtMs: number; lastAtMs: number }[] = [];
  const recorded = new Set<string>();
  for (const span of spans) {
    if (span.providerId !== providerId || span.cardId === cardId) continue;
    recorded.add(span.cardId);
    rivals.push({
      firstAtMs: span.firstAtMs,
      lastAtMs:
        configuredCardIds?.has(span.cardId) === true ? Number.POSITIVE_INFINITY : span.lastAtMs,
    });
  }
  // A configured rival that has recorded nothing yet is present from this read
  // onward only: the store keeps no configuration time (D8.1).
  const liveWithoutEvidence =
    configuredCardIds !== undefined &&
    [...configuredCardIds].some((other) => other !== cardId && !recorded.has(other));
  return { spans: rivals, liveWithoutEvidence };
}

/** True while no rival of the same provider overlapped the whole span (D8). */
function soleObservedAccount(
  account: WorkingAccount,
  span: { startMs: number; endMs: number },
): boolean {
  if (account.liveRivalWithoutEvidence) return false;
  return account.rivalSpans.every(
    (rival) => rival.lastAtMs < span.startMs || rival.firstAtMs > span.endMs,
  );
}

/** Union of every window axis, the span one card's totals are counted over. */
function axisEnvelope(
  windows: readonly UsageWindowSeries[],
): { startMs: number; endMs: number } | undefined {
  let startMs: number | undefined;
  let endMs: number | undefined;
  for (const window of windows) {
    startMs = startMs === undefined ? window.axis.startMs : Math.min(startMs, window.axis.startMs);
    endMs = endMs === undefined ? window.axis.endMs : Math.max(endMs, window.axis.endMs);
  }
  return startMs === undefined || endMs === undefined ? undefined : { startMs, endMs };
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
    // Presence spans (D8) decide whether a card was its provider's sole observed
    // account; live cards are the configuration evidence, so a rival keeps an
    // open span while it is still configured.
    const configuredCardIdsByProvider = new Map<string, Set<string>>();
    for (const card of cards) {
      const ids = configuredCardIdsByProvider.get(card.providerId);
      if (ids === undefined)
        configuredCardIdsByProvider.set(card.providerId, new Set([card.cardId]));
      else ids.add(card.cardId);
    }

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
      // Imported quota history is not an OpenCode account: it has no rivals and
      // no OpenCode activity, even when a legacy row carries a live provider id.
      const imported = group.source === "codex-import";
      const rival = imported
        ? { spans: [], liveWithoutEvidence: false }
        : rivalPresence(
            group.providerId,
            group.cardId,
            slice.presenceSpans,
            configuredCardIdsByProvider.get(group.providerId),
          );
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
        activityProviderIds: [],
        rivalSpans: rival.spans,
        liveRivalWithoutEvidence: rival.liveWithoutEvidence,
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
        if (imported) continue;
        // Billing scope per row, reused from the reviewed attribution map: a
        // row no OpenCode runtime provider bills contributes no ids, so its card
        // reports "not recorded" instead of a guessed activity scope.
        for (const providerId of attributionScopeForRow(group.providerId, plan.series.rowKey)
          .providerIds) {
          if (!account.activityProviderIds.includes(providerId)) {
            account.activityProviderIds.push(providerId);
          }
        }
      }
      account.activityProviderIds.sort(compareIds);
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

  /**
   * Per-provider elementary segments plus one aligned worker read. Everything
   * that can prove coverage is required before any total is shown: a partial or
   * uncertified read leaves that provider's cards `unavailable`, never zero.
   *
   * Bounds stop at the read time. A `current` chart projects an open window to
   * its future reset, but nothing has been recorded after `now` and the worker
   * can only certify history its index already reaches, so a future end would
   * make every total of that provider unavailable. The chart's axis keeps its
   * projection; only the activity query is clamped.
   */
  async function readProviderActivity(
    accounts: readonly WorkingAccount[],
    nowMs: number,
  ): Promise<{
    groups: Map<string, ProviderActivity>;
    groupKeyByAccount: Map<string, string>;
    groupEnvelopes: Map<string, { startMs: number; endMs: number }>;
  }> {
    const clamp = (timeMs: number): number => Math.min(timeMs, nowMs);
    const groups = new Map<string, ProviderActivity>();
    const groupKeyByAccount = new Map<string, string>();
    const groupEnvelopes = new Map<string, { startMs: number; endMs: number }>();
    const boundaries = new Map<string, Set<number>>();
    for (const account of accounts) {
      if (account.activityProviderIds.length === 0) continue;
      const key = account.activityProviderIds.join("\u0000");
      groupKeyByAccount.set(account.cardId, key);
      if (!groups.has(key)) {
        groups.set(key, { providerIds: [...account.activityProviderIds], segments: [] });
        boundaries.set(key, new Set<number>());
      }
      const points = boundaries.get(key);
      const envelope = axisEnvelope(account.windows);
      if (points === undefined || envelope === undefined) continue;
      // The axes are boundaries too, so the segments cover the whole span once
      // even where a window was not continuously observed.
      points.add(clamp(envelope.startMs));
      points.add(clamp(envelope.endMs));
      for (const window of account.windows) {
        for (const interval of window.intervals) {
          if (interval.endMs <= interval.startMs) continue;
          points.add(clamp(interval.startMs));
          points.add(clamp(interval.endMs));
        }
      }
      const merged = groupEnvelopes.get(key);
      groupEnvelopes.set(
        key,
        merged === undefined
          ? envelope
          : {
              startMs: Math.min(merged.startMs, envelope.startMs),
              endMs: Math.max(merged.endMs, envelope.endMs),
            },
      );
    }

    for (const [key, group] of groups) {
      const points = boundaries.get(key);
      group.segments = points === undefined ? [] : segmentsFromBoundaries(points);
    }

    const read = options.activity;
    const pending = [...groups.entries()].filter(([, group]) => group.segments.length > 0);
    if (read === undefined || pending.length === 0) {
      return { groups, groupKeyByAccount, groupEnvelopes };
    }
    const settled = await Promise.allSettled(
      pending.map(([, group]) =>
        read({ intervals: group.segments, providerIds: group.providerIds }),
      ),
    );
    settled.forEach((outcome, index) => {
      const group = pending[index]?.[1];
      if (group === undefined || outcome.status !== "fulfilled") return;
      const result = outcome.value;
      const aligned =
        result.intervals.length === group.segments.length &&
        result.intervals.every(
          (interval, position) =>
            interval.startMs === group.segments[position]?.startMs &&
            interval.endMs === group.segments[position]?.endMs,
        );
      // An uncertified coverage cannot prove that no activity was missed, so the
      // provider's totals stay unavailable rather than possibly incomplete.
      if (!aligned || result.coverage?.complete !== true) return;
      group.result = result;
    });
    return { groups, groupKeyByAccount, groupEnvelopes };
  }

  function accountActivity(
    account: WorkingAccount,
    group: ProviderActivity | undefined,
    envelope: { startMs: number; endMs: number } | undefined,
    fallbackSpan: { startMs: number; endMs: number } | undefined,
  ): UsageAccountActivity {
    const base = { accountKey: account.cardId as CardId, providerId: account.providerId };
    if (group === undefined) return { ...base, state: "not-recorded" };
    if (group.result === undefined) return { ...base, state: "unavailable" };
    const totals = sumActivity(group.result.intervals);
    return {
      ...base,
      state: "recorded",
      // Account scope needs positive proof that no rival existed over the span.
      scope: soleObservedAccount(account, envelope ?? fallbackSpan ?? { startMs: 0, endMs: 0 })
        ? "account"
        : "provider",
      tokens: totals.tokens,
      ...(totals.unidentifiedTokens !== undefined
        ? { unidentifiedTokens: totals.unidentifiedTokens }
        : {}),
      stepCount: totals.stepCount,
      incomplete: totals.incomplete,
      windows: account.windows.map((window) => ({
        rowId: window.rowId,
        intervals: window.intervals.map((interval, index) => {
          const part = sumActivity([activityForInterval(group, interval)]);
          const output: UsageActivityIntervalTotals = {
            index,
            startMs: interval.startMs,
            endMs: interval.endMs,
            tokens: part.tokens,
            stepCount: part.stepCount,
            incomplete: part.incomplete,
            ...(part.unidentifiedTokens !== undefined
              ? { unidentifiedTokens: part.unidentifiedTokens }
              : {}),
          };
          return output;
        }),
      })),
    };
  }

  return {
    async usage(query): Promise<UsageSnapshot> {
      const nowMs = now();
      const duration = finiteDuration(query.range);
      const span = duration === undefined ? undefined : { startMs: nowMs - duration, endMs: nowMs };
      const { slice, historyUnavailable } = await readSlice(query.range, nowMs);
      const imports = await importStatus();
      const accounts = buildAccounts(slice, query.range, nowMs, span);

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
      };
    },

    /**
     * The enrichment read. It may start the analytics worker, so it is never
     * called from `usage()`; the import status stays in both payloads because it
     * is a cheap store read.
     */
    async activity(query): Promise<UsageActivitySnapshot> {
      const nowMs = now();
      const duration = finiteDuration(query.range);
      const span = duration === undefined ? undefined : { startMs: nowMs - duration, endMs: nowMs };
      const { slice } = await readSlice(query.range, nowMs);
      const imports = await importStatus();
      const accounts = buildAccounts(slice, query.range, nowMs, span);
      // Imported activity is local to the plugin's own store; start it before
      // the worker reads so the two overlap.
      const imported = loadImportedActivity(
        imports,
        importedSpan(query.range, span, nowMs, accounts),
      );
      const { groups, groupKeyByAccount, groupEnvelopes } = await readProviderActivity(
        accounts,
        nowMs,
      );
      const items: UsageAccountActivity[] = accounts.map((account) => {
        const key = groupKeyByAccount.get(account.cardId);
        return accountActivity(
          account,
          key === undefined ? undefined : groups.get(key),
          key === undefined ? undefined : groupEnvelopes.get(key),
          span,
        );
      });

      return {
        generatedAtMs: nowMs,
        range: query.range,
        timeZone,
        ...(span !== undefined ? { span } : {}),
        accounts: items,
        imports,
        importedActivity: await imported,
      };
    },
  };
}
