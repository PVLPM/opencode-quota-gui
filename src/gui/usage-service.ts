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
 * presence spans), and `provider` otherwise. Usage groups per provider, not per
 * harness (owner decision), so the imported activity of the harness that bills
 * a card's provider is part of that card's own total and its one model list,
 * deduplicated by the store's ownership exclusion; an import no card of that
 * provider exists for keeps its own harness section.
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
import { addCostedTokens, hasUnpricedTokens } from "../contracts/dashboard.js";
import { buildRowKey, type CardId, type RowId, rowFieldKey } from "../contracts/identity.js";
import type {
  UsageAccount,
  UsageAccountActivity,
  UsageAccountActivityRecorded,
  UsageActivityIntervalTotals,
  UsageActivityModelTotals,
  UsageActivitySnapshot,
  UsageActivitySource,
  UsageActivityWindowTotals,
  UsageBreakdownRow,
  UsageImportedActivity,
  UsageQuery,
  UsageRangeKey,
  UsageSnapshot,
  UsageSource,
  UsageWindowSeries,
} from "../contracts/usage.js";
import { USAGE_HARNESS_QUOTA_PROVIDER, type UsageImportHarness } from "../contracts/usage.js";
import type {
  UsageActivityEntry,
  UsageActivityInterval,
  UsageActivityQuery,
  UsageActivityResult,
} from "../contracts/usage-activity.js";
import { getGuiPrivateStatePath } from "../lib/private-state-paths.js";
import {
  getQuotaProviderDisplayLabel,
  hasUnconfirmedUsageAccountContinuity,
} from "../lib/provider-metadata.js";
import { canonicalModelIdentity } from "../lib/quota-stats.js";
import { importedPricingSummary } from "../lib/usage-import.js";
import {
  openUsageStoreReadOnly,
  USAGE_IMPORT_PROVIDER_IDS,
  type UsageHistorySlice,
  type UsageReadStore,
  type UsageSeriesInfo,
  type UsageStoredRun,
} from "../lib/usage-store.js";
import { resolveHostTimeZone, utcOffsetTable } from "./time-zone.js";
import type { UsageActivityRetention } from "./usage-activity-retention.js";
import {
  attributionProviderIdsAt,
  attributionScopeBoundaries,
  attributionScopeForRow,
  type UsageAttributionScope,
} from "./usage-attribution.js";
import type { UsageImportStatus } from "./usage-import-service.js";
import {
  buildUsageWindowSeries,
  type UsageAxisInput,
  type UsageConflictPoint,
  type UsageSamplePoint,
  usagePointsFromRuns,
} from "./usage-intervals.js";
import { isEligiblePercentRow, USAGE_HISTORY_FILE } from "./usage-recorder.js";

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

/**
 * Which imported harness's own activity bills one card's provider, inverted
 * from the shared contract so the host builder and the view's placement cannot
 * disagree (`USAGE_HARNESS_QUOTA_PROVIDER`).
 */
const HARNESS_BY_QUOTA_PROVIDER: Readonly<Record<string, UsageImportHarness>> = {
  [USAGE_HARNESS_QUOTA_PROVIDER["claude-code"]]: "claude-code",
  [USAGE_HARNESS_QUOTA_PROVIDER.codex]: "codex",
};

/**
 * The provider a Codex import reads the quota window of. The store already
 * states that a Codex reading is billed as OpenAI (`USAGE_IMPORT_PROVIDER_IDS`),
 * so the card it belongs to is that provider's; `codex-import` is the importer's
 * own id and never a display identity of its own.
 */
const OPENAI_PROVIDER_ID = USAGE_IMPORT_PROVIDER_IDS.codex;
const OPENAI_PROVIDER_LABEL = getQuotaProviderDisplayLabel(OPENAI_PROVIDER_ID);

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
  /**
   * The host's last known enrichment per range. `activity()` records what it
   * derived and keeps a card's last known numbers when this read cannot certify
   * that card, so a cold open paints at once and no card goes blank while its
   * sibling has numbers. Absent keeps the read self-contained (tests, tools).
   */
  retention?: UsageActivityRetention;
  now?: () => number;
  timeZone?: string;
  /** Current quota cards, for display labels only. Must never start a poll. */
  latestQuotaCards?: () => ProviderCard[] | undefined;
  /**
   * Billing-account links a provider persisted (`duplicate card id -> shown
   * card id`). Applied only where no live card states the marker itself, so a
   * proven duplicate stays one account across a restart, before the first poll
   * and while a read fails. Presentation only: no account or history is
   * deleted, and an absent link brings the account straight back.
   */
  presentationLinks?: () => Promise<ReadonlyMap<string, string>>;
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

/** One stored series of one account, or of an imported scope it absorbs. */
interface PlannedSeries {
  group: SeriesGroup;
  plan: WindowPlan;
}

/**
 * One chart: the account's own series of a semantic window and, when the
 * importer recorded the same window, the imported series that describes it.
 * `primary` owns the window's identity (row id, label, metric).
 */
interface PlannedWindow {
  primary: PlannedSeries;
  secondary: PlannedSeries[];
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
  /** Billing scope per window row, reused from the reviewed attribution map. */
  rowScopes: Map<RowId, UsageAttributionScope>;
}

/**
 * One activity read per card group: its elementary segments and the aligned
 * answers. `result` is OpenCode's own recorded activity through the card's
 * runtime routes; `imported` is the harness activity the card's provider bills.
 * Either may be absent — a missing read is a state, never a zero.
 */
interface ProviderActivity {
  providerIds: string[];
  /** The imported harness whose activity bills this card, when one does. */
  harness?: UsageImportHarness;
  segments: { startMs: number; endMs: number }[];
  result?: UsageActivityResult;
  /** The index certified `result` over every segment it was asked for. */
  certified?: boolean;
  /** A global sync that can still complete `result` is pending or running. */
  syncing?: boolean;
  imported?: UsageActivityResult;
}

/** First point whose observed span can reach `atMs`. Runs of a series are ordered. */
function firstSpanAtOrAfter(points: readonly UsageSamplePoint[], atMs: number): number {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((points[middle] as UsageSamplePoint).lastAtMs < atMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Add the imported readings of one window to the account's own readings of it.
 *
 * Both are provider observations of the same window, so a reading the account
 * already observed is not a second step: it is dropped, and the observed span
 * keeps one point and one sample count. A reading whose value contradicts the
 * account's run covering that instant is evidence, never a plotted step either,
 * so it is recorded as a conflict over that span (`UsageConflictPoint`) — the
 * same uncertain-boundary evidence the store writes for a contradictory sample —
 * and the derivation then measures no consumption across it.
 */
function mergeImportedPoints(
  primary: readonly UsageSamplePoint[],
  secondary: readonly UsageSamplePoint[],
  conflicts: UsageConflictPoint[],
): UsageSamplePoint[] {
  const ordered = [...primary].sort((left, right) => left.firstAtMs - right.firstAtMs);
  const merged = [...primary];
  for (const point of secondary) {
    const overlapping: UsageSamplePoint[] = [];
    for (
      let index = firstSpanAtOrAfter(ordered, point.firstAtMs);
      index < ordered.length;
      index += 1
    ) {
      const candidate = ordered[index] as UsageSamplePoint;
      if (candidate.firstAtMs > point.lastAtMs) break;
      overlapping.push(candidate);
    }
    const disagreeing = overlapping.find(
      (candidate) => candidate.remainingPercent !== point.remainingPercent,
    );
    if (disagreeing !== undefined) {
      conflicts.push({
        atMs: Math.max(disagreeing.firstAtMs, point.firstAtMs),
        remainingPercent: point.remainingPercent,
      });
    }
    const covered = overlapping.some(
      (candidate) => candidate.firstAtMs <= point.firstAtMs && candidate.lastAtMs >= point.lastAtMs,
    );
    if (!covered) merged.push(point);
  }
  return merged;
}

/** Conflict evidence at one instant, however many series reported it. */
function uniqueConflicts(conflicts: readonly UsageConflictPoint[]): UsageConflictPoint[] {
  const byTime = new Map<number, UsageConflictPoint>();
  for (const conflict of conflicts) {
    if (!byTime.has(conflict.atMs)) byTime.set(conflict.atMs, conflict);
  }
  return [...byTime.values()].sort((left, right) => left.atMs - right.atMs);
}

function finiteDuration(range: UsageRangeKey): number | undefined {
  return range === "24h" || range === "7d" || range === "30d" ? FINITE_RANGE_MS[range] : undefined;
}

/**
 * Every instant a Usage answer dates: each plotted window's axis, the answer's
 * own span, and the read time.
 *
 * The window axes are what matter for `current` and `lifetime`: `current` has no
 * snapshot span and an axis that may run to a future reset, and `lifetime`'s
 * axis is the stored extent itself, so the table follows the plotted span rather
 * than a fixed horizon around "now". `utcOffsetTable` adds its own margin, so
 * every instant on any of those axes reads its own side of a transition.
 */
function usageInstants(
  accounts: readonly WorkingAccount[],
  span: { startMs: number; endMs: number } | undefined,
  nowMs: number,
): number[] {
  const instants: number[] = [nowMs];
  if (span !== undefined) instants.push(span.startMs, span.endMs);
  for (const account of accounts) {
    for (const window of account.windows) instants.push(window.axis.startMs, window.axis.endMs);
  }
  return instants;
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

/** A stored row key's trailing `<resultType>:<kind>` discriminator, not a named window. */
const ROW_KEY_DISCRIMINATOR = /^[a-z_]+:(?:percent|value|quantity|boolean)$/u;

/**
 * The stored row key without its `|<resultType>:<kind>` discriminator.
 *
 * A named window's own name may contain bars (`named:codex-…|primary|43200`),
 * so only a segment that really is a discriminator is removed; anything else
 * stays part of the name instead of merging two windows that only share a
 * prefix.
 */
function bareRowKey(rowKey: string): string {
  const discriminator = rowKey.lastIndexOf("|");
  if (discriminator < 0) return rowKey;
  const suffix = rowKey.slice(discriminator + 1);
  return ROW_KEY_DISCRIMINATOR.test(suffix) ? rowKey.slice(0, discriminator) : rowKey;
}

/**
 * The semantic window a stored series describes: `window:five_hour`,
 * `named:Fable weekly`. Two observers of one window use different row keys —
 * the poll appends the row's result discriminator (`window:five_hour|rate_limit:percent`),
 * the importer stores the bare key (`window:five_hour`) — so the same window is
 * the same chart only when it is compared by metric, never by row-key text.
 */
function windowKeyOf(plan: WindowPlan): string {
  return plan.metric !== undefined ? buildRowKey(plan.metric) : bareRowKey(plan.series.rowKey);
}

/**
 * A live card only while it is complete evidence: present, not stale, no error
 * of any kind (an intentional filter still means its row list may be short)
 * and at least one row the history would record. A card with only a status line
 * ("not observed yet") or a credit balance names no quota window, so it proves
 * nothing about the plan.
 */
function cleanLiveCard(card: ProviderCard | undefined): ProviderCard | undefined {
  if (card === undefined || card.stale === true) return undefined;
  return card.errors.length === 0 && card.rows.some(isEligiblePercentRow) ? card : undefined;
}

/**
 * Whether a live card reports a planned window: by row id, or by the semantic
 * metric key `windowKeyOf` names (two observers of one window store different
 * row-key text). Never by label or array order.
 */
function reportsPlannedWindow(card: ProviderCard, planned: PlannedWindow): boolean {
  const rowId = planned.primary.plan.series.rowId;
  const key = windowKeyOf(planned.primary.plan);
  return card.rows.some(
    (row) =>
      row.rowId === rowId ||
      (row.metric !== undefined ? buildRowKey(row.metric) : rowFieldKey(row.rowId)) === key,
  );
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

function combinedTokens(left: CostedTokens, right: CostedTokens): CostedTokens {
  // The contract's own addition: partial pricing sums every available cost and
  // reports remaining tokens as unpriced/unknown, `null` stays the "nothing
  // priced" sentinel, and an upper-bound part keeps the total an upper bound.
  const total = { ...left };
  addCostedTokens(total, right);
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
 * One interval's recorded activity from one aligned read. Every interval
 * boundary is a segment boundary, so an interval is always a whole number of
 * segments; anything else means the read did not cover it and is reported as no
 * evidence, not as zero. `narrow` filters one segment on its own, because a
 * row's billing scope can change between segments.
 */
function activityForInterval(
  result: UsageActivityResult | undefined,
  segments: readonly { startMs: number; endMs: number }[],
  interval: { startMs: number; endMs: number },
  narrow?: (part: UsageActivityInterval) => UsageActivityInterval,
): UsageActivityInterval {
  if (interval.endMs <= interval.startMs || result === undefined) {
    return emptyActivity(interval);
  }
  const parts: UsageActivityInterval[] = [];
  for (
    let index = firstSegmentAtOrAfter(segments, interval.startMs);
    index < segments.length;
    index += 1
  ) {
    const segment = segments[index];
    const part = result.intervals[index];
    if (segment === undefined || part === undefined || segment.startMs >= interval.endMs) break;
    if (part.endMs > interval.endMs) break;
    parts.push(narrow === undefined ? part : narrow(part));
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
    hasUnpricedTokens(tokens) ||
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
 * The same recorded entries `tokensOfActivity` totals, split by model and
 * heaviest first. A model that recorded no tokens is left out instead of being
 * printed as a zero line; tokens whose model id was never recorded stay the
 * interval's own `unidentifiedTokens`, so the rows and that field together add
 * up to the interval total exactly once.
 */
function modelsOfActivity(activity: UsageActivityInterval): UsageActivityModelTotals[] {
  const rows = new Map<
    string,
    { modelId: string; providers: Set<string>; tokens: CostedTokens; stepCount: number }
  >();
  for (const entry of activity.entries) {
    // One model, whichever name its recorder used: the runtime alias and the
    // full model id are the same row (the pricing alias table is the only list
    // of those names).
    const modelId = canonicalModelIdentity(entry.providerId, entry.modelId);
    const existing = rows.get(modelId);
    if (existing === undefined) {
      rows.set(modelId, {
        modelId,
        providers: new Set([entry.providerId]),
        tokens: { ...entry.tokens },
        stepCount: entry.stepCount,
      });
    } else {
      existing.providers.add(entry.providerId);
      existing.tokens = combinedTokens(existing.tokens, entry.tokens);
      existing.stepCount += entry.stepCount;
    }
  }
  return [...rows.values()]
    .filter((row) => row.tokens.total > 0)
    .sort(
      (left, right) =>
        right.tokens.total - left.tokens.total || compareIds(left.modelId, right.modelId),
    )
    .map((row) => ({
      modelId: row.modelId,
      // One model recorded under several runtime routes names no single
      // provider, so the row keeps the model and leaves the route out.
      ...(row.providers.size === 1 ? { providerId: [...row.providers][0] as string } : {}),
      tokens: row.tokens,
      stepCount: row.stepCount,
    }));
}

/**
 * True when the segments recorded any tokens or steps. A source that answered
 * but recorded nothing inside this card's span contributed nothing to its
 * total, so the card's source note never names it.
 */
function recordedAnything(parts: readonly UsageActivityInterval[]): boolean {
  let tokens = 0;
  let steps = 0;
  for (const part of parts) {
    for (const entry of part.entries) {
      tokens += entry.tokens.total;
      steps += entry.stepCount;
    }
    tokens += part.unidentifiedTokens ?? 0;
  }
  return tokens > 0 || steps > 0;
}

/**
 * Where a card's plots actually begin: the earliest interval any of its windows
 * draws. A finite range's axis starts at `now - duration` whether or not the
 * card was observed then, so the axis start is not the card's own span.
 */
function firstPlottedMs(windows: readonly UsageWindowSeries[]): number | undefined {
  let firstMs: number | undefined;
  for (const window of windows) {
    for (const interval of window.intervals) {
      if (interval.endMs <= interval.startMs) continue;
      firstMs = firstMs === undefined ? interval.startMs : Math.min(firstMs, interval.startMs);
      break;
    }
  }
  return firstMs;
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

/**
 * One imported read narrowed to the harness whose tokens bill this card. The
 * store answers every enabled harness in one pass, so this keeps one card from
 * claiming the other harness's rows; a segment that loses rows recomputes the
 * pricing completeness it reports, exactly as the store did for the whole set.
 */
function keepHarness(
  result: UsageActivityResult,
  harness: UsageImportHarness,
): UsageActivityResult {
  const providerId = USAGE_IMPORT_PROVIDER_IDS[harness];
  return {
    ...result,
    intervals: result.intervals.map((interval) => {
      const entries = interval.entries.filter((entry) => entry.providerId === providerId);
      if (entries.length === interval.entries.length) return interval;
      return { ...interval, entries, ...importedPricingSummary(entries) };
    }),
  };
}

/**
 * The harness's own recorded activity inside one segment, narrowed only by the
 * row's model rule. Provider-id filtering does not apply: the import read
 * already selected this harness, and its provider id names the vendor that
 * priced the step rather than an OpenCode route the row bills.
 */
function harnessActivity(
  part: UsageActivityInterval,
  scope: UsageAttributionScope,
): UsageActivityInterval {
  const isEligibleModel = scope.isEligibleModel;
  if (isEligibleModel === undefined) return part;
  return { ...part, entries: part.entries.filter((entry) => isEligibleModel(entry.modelId)) };
}

/** The local index did not certify this card: its OpenCode numbers are a lower bound. */
const missedOpenCode = (entry: UsageAccountActivityRecorded): boolean =>
  entry.unavailableHarnesses?.includes("opencode") === true;

/**
 * The billing pool each window row draws on, as one ordinal per row.
 *
 * Two rows are one pool when the attribution rules give them the same billing
 * scope: the same runtime provider ids over the same validity periods. A row
 * narrowed to a model family is a subset of its provider scope's unnarrowed
 * row, so it joins that pool when the card reports one (Claude's Fable weekly
 * beside Weekly); a card that reports only narrowed rows keeps one pool per
 * family (Antigravity's Gemini rows stay apart from its Claude/GPT rows). The
 * ordinal is presentation-neutral: the view titles a pool from the card's own
 * window labels, never from this number.
 */
function activityPoolOrdinals(
  rowIds: readonly RowId[],
  scopes: ReadonlyMap<RowId, UsageAttributionScope>,
): Map<RowId, number> {
  const billingKey = (scope: UsageAttributionScope): string =>
    scope.providerWindows === undefined
      ? scope.providerIds.join(",")
      : scope.providerWindows
          .map(
            (window) =>
              `${window.providerIds.join(",")}@${window.fromMs ?? ""}-${window.untilMs ?? ""}`,
          )
          .join("|");
  const byBilling = new Map<string, { rowId: RowId; model: string }[]>();
  for (const rowId of rowIds) {
    const scope = scopes.get(rowId);
    if (scope === undefined || !scope.known) continue;
    const key = billingKey(scope);
    const rows = byBilling.get(key) ?? [];
    rows.push({ rowId, model: scope.modelFragments?.join("+") ?? "" });
    byBilling.set(key, rows);
  }
  const ordinals = new Map<RowId, number>();
  let next = 0;
  for (const rows of byBilling.values()) {
    // One unnarrowed row makes every narrowed sibling a subset of it; without
    // one, each model family is a pool of its own.
    const broad = rows.some((row) => row.model === "");
    const ordinalByModel = new Map<string, number>();
    for (const row of rows) {
      const model = broad ? "" : row.model;
      let ordinal = ordinalByModel.get(model);
      if (ordinal === undefined) {
        ordinal = next;
        next += 1;
        ordinalByModel.set(model, ordinal);
      }
      ordinals.set(row.rowId, ordinal);
    }
  }
  return ordinals;
}

/**
 * A card this read could not certify keeps the numbers its last certified read
 * recorded, stamped with the instant they were recorded. Every card therefore
 * renders from one payload at one moment: one provider group failing on its own
 * never leaves one card blank while its sibling prints numbers. The card names
 * the failure and keeps its spinner, and the next read that certifies the card
 * replaces these numbers.
 */
function withRetainedCards(
  fresh: UsageActivitySnapshot,
  retained: UsageActivitySnapshot | undefined,
): UsageActivitySnapshot {
  if (retained === undefined || retained.range !== fresh.range) return fresh;
  const recorded = new Map<string, UsageAccountActivityRecorded>();
  for (const entry of retained.accounts) {
    if (entry.state === "recorded") recorded.set(entry.accountKey, entry);
  }
  if (recorded.size === 0) return fresh;
  let kept = false;
  const accounts = fresh.accounts.map((entry): UsageAccountActivity => {
    if (entry.state === "recorded" && !missedOpenCode(entry)) return entry;
    const last = recorded.get(entry.accountKey);
    // The same account key under another provider is another card's history.
    if (last === undefined || last.providerId !== entry.providerId) return entry;
    // Of two partial answers the newer one wins.
    if (entry.state === "recorded" && missedOpenCode(last)) return entry;
    kept = true;
    return {
      ...last,
      retainedAtMs: last.retainedAtMs ?? retained.generatedAtMs,
      // Busy follows this read's sync, never the age of the kept numbers.
      ...(entry.state === "recorded" && entry.syncing === true ? { syncing: true } : {}),
    };
  });
  return kept ? { ...fresh, accounts } : fresh;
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

  async function presentationLinks(): Promise<ReadonlyMap<string, string>> {
    try {
      return (await options.presentationLinks?.()) ?? new Map();
    } catch {
      return new Map();
    }
  }

  function buildAccounts(
    slice: UsageHistorySlice,
    range: UsageRangeKey,
    nowMs: number,
    span: { startMs: number; endMs: number } | undefined,
    links: ReadonlyMap<string, string>,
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
    // A card that another card stands in for belongs to the same billing
    // account, so this list names that account once. Its rows stay recorded
    // under its own id and return the moment the provider stops marking it.
    const groupCardIds = new Set(groups.map((group) => group.cardId));
    // The live marker is the provider's current answer; a persisted link is
    // only the memory of an earlier one, so the live answer wins whenever the
    // two disagree in direction.
    const liveHidden = new Set<string>();
    for (const group of groups) {
      const card = cardById.get(group.cardId);
      if (card !== undefined && isPresentationDuplicate(card)) liveHidden.add(group.cardId);
    }
    const linkHidden = new Set<string>();
    for (const group of groups) {
      if (liveHidden.has(group.cardId)) continue;
      // A link hides a card only while its target stays visible: one the live
      // cards hide, or one linked away itself, hides nothing.
      const shown = links.get(group.cardId);
      if (shown === undefined || liveHidden.has(shown) || links.has(shown)) continue;
      // With live cards, an absent shown card means its login is gone and this
      // card must show again. Without any, recorded history is the evidence.
      if (cardById.size > 0 ? !cardById.has(shown) : !groupCardIds.has(shown)) continue;
      linkHidden.add(group.cardId);
    }
    const visible = groups.filter(
      (group) => !liveHidden.has(group.cardId) && !linkHidden.has(group.cardId),
    );
    // Imported Codex rate limits are the OpenAI account's own readings, and
    // every import scope merges into the one OpenAI card the view shows: they
    // join the first live OpenAI account in the existing order, or become that
    // card themselves (the first scope) when no live login exists. Two live
    // accounts (Work, Personal) still leave it unproven which one the readings
    // came from, so the merged card claims no account of its own — its recorded
    // activity stays provider-scoped — while the windows stay one chart per
    // semantic metric. Selection is presentation only: every series, row id and
    // stored run keeps its own identity.
    const importedGroups = visible.filter((group) => group.source === "codex-import");
    const liveOpenAI = visible.filter(
      (group) => group.source !== "codex-import" && group.providerId === OPENAI_PROVIDER_ID,
    );
    const openAICard = liveOpenAI[0] ?? importedGroups[0];
    // No live account at all: the imported history *is* the OpenAI card, so it
    // takes that provider's name and mark instead of the importer's.
    const importIsTheOpenAICard = openAICard !== undefined && liveOpenAI.length === 0;
    const absorbedInto = openAICard;
    const absorbed =
      absorbedInto === undefined ? [] : importedGroups.filter((group) => group !== absorbedInto);

    /**
     * Whether the live evidence still reports a planned window; only `current`
     * hides one it does not. Only a clean card is evidence, so a stale, failed,
     * filtered or empty read hides nothing. The OpenAI card that absorbs imports
     * needs every live OpenAI login clean and silent about an import-only
     * window, because either login could have produced the reading; with no
     * live login nothing is hidden.
     */
    const windowReported = (group: SeriesGroup, planned: PlannedWindow): boolean => {
      const importOnly = planned.primary.group !== group;
      const observers = importOnly ? liveOpenAI : [group];
      if (observers.length === 0) return true;
      return observers.some((observer) => {
        const card = cleanLiveCard(cardById.get(observer.cardId));
        return card === undefined || reportsPlannedWindow(card, planned);
      });
    };

    /**
     * The card's windows in presentation order: its own rows first, then any
     * window only the imports recorded. A window the sources describe is one
     * chart, never two or three — matched by semantic metric, because two
     * observers store different row-key text for it. The card's own row is
     * preferred for a window it describes, so it keeps its identity (row id,
     * label, metric) and every other observer's readings join it as evidence.
     */
    const plannedWindows = (
      group: SeriesGroup,
      absorbed: readonly SeriesGroup[],
    ): PlannedWindow[] => {
      const planned: PlannedWindow[] = orderPlans(group.plans, cardById.get(group.cardId)).map(
        (plan) => ({ primary: { group, plan }, secondary: [] }),
      );
      for (const source of absorbed) {
        for (const plan of orderPlans(source.plans, cardById.get(source.cardId))) {
          const key = windowKeyOf(plan);
          const exact = planned.find(
            (window) =>
              window.primary.plan.series.rowKey === plan.series.rowKey &&
              windowKeyOf(window.primary.plan) === key,
          );
          const window =
            exact ?? planned.find((candidate) => windowKeyOf(candidate.primary.plan) === key);
          if (window === undefined) {
            planned.push({ primary: { group: source, plan }, secondary: [] });
          } else {
            window.secondary.push({ group: source, plan });
          }
        }
      }
      return planned;
    };

    /** One chart over every series that observed this semantic window. */
    const buildWindow = (planned: PlannedWindow): UsageWindowSeries => {
      const { primary } = planned;
      const conflicts: UsageConflictPoint[] = [];
      let points: UsageSamplePoint[] = [];
      const beforeRange: UsageSamplePoint[] = [];
      for (const entry of [primary, ...planned.secondary]) {
        const rowId = entry.plan.series.rowId;
        const stored = entry.group.runsBySeries.get(rowId) ?? [];
        const recorded = conflictsBySeries.get(rowId) ?? [];
        conflicts.push(...recorded);
        // The run before the queried runs is evidence only: the derivation
        // never plots it. `current` needs it for a proven exact window start, a
        // finite range for the plan last observed before it.
        const preceding = precedingBySeries.get(rowId);
        const entryPoints = usagePointsFromRuns(
          range === "current" && preceding !== undefined ? [preceding, ...stored] : stored,
          entry.group.source,
        );
        // Kept out of the merge on a finite range: a run outside it must not
        // become conflict evidence against a reading inside it.
        if (range !== "current" && preceding !== undefined) {
          beforeRange.push(...usagePointsFromRuns([preceding], entry.group.source));
        }
        points =
          points.length === 0 ? entryPoints : mergeImportedPoints(points, entryPoints, conflicts);
      }
      const merged = uniqueConflicts(conflicts);
      return buildUsageWindowSeries(
        {
          rowId: primary.plan.series.rowId as RowId,
          label: primary.plan.cardRow?.label ?? primary.plan.series.label,
          ...(primary.plan.metric !== undefined ? { metric: primary.plan.metric } : {}),
          measurement: primary.plan.series.measurement,
          source: primary.group.source,
          points: [...beforeRange, ...points],
          ...(merged.length > 0 ? { conflicts: merged } : {}),
          ...(hasUnconfirmedUsageAccountContinuity(primary.group.providerId)
            ? { accountContinuity: "unconfirmed" as const }
            : {}),
        },
        axis,
      );
    };

    for (const group of visible) {
      // Rendered inside the OpenAI card this list is walking.
      if (absorbed.includes(group)) continue;
      const card = cardById.get(group.cardId);
      const asOpenAICard = importIsTheOpenAICard && group === openAICard;
      const providerId = asOpenAICard ? OPENAI_PROVIDER_ID : group.providerId;
      const providerLabel = asOpenAICard
        ? OPENAI_PROVIDER_LABEL
        : (card?.providerLabel ?? group.providerLabel);
      // Imported quota history is not an OpenCode account: it has no OpenCode
      // activity, even when a legacy row carries a live provider id.
      const imported = group.source === "codex-import";
      const account: WorkingAccount = {
        cardId: group.cardId,
        providerId,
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
        rowScopes: new Map(),
      };

      for (const planned of plannedWindows(group, group === absorbedInto ? absorbed : [])) {
        // `current` shows the plan as the live card states it: a window no
        // clean live read reports is hidden, and returns by itself when one
        // reports it again (stateless, nothing persisted). Every longer range
        // keeps the recorded history unchanged.
        if (range === "current" && !windowReported(group, planned)) continue;
        account.windows.push(buildWindow(planned));
        // Billing scope per row, reused from the reviewed attribution map: a
        // row no OpenCode runtime provider bills contributes no ids, so its card
        // reports "not recorded" instead of a guessed activity scope, and that
        // row shows no interval totals either. The scope is resolved under the
        // card's own provider, because a window only the import recorded is this
        // card's row — the importer's id is never a provider identity.
        const primary = planned.primary;
        const rowScope = attributionScopeForRow(providerId, primary.plan.series.rowKey);
        account.rowScopes.set(primary.plan.series.rowId as RowId, rowScope);
        // No OpenCode step is ever billed to imported history, even when a
        // legacy row carries a live provider id: the card has no OpenCode
        // activity scope of its own.
        if (imported) continue;
        for (const runtimeId of rowScope.providerIds) {
          if (!account.activityProviderIds.includes(runtimeId)) {
            account.activityProviderIds.push(runtimeId);
          }
        }
      }
      account.activityProviderIds.sort(compareIds);
      // A clean live read can leave an account with no window at all in
      // `current`; it has nothing to show there.
      if (range === "current" && account.windows.length === 0) continue;
      accounts.push(account);
    }

    return accounts;
  }

  /** Model-first rows for one imported harness; never merged into attribution. */
  function importedModels(entries: readonly UsageActivityEntry[]): UsageBreakdownRow[] {
    const models = new Map<string, UsageBreakdownRow>();
    for (const entry of entries) {
      // One model, whichever name its transcript used.
      const modelId = canonicalModelIdentity(entry.providerId, entry.modelId);
      const modelKey = `${entry.providerId}\u0000${modelId}`;
      let model = models.get(modelKey);
      if (model === undefined) {
        model = {
          providerId: entry.providerId,
          modelId,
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
   * One elementary segmentation per card group, plus the aligned reads over it:
   * the OpenCode worker for the card's runtime routes and the harness import for
   * the provider that bills it. Everything that can prove coverage is required
   * before any OpenCode total is shown: a partial or uncertified worker read
   * leaves those cards `unavailable`, never zero. Imported activity is additive
   * evidence from the plugin's own store, so a failed imported read adds no
   * number and never hides the quota history.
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
    imports: readonly UsageImportStatus[],
  ): Promise<{
    groups: Map<string, ProviderActivity>;
    groupKeyByAccount: Map<string, string>;
  }> {
    const clamp = (timeMs: number): number => Math.min(timeMs, nowMs);
    const enabledHarnesses = new Set(
      imports.filter((entry) => entry.enabled).map((entry) => entry.harness),
    );
    const groups = new Map<string, ProviderActivity>();
    const groupKeyByAccount = new Map<string, string>();
    const boundaries = new Map<string, Set<number>>();
    for (const account of accounts) {
      // A card with no OpenCode route at all still has the activity its harness
      // recorded, so an enabled harness alone is enough to query its segments.
      // A switched-off harness records nothing to query: the card stays
      // `not-recorded` instead of an answer nobody asked for.
      const billingHarness = HARNESS_BY_QUOTA_PROVIDER[account.providerId];
      const harness =
        billingHarness !== undefined && enabledHarnesses.has(billingHarness)
          ? billingHarness
          : undefined;
      if (account.activityProviderIds.length === 0 && harness === undefined) continue;
      const key = `${account.activityProviderIds.join("\u0000")}\u0001${harness ?? ""}`;
      groupKeyByAccount.set(account.cardId, key);
      if (!groups.has(key)) {
        groups.set(key, {
          providerIds: [...account.activityProviderIds],
          ...(harness !== undefined ? { harness } : {}),
          segments: [],
        });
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
      // A time-bounded row scope (the Mistral split) only narrows a segment it
      // does not straddle, so its validity edges are segment edges too.
      for (const scope of account.rowScopes.values()) {
        for (const boundary of attributionScopeBoundaries(scope)) {
          if (boundary <= envelope.startMs || boundary >= envelope.endMs) continue;
          points.add(clamp(boundary));
        }
      }
    }

    for (const [key, group] of groups) {
      const points = boundaries.get(key);
      group.segments = points === undefined ? [] : segmentsFromBoundaries(points);
    }

    /** True when a read answered exactly the segments it was asked for. */
    const alignedWith = (result: UsageActivityResult, group: ProviderActivity): boolean =>
      result.intervals.length === group.segments.length &&
      result.intervals.every(
        (interval, position) =>
          interval.startMs === group.segments[position]?.startMs &&
          interval.endMs === group.segments[position]?.endMs,
      );

    const read = options.activity;
    const importedRead = options.importedActivity;
    const withSegments = [...groups.values()].filter((group) => group.segments.length > 0);
    const pendingWorker =
      read === undefined ? [] : withSegments.filter((group) => group.providerIds.length > 0);
    const pendingImported =
      importedRead === undefined ? [] : withSegments.filter((group) => group.harness !== undefined);
    // Both reads answer the segments they were asked for, so they start
    // together and neither can delay the other's numbers.
    const importedSettled =
      importedRead === undefined
        ? undefined
        : Promise.allSettled(
            pendingImported.map((group) =>
              importedRead({
                intervals: group.segments,
                providerIds: [USAGE_IMPORT_PROVIDER_IDS[group.harness as UsageImportHarness]],
              }),
            ),
          );
    const workerSettled =
      read === undefined
        ? []
        : await Promise.allSettled(
            pendingWorker.map((group) =>
              read({ intervals: group.segments, providerIds: group.providerIds }),
            ),
          );
    const settledImported = importedSettled === undefined ? [] : await importedSettled;
    workerSettled.forEach((outcome, index) => {
      const group = pendingWorker[index];
      if (group === undefined || outcome.status !== "fulfilled") return;
      const result = outcome.value;
      if (!alignedWith(result, group)) return;
      // An uncertified coverage cannot prove that no activity was missed: what it
      // did record is shown, but only ever as a partial total.
      group.result = result;
      group.certified = result.coverage?.complete === true;
      group.syncing = result.coverage?.syncing === true;
    });
    settledImported.forEach((outcome, index) => {
      const group = pendingImported[index];
      if (group === undefined || outcome.status !== "fulfilled") return;
      // The read answers every enabled harness at once, so only this group's
      // harness stays: the other harness's rows belong to another card.
      const result = keepHarness(outcome.value, group.harness as UsageImportHarness);
      if (!alignedWith(result, group)) return;
      group.imported = result;
    });
    return { groups, groupKeyByAccount };
  }

  /**
   * One activity segment narrowed to what a single row can bill. The row's
   * provider ids at that segment (a time-bounded scope only claims its own
   * period) and its model scope are the reviewed attribution rules, reused
   * rather than restated: anything they exclude is not this row's activity.
   */
  function rowActivity(
    part: UsageActivityInterval,
    scope: UsageAttributionScope,
  ): UsageActivityInterval {
    const providerIds = new Set(attributionProviderIdsAt(scope, part.startMs));
    const isEligibleModel = scope.isEligibleModel;
    const entries = part.entries.filter(
      (entry) =>
        providerIds.has(entry.providerId) &&
        (isEligibleModel === undefined || isEligibleModel(entry.modelId)),
    );
    // A narrowed row cannot claim tokens whose model or provider was never
    // recorded: they may belong to a model it excludes, or to a period another
    // row bills.
    return isEligibleModel === undefined && scope.providerWindows === undefined
      ? { ...part, entries }
      : { ...part, entries, unidentifiedTokens: 0, unidentifiedSteps: 0 };
  }

  /**
   * A read's elementary segments that fall inside one card's own axis envelope.
   * Accounts of one provider share the read and its account scope, but each
   * card's time range is its own: a sibling's earlier or later window must not
   * add activity outside the range this card displays.
   */
  function segmentsWithin(
    intervals: readonly UsageActivityInterval[],
    envelope: { startMs: number; endMs: number },
  ): UsageActivityInterval[] {
    return intervals.filter(
      (part) => part.startMs >= envelope.startMs && part.endMs <= envelope.endMs,
    );
  }

  function accountActivity(
    account: WorkingAccount,
    group: ProviderActivity | undefined,
    nowMs: number,
  ): UsageAccountActivity {
    const base = { accountKey: account.cardId as CardId, providerId: account.providerId };
    if (group === undefined) return { ...base, state: "not-recorded" };
    const envelope = axisEnvelope(account.windows);
    if (envelope === undefined) return { ...base, state: "unavailable" };
    // The span this card's total covers is the span its plots cover: from the
    // first plotted reading to now, inside the range. A range axis can begin
    // before the card was ever observed, and activity from before its first
    // reading would be listed under a card that has nothing plotted there — the
    // header of every window and the breakdown would then disagree about the
    // same card.
    const clamped = {
      startMs: Math.min(firstPlottedMs(account.windows) ?? envelope.startMs, nowMs),
      endMs: Math.min(envelope.endMs, nowMs),
    };
    // A card with OpenCode routes needs the worker's answer, and a card without
    // them needs the harness read: either way an absent read is unavailable,
    // never a recorded zero.
    const needsWorker = account.activityProviderIds.length > 0;
    const worker =
      group.result === undefined ? undefined : segmentsWithin(group.result.intervals, clamped);
    const imported =
      group.imported === undefined ? undefined : segmentsWithin(group.imported.intervals, clamped);
    if (!needsWorker && (imported === undefined || imported.length === 0)) {
      return { ...base, state: "unavailable" };
    }
    // Without a certified worker answer the card shows only what was actually
    // recorded; with nothing recorded there is no number to show.
    const openCodeMissing =
      needsWorker && !(group.certified === true && worker !== undefined && worker.length > 0);
    if (openCodeMissing && !recordedAnything([...(worker ?? []), ...(imported ?? [])])) {
      return { ...base, state: "unavailable" };
    }
    // The card total is the provider's whole picture over this card's own span:
    // the local recorder's steps and the harness steps of that same span, each
    // counted once. The imported read comes from the store's own query, so the
    // ownership exclusion that drops OpenCode-owned Claude Agent steps from a
    // Claude Code transcript has already been applied — nothing is double
    // counted, and the segments the two reads answered are the same partition.
    const parts = [...(worker ?? []), ...(imported ?? [])];
    const totals = sumActivity(parts);
    // One model list for the provider: models recorded by either source merge
    // by model identity, so a model OpenCode and a harness both ran is one row.
    const models = modelsOfActivity(combineActivity(clamped, parts));
    // Only sources that recorded anything inside this card's span are named;
    // the note is the provenance the merged numbers would otherwise lose.
    const sources: UsageActivitySource[] = [];
    if (recordedAnything(worker ?? [])) sources.push("opencode");
    if (imported !== undefined && group.harness !== undefined && recordedAnything(imported)) {
      sources.push(group.harness);
    }
    // An enabled harness that bills this card but whose read failed or did not
    // align is a state of its own: the total counts what answered, and the card
    // can say what is missing instead of falling silent.
    const unavailableHarnesses: UsageActivitySource[] = [];
    if (openCodeMissing) unavailableHarnesses.push("opencode");
    if (group.harness !== undefined && group.imported === undefined) {
      unavailableHarnesses.push(group.harness);
    }
    const partial = unavailableHarnesses.length > 0;
    // A running global sync can still complete the OpenCode read, so the card
    // is busy, not finished. A certified answer is final whatever the sync is
    // doing, and a failed one is not running at all.
    const syncing = group.syncing === true && group.certified !== true;
    const windows: UsageActivityWindowTotals[] = [];
    const poolByRow = activityPoolOrdinals(
      account.windows.map((window) => window.rowId),
      account.rowScopes,
    );
    for (const window of account.windows) {
      const scope = account.rowScopes.get(window.rowId);
      // No verified billing link for this row: it carries no recorded-activity
      // rows at all instead of the card's provider-wide totals.
      if (scope === undefined || !scope.known) continue;
      const pool = poolByRow.get(window.rowId);
      const output: UsageActivityWindowTotals = {
        rowId: window.rowId,
        ...(pool === undefined ? {} : { pool }),
        intervals: window.intervals.map((interval, index) => {
          // Both sources are read over this card's own segments, so one interval
          // holds OpenCode's steps and the harness's steps of that same span,
          // each counted once. The row's billing scope narrows the local steps;
          // the harness read is already scoped to the card that bills it.
          const parts: UsageActivityInterval[] = [];
          if (group.result !== undefined) {
            parts.push(
              activityForInterval(group.result, group.segments, interval, (part) =>
                rowActivity(part, scope),
              ),
            );
          }
          if (group.imported !== undefined) {
            parts.push(
              activityForInterval(group.imported, group.segments, interval, (part) =>
                harnessActivity(part, scope),
              ),
            );
          }
          const part =
            parts.length === 0
              ? emptyActivity(interval)
              : parts.length === 1
                ? (parts[0] as UsageActivityInterval)
                : combineActivity(interval, parts);
          const total = sumActivity([part]);
          const models = modelsOfActivity(part);
          const output: UsageActivityIntervalTotals = {
            index,
            startMs: interval.startMs,
            endMs: interval.endMs,
            tokens: total.tokens,
            stepCount: total.stepCount,
            incomplete: total.incomplete,
            ...(total.unidentifiedTokens !== undefined
              ? { unidentifiedTokens: total.unidentifiedTokens }
              : {}),
            ...(models.length > 0 ? { models } : {}),
          };
          return output;
        }),
      };
      // A partial read that recorded nothing in this window has no number for it.
      if (partial && output.intervals.every((interval) => interval.stepCount === 0)) continue;
      windows.push(output);
    }
    return {
      ...base,
      state: "recorded",
      // OpenCode records activity per provider and a recorded step carries no
      // credential or account, so nothing here verifies this card's own
      // account. Presence spans only say no rival was observed: the claim is
      // never made. Imported harness activity has the same shape, and with
      // several accounts of the provider the merged Codex card claims none of
      // them either.
      scope: "provider",
      sources,
      tokens: totals.tokens,
      ...(totals.unidentifiedTokens !== undefined
        ? { unidentifiedTokens: totals.unidentifiedTokens }
        : {}),
      stepCount: totals.stepCount,
      incomplete: totals.incomplete,
      ...(models.length > 0 ? { models } : {}),
      ...(partial ? { unavailableHarnesses } : {}),
      ...(syncing ? { syncing: true } : {}),
      windows,
    };
  }

  return {
    async usage(query): Promise<UsageSnapshot> {
      const nowMs = now();
      const duration = finiteDuration(query.range);
      const span = duration === undefined ? undefined : { startMs: nowMs - duration, endMs: nowMs };
      const { slice, historyUnavailable } = await readSlice(query.range, nowMs);
      const imports = await importStatus();
      const links = await presentationLinks();
      const accounts = buildAccounts(slice, query.range, nowMs, span, links);

      return {
        generatedAtMs: nowMs,
        range: query.range,
        timeZone,
        // The server zone across every axis this answer plots, as Home's answer
        // carries it; the window has no `Intl` to resolve `timeZone` itself.
        utcOffsets: utcOffsetTable(usageInstants(accounts, span, nowMs), timeZone),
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
      const links = await presentationLinks();
      const accounts = buildAccounts(slice, query.range, nowMs, span, links);
      // Imported activity is local to the plugin's own store; start it before
      // the worker reads so the two overlap.
      const imported = loadImportedActivity(
        imports,
        importedSpan(query.range, span, nowMs, accounts),
      );
      const { groups, groupKeyByAccount } = await readProviderActivity(accounts, nowMs, imports);
      const items: UsageAccountActivity[] = accounts.map((account) => {
        const key = groupKeyByAccount.get(account.cardId);
        return accountActivity(account, key === undefined ? undefined : groups.get(key), nowMs);
      });

      const snapshot: UsageActivitySnapshot = {
        generatedAtMs: nowMs,
        range: query.range,
        timeZone,
        ...(span !== undefined ? { span } : {}),
        accounts: items,
        imports,
        importedActivity: await imported,
      };
      // One payload, one moment: a card this read could not certify keeps the
      // numbers recorded a moment ago, and what it derived becomes next time's
      // first paint. The retained payload is read before it is replaced.
      const retention = options.retention;
      if (retention === undefined) return snapshot;
      const merged = withRetainedCards(snapshot, retention.read(query.range));
      await retention.write(merged);
      return merged;
    },
  };
}
