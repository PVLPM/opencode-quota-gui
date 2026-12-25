import type { AnalyticsTemporalBreakdown } from "./analytics-temporal.js";
import type { CardId, RowId } from "./identity.js";
import type { BankedResetAvailability } from "./openai-quota.js";
import type { ProviderFailureCategory, QuotaAttemptOutcome } from "./provider-failure.js";
import type { BucketUnit, RangeKey, RangeWindow } from "./ranges.js";
import type { TemporalStatusSnapshot } from "./temporal.js";
import type {
  UsageActivitySnapshot,
  UsageImportHarness,
  UsageQuery,
  UsageSnapshot,
} from "./usage.js";

/**
 * Frozen GUI contracts (design spec §5.1–§5.4).
 *
 * Browser-safe: no Node, no DOM, no `src/lib` imports. Every name below is
 * frozen by the spec; the accounting unions are browser-safe mirrors of the
 * core `src/lib/entries.ts` definitions so the browser never imports core.
 */

/** Additive identity fields are absent on older, otherwise compatible servers. */
export interface DashboardHealth {
  app: "opencode-quota-gui";
  contractVersion: number;
  version?: string;
  build?: string;
}

/** Contract revision advertised by `DashboardDataSource.health()`. */
export const DASHBOARD_CONTRACT_VERSION = 2;

/**
 * The RPC definition id both halves agree on.
 *
 * It lives with the contract, not next to the server's definition: a window
 * half calls it and derives its event-`type` prefixes from it, and this module
 * is reachable from the GUI window's VM, where the full RPC module (zod schemas
 * and Node-side command specs) is not.
 */
export const DASHBOARD_RPC_ID = "opencode-quota-gui.dashboard";

/** Closed outcome kinds for the host's analytics worker. */
export const ANALYTICS_WORKER_STATES = ["ready", "failed", "disabled", "unknown"] as const;
export type AnalyticsWorkerState = (typeof ANALYTICS_WORKER_STATES)[number];

/** How the host loaded this plugin's server entry: the kind only, never a path. */
export const PLUGIN_LOAD_MODES = ["local", "package", "unknown"] as const;
export type PluginLoadMode = (typeof PLUGIN_LOAD_MODES)[number];

/** Storage engine behind the usage history; one closed name per implementation. */
export const USAGE_STORE_ENGINES = ["sqlite", "json", "unknown"] as const;
export type UsageStoreEngine = (typeof USAGE_STORE_ENGINES)[number];

/**
 * One harness's last import outcome. `unknown` is the ambiguous case: two
 * outcomes were reported for the same harness, so neither can be current.
 */
export const USAGE_HISTORY_IMPORT_STATUSES = [
  "ok",
  "unavailable",
  "error",
  "disabled",
  "unknown",
] as const;
export type UsageHistoryImportStatus = (typeof USAGE_HISTORY_IMPORT_STATUSES)[number];

/**
 * Server-side debug facts for "Copy diagnostics": what the Node side of this
 * plugin sees, so a stale webview and a stale server build are distinguishable.
 *
 * Every field is a closed name, a count or a bounded literal. There are
 * deliberately no paths, usernames, account labels, ids, hashes, tokens,
 * prompts or session ids: a diagnostics read must be safe to paste. Additive
 * fields are optional so an older server still answers a newer client.
 */
export interface DashboardServerFacts {
  app: "opencode-quota-gui";
  /** Contract revision of the server bundle that produced these facts. */
  contractVersion: number;
  /** Package version and build stamp the server bundle was stamped with. */
  version?: string;
  build?: string;
  runtime?: {
    /** `process.platform` (`win32`, `darwin`, `linux`). */
    platform?: string;
    /** Kernel release (`os.release()`), never a filesystem path. */
    release?: string;
    /** `process.arch`. */
    arch?: string;
    /** Node version (`process.version`). */
    node?: string;
    /** OpenCode host version the server already resolved at startup. */
    hostVersion?: string;
    loadMode?: PluginLoadMode;
  };
  usageHistory?: {
    engine: UsageStoreEngine;
    schemaVersion?: number;
    seriesCount?: number;
    /** Date the oldest reading was recorded. Date only, never a clock time. */
    oldestReadingDate?: string;
    newestReadingDate?: string;
  };
  imports?: readonly {
    harness: UsageImportHarness;
    enabled: boolean;
    status: UsageHistoryImportStatus;
  }[];
  analyticsWorker?: AnalyticsWorkerState;
}

/** Values a settings payload may carry across the JSON boundary (`null` clears). */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Browser-safe mirror of core `AccountingResultType`. */
export type AccountingResultType =
  | "quota"
  | "rate_limit"
  | "usage"
  | "spend"
  | "budget"
  | "balance"
  | "status";

/** Browser-safe mirror of core `AccountingWindow`. */
export type AccountingWindow =
  | "rpm"
  | "hour"
  | "five_hour"
  | "day"
  | "week"
  | "month"
  | "year"
  | "mcp"
  | "code_review";

/** Browser-safe mirror of core `AccountingComponent`. */
export type AccountingComponent =
  | "current_balance"
  | "total_balance"
  | "cash_balance"
  | "gift_balance"
  | "granted_balance"
  | "topped_up_balance"
  | "remaining_credits"
  | "auto_reload"
  | "auto_reload_amount"
  | "auto_reload_trigger";

/** Browser-safe mirror of core `AccountingMetric`; also the stable row-key vocabulary. */
export type AccountingMetric =
  | { kind: "aggregate" }
  | { kind: "window"; window: AccountingWindow }
  | { kind: "component"; component: AccountingComponent }
  | { kind: "named"; name: string };

/** Browser-safe mirror of core `AccountingCountUnit`. */
export type AccountingCountUnit =
  | "request"
  | "token"
  | "credit"
  | "message"
  | "interaction"
  | "unit";

/** Browser-safe mirror of core `AccountingUnit`. */
export type AccountingUnit =
  | { kind: "currency"; code: string }
  | { kind: "count"; unit: AccountingCountUnit }
  | { kind: "custom"; symbol: string };

/** The five raw additive token categories (R31, R48). */
export interface TokenStack {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

/** A `TokenStack` with its derived total and API-equivalent cost (never provider spend). */
export interface CostedTokens extends TokenStack {
  total: number;
  apiEquivalentCostUsd: number | null;
  unpricedTokens: number;
  unknownTokens: number;
  /**
   * Portion of `apiEquivalentCostUsd` that came from OpenCode's recorded
   * per-message cost because models.dev could not price the route.
   */
  recordedCostUsd?: number;
  /**
   * Tokens priced by that recorded-cost fallback. They are already included in
   * the priced total and are never counted as unpriced/unknown tokens.
   */
  recordedCostTokens?: number;
  /**
   * `apiEquivalentCostUsd` is an upper bound: at least one contributing row
   * had prompt-cache reads charged at the input rate because its model carries
   * no catalog cache-read rate. Real cache hits bill at or below input, so the
   * figure can only be too high — printed as `≤ $x.xx`.
   *
   * Absent means every row was priced with its own cache-read rate (or with no
   * cache reads at all), never that the price is exact.
   */
  upperBound?: true;
}

/** The additive zero of a recorded total: nothing recorded, nothing priced. */
export function emptyCostedTokens(): CostedTokens {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    total: 0,
    apiEquivalentCostUsd: null,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

/**
 * Tokens of this total whose price is not included, so its cost can only be a
 * lower bound. The one completeness rule every surface reads: a partially
 * priced total is a minimum, never a measured figure.
 */
export function hasUnpricedTokens(
  tokens: Pick<CostedTokens, "unpricedTokens" | "unknownTokens">,
): boolean {
  return tokens.unpricedTokens > 0 || tokens.unknownTokens > 0;
}

/**
 * Adds one recorded token total into another. Both sides are recorded
 * quantities, so the categories and their total add up; a price survives only
 * as the sum of the prices that exist, and a total with no price stays unpriced
 * rather than claiming a measured zero.
 *
 * Shared by the host's attribution read and the Usage view's per-step sum: the
 * browser may not import `src/gui`, so the arithmetic lives here, where both
 * sides may use it.
 */
export function addCostedTokens(target: CostedTokens, source: CostedTokens): void {
  target.input += source.input;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.output += source.output;
  target.reasoning += source.reasoning;
  target.total += source.total;
  target.unpricedTokens += source.unpricedTokens;
  target.unknownTokens += source.unknownTokens;
  const usd = source.apiEquivalentCostUsd;
  if (usd !== null && Number.isFinite(usd)) {
    target.apiEquivalentCostUsd = (target.apiEquivalentCostUsd ?? 0) + usd;
  }
  if (source.recordedCostUsd !== undefined) {
    target.recordedCostUsd = (target.recordedCostUsd ?? 0) + source.recordedCostUsd;
  }
  if (source.recordedCostTokens !== undefined) {
    target.recordedCostTokens = (target.recordedCostTokens ?? 0) + source.recordedCostTokens;
  }
  // A sum that carries any upper-bound row can only be an upper bound itself.
  if (source.upperBound === true) target.upperBound = true;
}

export interface Bucket {
  startMs: number;
  endMs: number;
  tokens: CostedTokens;
}

/**
 * One entry of a payload's zone-offset table.
 *
 * From `fromMs` until the next entry, `timeZone`'s offset from UTC is
 * `offsetSeconds`, so `ms + offsetSeconds * 1000` read as UTC gives the zone's
 * wall clock. The table exists because the Psychoscript window VM has no
 * `Intl`: a client there cannot resolve a zone name, but it can add a number.
 * A transition the span contains is its own entry, which is what makes a
 * 23/25-hour local day format correctly on both sides of it.
 */
export interface UtcOffsetSpan {
  fromMs: number;
  offsetSeconds: number;
}

export interface Usage {
  range: RangeKey;
  window: RangeWindow;
  bucketUnit: BucketUnit;
  /**
   * IANA zone of the machine that owns the calendar buckets. Every bucket
   * boundary is that zone's local hour/day; the browser must format with this
   * zone rather than its own.
   */
  timeZone: string;
  /**
   * Additive: the zone's offsets across the instants this payload dates, so a
   * client without `Intl` can put every one of them on the host's calendar.
   * Sorted by `fromMs`; every earlier instant takes the first entry and every
   * later one the last. Absent on a server older than this field, where a
   * client falls back to the window's own offset.
   */
  utcOffsets?: UtcOffsetSpan[];
  buckets: Bucket[];
  totals: CostedTokens;
  stepCount: number;
  sessionCount: number;
  stale: boolean;
}

/** Grouping axis for model/provider analytics. */
export type AnalyticsDimension = "model" | "provider";

/**
 * Exact raw identity of one analytics group. `unknown` is an explicit missing
 * identity: it never aliases a known raw id, including the empty string.
 */
export type AnalyticsEntityIdentity = { kind: "known"; id: string } | { kind: "unknown" };

/** One range bucket boundary shared by every row and series in a grouped snapshot. */
export interface AnalyticsBucketBoundary {
  startMs: number;
  endMs: number;
}

/**
 * One grouped model/provider row. A parent groups by the query dimension; its
 * children group the same owned steps by the opposite dimension and are always
 * present when the subtree has usage, including a sole child.
 *
 * Rows intentionally carry totals only. Bucket series live on
 * `AnalyticsSeries`, so output stays bounded by series × buckets instead of
 * (parents + children) × buckets for long lifetimes.
 */
export interface AnalyticsGroupRow {
  identity: AnalyticsEntityIdentity;
  /** Subtree totals; token categories equal the sum of the children's. */
  tokens: CostedTokens;
  /** Distinct owning sessions in this subtree (a set union, not a row count). */
  sessionCount: number;
  /** Fork-deduplicated owned steps in this subtree. */
  stepCount: number;
  children: AnalyticsGroupRow[];
}

/**
 * One opposite-dimension contribution inside a chart series bucket. For a
 * model-series bucket, `identity` is a provider; for a provider-series bucket
 * it is a model. The bucket entries are sparse: children with zero usage are
 * omitted, and each child appears at most once per bucket.
 */
export interface AnalyticsSeriesChildBucket {
  identity: AnalyticsEntityIdentity;
  tokens: CostedTokens;
}

/**
 * One hidden same-dimension parent's additive share inside an Other bucket.
 * The shape matches `AnalyticsSeriesChildBucket`; only `identity` differs: it
 * uses the snapshot's own dimension (models when grouping by model). Entries
 * are sparse and unique per bucket, so Other's composition is inspectable
 * without a dense hidden-parent × bucket matrix.
 */
export type AnalyticsSeriesParentBucket = AnalyticsSeriesChildBucket;

/**
 * One chart series for the visible grouping level, ranked by selected-range
 * token volume. The trailing `"other"` series aggregates every entity outside
 * the top five; it is chart-only and never replaces the breakdown rows.
 */
export type AnalyticsSeries =
  | {
      kind: "entity";
      identity: AnalyticsEntityIdentity;
      tokens: CostedTokens;
      /** Aligned index-for-index with `AnalyticsGroupSnapshot.buckets`. */
      buckets: CostedTokens[];
      /**
       * Additive in-bar subdivision: the opposite-dimension children inside
       * each bucket, aligned index-for-index with `buckets`. Token categories,
       * unpriced tokens, and unknown tokens conserve that same-index bucket;
       * numeric cost also conserves it subject to floating-point rounding.
       * This host always emits it for a series with
       * usage; it is optional so older snapshots and readers remain compatible.
       */
      childBuckets?: AnalyticsSeriesChildBucket[][];
    }
  | {
      kind: "other";
      tokens: CostedTokens;
      buckets: CostedTokens[];
      /**
       * Real children of every parent outside the top five, aggregated by exact
       * child identity per bucket — never a remainder derived from a total.
       */
      childBuckets?: AnalyticsSeriesChildBucket[][];
      /**
       * Sparse hidden same-dimension parents aggregated into Other, aligned
       * index-for-index with `buckets`. Each entry is one exact raw parent
       * identity with its real bucket tokens (token categories, cost status,
       * unpriced and unknown counts), so inspection needs no row rescan and no
       * hidden-parent × bucket dense array. Only Other carries this field.
       */
      parentBuckets?: AnalyticsSeriesParentBucket[][];
    };

/**
 * Exact entity selector for a grouped query. `dimension` names the entity kind
 * independently of the query's grouping dimension, so a model detail query can
 * group by provider while filtering one model (and vice versa).
 */
export interface AnalyticsGroupFilter {
  dimension: AnalyticsDimension;
  identity: AnalyticsEntityIdentity;
}

/** Input for one grouped model/provider query. */
export interface AnalyticsGroupQuery {
  range: RangeKey;
  dimension: AnalyticsDimension;
  /**
   * Optional exact entity filter, matched by both its entity dimension and its
   * identity kind + raw id. A known empty/whitespace/delimiter-bearing id never
   * matches `unknown`. No usage in range yields zero totals and empty
   * rows/series; the echoed `filter` still identifies the selection.
   */
  filter?: AnalyticsGroupFilter;
}

/** One range-certified grouped model/provider snapshot. */
export interface AnalyticsGroupSnapshot {
  dimension: AnalyticsDimension;
  range: RangeKey;
  window: RangeWindow;
  bucketUnit: BucketUnit;
  timeZone: string;
  /** Additive: the zone's offsets across this answer's bucket boundaries. See `Usage`. */
  utcOffsets?: UtcOffsetSpan[];
  /** Echo of the applied query filter; absent for an unfiltered query. */
  filter?: AnalyticsGroupFilter;
  /** Range bucket boundaries; every series bucket aligns by index. */
  buckets: AnalyticsBucketBoundary[];
  totals: CostedTokens;
  sessionCount: number;
  stepCount: number;
  rows: AnalyticsGroupRow[];
  /**
   * Top five `rows` by selected-range token volume plus Other, for both
   * filtered and unfiltered queries. Only these series carry bucket arrays and
   * per-bucket breakdowns; Other additionally carries its hidden
   * same-dimension parent breakdown.
   */
  series: AnalyticsSeries[];
  stale: boolean;
  /**
   * Optional additive historical split for a model->provider detail query.
   * Absent on provider/model overviews and when no exact route is admitted.
   */
  temporalBreakdown?: AnalyticsTemporalBreakdown;
}

export interface QuotaCardRow {
  rowId: RowId;
  label: string;
  /** Optional short help text for the GUI row label. */
  info?: string;
  kind: "percent" | "value" | "quantity" | "boolean";
  resultType: AccountingResultType;
  metric?: AccountingMetric;
  percentRemaining?: number;
  percentUsed?: number;
  /**
   * Share of the row's quota window elapsed at mapping time, 0–100 (additive).
   * The even-use mark sits here on a used bar and at `100 - pacePercent` on a
   * remaining bar. Absent unless the row is a percent row with a trustworthy
   * window and a reset inside it.
   */
  pacePercent?: number;
  quantity?: { decimal: string; unit: AccountingUnit };
  value?: string;
  booleanValue?: boolean;
  resetAtIso?: string;
  countdown?: string;
  runway?: RunwayProjection;
  detailRows?: { label: string; value: string }[];
  /**
   * Detail lines carried by the row's value badge tooltip instead of the card
   * face. A provider opts in through its entry's `basisInBadge`; absent means
   * the row renders no badge tooltip.
   */
  badgeDetails?: { label: string; value: string }[];
  /** Additive OpenAI resets metadata; absent for every other row/provider. */
  bankedResets?: BankedResetAvailability;
}

export type RunwayProjection =
  | { kind: "before_reset"; projectedAtIso: string }
  | {
      kind: "lasts_past_reset";
      /**
       * Projected remaining percent at the reset, 0..100. The chart draws the
       * burn's own trajectory toward it; it is never the current level unless
       * nothing has been spent yet.
       */
      projectedRemainingPercent: number;
    };

/** Approved maximum number of primary quota-window references per card. */
export const PRIMARY_QUOTA_WINDOW_LIMIT = 3;

/**
 * Result types a primary quota-window reference may point at: a percentage of
 * an allowance the provider granted for a window. `spend`, `usage`, `balance`
 * and `status` rows are amounts or states, never an allowance percentage, so a
 * reference to one is malformed. `budget` covers the providers that report
 * their plan allowance as spend against a budget (Mistral Vibe); which
 * allowance is the plan's primary window stays the provider rule's decision.
 */
export const PRIMARY_QUOTA_WINDOW_RESULT_TYPES = [
  "quota",
  "rate_limit",
  "budget",
] as const satisfies readonly AccountingResultType[];

/** True when a row of this result type can back a primary quota-window ring. */
export function isPrimaryQuotaWindowResultType(resultType: AccountingResultType): boolean {
  return (PRIMARY_QUOTA_WINDOW_RESULT_TYPES as readonly AccountingResultType[]).includes(
    resultType,
  );
}

/**
 * Painted ring track: 0 outermost, 1 middle, 2 innermost.
 *
 * Which reported rows may ring is the provider rule's membership decision: its
 * window ranks, result types and `ringAllAtMost` cap select the candidates, and
 * a shared rank dedupes two identities into one ring. The order those rings
 * take is the card's effective Quota row order, so a saved row order decides
 * which ring is outermost, and the provider's shortest-window preference is
 * only the fallback for a row the caller placed nowhere. The surviving rings
 * start at track 0 with no gap between them, so one or two ring windows always
 * occupy the outer tracks. The track is assigned from the card's own set of
 * reported windows, never from current utilization. A window the user hides is
 * a client display choice: the client closes the hole, so the remaining rings
 * keep the outer tracks and the hidden window holds none.
 */
export type PrimaryQuotaWindowSlot = 0 | 1 | 2;

export interface PrimaryQuotaWindowRef {
  /** Existing row on the owning card. */
  rowId: RowId;
  /** Packed ring track, not the array position. */
  slot: PrimaryQuotaWindowSlot;
}

/**
 * Additive presentation metadata for one card (optional for backwards
 * compatibility).
 *
 * A card is never renamed, merged into another card or deleted by this: its id,
 * rows and recorded history stay its own. `duplicateOf` names the card that
 * represents the same billing account instead, and every surface that lists
 * cards hides this one for as long as the marker stands. The card remains
 * reachable through Settings and diagnostics.
 */
export interface CardPresentation {
  /** Id of the card shown in place of this one. */
  duplicateOf?: CardId;
}

export interface ProviderCard {
  /** Rows are retained from the last successful measurement. */
  stale?: true;
  cardId: CardId;
  providerId: string;
  providerLabel: string;
  /** Display-only plan shown before the account; never an identity input. */
  planLabel?: string;
  accountLabel?: string;
  /**
   * Display-only origin of this card's credential (the user's own connection
   * alias, else the credential source name). Settings shows it to tell two
   * connections with one name apart; it is never a card title and never an
   * identity input.
   */
  accountSourceLabel?: string;
  labelSource: "connection" | "org" | "account" | "provider";
  /**
   * Additive presentation metadata (optional for backwards compatibility): the
   * provider-scope card id for this card's provider and its bare hash form.
   * Settings uses these authoritative opaque values to recognize legacy
   * provider-wide hides without hashing or reconstructing identities.
   */
  providerScopeId?: CardId;
  providerScopeHash?: string;
  /** Additive: this card stands in for another account's card on every list. */
  presentation?: CardPresentation;
  rows: QuotaCardRow[];
  /**
   * Primary quota-window references for the native `session.header` rings
   * (additive, optional): unique existing allowance percent rows, at most
   * three, never spend/balance/auxiliary percentages. Each entry carries its
   * packed `slot` (0..2), so the rings of this card always start at the
   * outermost track with none empty between them. Absent means the
   * provider/card has no defensible primary mapping, not an empty quota.
   */
  primaryQuotaWindows?: PrimaryQuotaWindowRef[];
  errors: {
    label: string;
    message: string;
    retryable?: boolean;
    retryAtMs?: number;
    /**
     * Outcome of the attempt behind this error. A `cooldown` skip made no
     * request, so it is displayed as a muted retry notice, never a failure.
     */
    attemptOutcome?: QuotaAttemptOutcome;
    kind?: "intentional-filter";
    /** Source-assigned safe category; absence means unknown and consumers fail closed. */
    failureCategory?: ProviderFailureCategory;
  }[];
  /** Explicit safe field list only — never a raw `statusDetails` copy. */
  details?: { label: string; value: string }[];
  observedAtIso?: string;
  /**
   * Persistent optional-row choices (additive): stable ids and labels exist
   * even when runtime values are absent. Never synthetic zero data rows.
   * `rowId` is the stable declared field id; `aliases` lists the emitted row
   * ids that render the same field in another shape.
   */
  visibilityRows?: {
    rowId: RowId;
    label: string;
    info?: string;
    aliases?: RowId[];
  }[];
}

export interface ProjectActivityRow {
  projectId: string;
  name: string;
  tokens: CostedTokens;
  rootSessionCount: number;
  latestActivityAtMs: number;
  /**
   * This project's contribution inside every home usage bucket, aligned
   * index-for-index with `HomeSnapshot.usage.buckets`. Optional so older
   * payloads and caches keep their aggregate-only behavior.
   */
  buckets?: CostedTokens[];
}

export interface HomeSnapshot {
  generatedAtMs: number;
  range: RangeKey;
  stale: boolean;
  provisional?: true;
  /**
   * Additive: the exact replacement behind a provisional paint failed. The
   * provisional data stays visible; the UI clears its pending ring and offers
   * a retry. Absent while the exact read is pending or after it succeeds.
   */
  exactError?: string;
  /** `polledAtMs` is a poll time, not a guarantee that every provider succeeded. */
  providers: { cards: ProviderCard[]; enabledProviders: string[] | "auto"; polledAtMs: number };
  usage: Usage;
  projects: ProjectActivityRow[];
}

/** Positional analytics reads shared by the engine and worker transport. */
export interface AnalyticsRangeReader {
  home(range: RangeKey, exact?: boolean, background?: boolean): Promise<HomeSnapshot>;
  project(projectId: string, range: RangeKey): Promise<ProjectSnapshot>;
  session(sessionId: string): Promise<SessionSnapshot>;
  groups(query: AnalyticsGroupQuery): Promise<AnalyticsGroupSnapshot>;
  /**
   * Forced sync. With `range` (an analytics page asking) it covers that range
   * too and rejects when a batch failed.
   */
  refresh(range?: RangeKey): Promise<void>;
}

/**
 * A page's question about the forced analytics sync. With `range` it starts one,
 * or joins the one already running; without, it only asks how it stands.
 */
export interface AnalyticsRefreshInput {
  range?: RangeKey;
  /** A person asked: the back-off after a failed sync does not apply. */
  manual?: boolean;
}

/**
 * How the server's one forced sync stands. `idle` means this server has run
 * none, so a sync asked for earlier is lost (a plugin reload), not done.
 */
export interface AnalyticsRefreshStatus {
  state: "idle" | "running" | "done" | "failed";
}

/**
 * Independent quota/provider read (transport contract). Analytics never waits
 * on this; a quota viewer never starts the analytics worker.
 */
export interface QuotaSnapshot {
  generatedAtMs: number;
  stale: boolean;
  /** Host zone used to format `polledAtMs` and quota reset timestamps. */
  timeZone: string;
  /**
   * Additive: the zone's offsets across this answer's poll time, its reset and
   * expiry instants, and the phase changes it names. See `Usage`.
   */
  utcOffsets?: UtcOffsetSpan[];
  providers: HomeSnapshot["providers"];
  /**
   * Additive live peak/off-peak status for every temporal-capable provider.
   * Each provider marks whether this cycle discovered an account; discovery
   * only decides the default chip visibility. Absent on older hosts.
   */
  temporal?: TemporalStatusSnapshot;
}

export interface ProjectRootRow {
  sessionId: string;
  title: string;
  worktreeLabel?: string;
  tokens: CostedTokens;
  latestActivityAtMs: number;
}

export interface ProjectSnapshot {
  projectId: string;
  name: string;
  range: RangeKey;
  window: RangeWindow;
  roots: ProjectRootRow[];
  totals: CostedTokens & { sessionCount: number };
  usage: Usage;
  stale: boolean;
}

export interface SessionNode {
  sessionId: string;
  parentId?: string;
  title: string;
  /** Persisted session agent, falling back to the latest known owned assistant agent. */
  agent?: string;
  depth: number;
  worktreeLabel?: string;
  childIds: string[];
  ownTokens: CostedTokens;
  subtreeTokens: CostedTokens;
  stepCount: number;
  subtreeNodeCount: number;
  latestActivityAtMs: number;
  /**
   * Distinct provider/model/effort identities this session itself used,
   * deduplicated by the complete identity and ordered by most recent actual
   * use. `models[0]` is the last used identity; empty when none was recorded.
   */
  models: ModelIdentity[];
  /**
   * Own steps whose stored message lacked a cache-read or cache-write counter.
   * Their 0 is unknown, so the session's cache rate is unknown when this is
   * positive. Omitted when every own step recorded both counters.
   */
  cacheUnknownSteps?: number;
}

/** Provider/model plus the reasoning effort only when OpenCode recorded one. */
export interface ModelIdentity {
  providerId: string;
  modelId: string;
  effort?: string;
  /**
   * Presentation-only pricing provenance for an unversioned Claude Agent
   * alias. Never part of identity equality, dedupe, display text, tokens or
   * cost: the displayed identity is still the raw alias OpenCode recorded.
   */
  pricingAlias?: ClaudeAgentAliasPricingProvenance;
}

/**
 * How the resolver priced an unversioned Claude Agent alias, and which target
 * it chose. Serializable so worker DTOs and both surfaces share one shape.
 *
 * `catalog` means the last observed native display name still matches the
 * current models.dev catalog; it does not prove the native alias still points
 * to that model. `last-confirmed` keeps the last observed target when the
 * current catalog cannot corroborate it. `static-fallback` is a declared
 * default that was never observed from the native alias.
 */
export interface ClaudeAgentAliasPricingProvenance {
  alias: string;
  state: "catalog" | "last-confirmed" | "static-fallback" | "unavailable";
  targetProviderId?: string;
  targetModelId?: string;
  /** Saved native display name; never a static-fallback target name. */
  targetName?: string;
  /**
   * `true` only when models.dev has rates for the target; absent on payloads
   * written before this flag existed and never `true` for a catalog-listed
   * target without rates.
   */
  priced?: boolean;
  unavailableReason?: "ambiguous" | "missing";
}

export interface StepPoint {
  sessionId: string;
  messageId: string;
  /** Completion time of the assistant message (the step's chart position). */
  atMs: number;
  /**
   * OpenCode's stored assistant-message creation time. Not a request-start
   * timestamp; absent when it was not recorded as a positive number.
   */
  createdAtMs?: number;
  branch: number;
  stack: TokenStack;
  contextTokens: number;
  totalTokens: number;
  model?: ModelIdentity;
  agent?: string;
  /** The message stored no cache-read counter: `stack.cacheRead` 0 is unknown, not observed. */
  cacheReadUnknown?: true;
  /** Same for the cache-write counter. */
  cacheWriteUnknown?: true;
  /**
   * The first assistant step after a user-role message in this step's own
   * session. Position only: the DTO never carries prompt text.
   */
  inputMarker?: true;
}

export interface SessionSnapshot {
  focusSessionId: string;
  /** Host zone used to format every step/compaction timestamp. */
  timeZone: string;
  /** Additive: the zone's offsets across every instant this answer dates. See `Usage`. */
  utcOffsets?: UtcOffsetSpan[];
  /** Owning project of the focus session; the explicit parent crumb above session ancestors. */
  projectId: string;
  projectName: string;
  breadcrumbs: { sessionId: string; title: string; isFocus: boolean }[];
  nodes: SessionNode[];
  steps: StepPoint[];
  compactionMarkers: { sessionId: string; atMs: number; messageId: string }[];
  /**
   * Positions (creation time, else completion time) of the focus session's own
   * completed assistant messages that are NOT in `steps` (zero-token rows,
   * fork copies owned elsewhere). A gap spanning one is never bridged.
   * Omitted when there are none.
   */
  unobservedAtMs?: number[];
  ownSummary: CostedTokens & { stepCount: number };
  treeTotals: CostedTokens;
  stepSemantics: string;
}

export interface SettingProvenance {
  scope: "defaults" | "global" | "workspace" | "project" | "legacy";
}

export interface SettingsSnapshot {
  revision: string;
  /**
   * Absolute canonical GUI settings file path. This is the one deliberate
   * display exception requested by the user; every other field stays
   * path-redacted.
   */
  pathLabel: string;
  values: Record<string, JsonValue>;
  sources: Record<string, string>;
  /** Actual winning loader scope. Optional for older contract-2 hosts. No paths. */
  provenance?: Record<string, SettingProvenance>;
  writable: readonly string[];
  dashboard: { port: number; url: string };
  visibility: { hiddenCards: string[]; hiddenRows: string[] };
  import: {
    available: boolean;
    from?: string;
    keyCount?: number;
    issues: { key: string; message: string }[];
  };
  issues: { label: string; key: string; message: string }[];
}

export interface SettingsWriteResult {
  revision: string;
  applied: Record<string, JsonValue>;
  warnings: { key: string; message: string }[];
}

export interface ImportPreview {
  from: string;
  keys: { key: string; value: JsonValue }[];
  issues: { key: string; message: string }[];
  /** Covers the canonical file and every inherited source the import copies from. */
  expectedRevision: string;
}

/**
 * How much imported history one deletion removed. Only counts cross the wire:
 * an imported row holds hashes and counters, never anything a caller may read
 * back.
 */
export interface DeleteImportedHistoryResult {
  /** Stored invocations removed for the harness. */
  invocations: number;
  /** Imported Codex rate-limit series removed; always 0 for Claude Code. */
  rateLimitSeries: number;
}

/**
 * Host seam for the per-harness imported-history delete (`UsageRecorder`
 * satisfies it). Transports hold only this interface, so the delete never
 * reaches the store around the importer's single-flight.
 */
export interface ImportedHistoryDeleter {
  deleteImportedHistory(harness: UsageImportHarness): Promise<DeleteImportedHistoryResult>;
}

export type DashboardEventTopic = "quota.changed" | "sessions.changed" | "settings.changed";

export interface DashboardEvent {
  topic: DashboardEventTopic;
  at: number;
  /**
   * What invalidated, when the topic alone cannot say: a visibility-only
   * settings write, or a local usage-history change (an import, or the
   * imported-history delete) that may have removed rows a client still shows.
   */
  scope?: "visibility" | "usage-history";
}

/** Transport-neutral browser seam (spec §5.1); every member has a producer. */
export interface DashboardDataSource {
  health(): Promise<DashboardHealth>;
  home(input: { range: RangeKey; exact?: boolean; background?: boolean }): Promise<HomeSnapshot>;
  quota(input?: { refresh?: boolean }): Promise<QuotaSnapshot>;
  /**
   * Local observation history (v1.4.0). A read never performs a provider
   * request; it is served from the stored history the existing poll captured.
   */
  usage(input: UsageQuery): Promise<UsageSnapshot>;
  /**
   * Recorded-activity enrichment for the same range (v1.4.0 D13). A separate
   * read on purpose: `usage()` paints from stored history and never waits for
   * the analytics worker, and this one may be slow on a cold worker.
   */
  usageActivity(input: UsageQuery): Promise<UsageActivitySnapshot>;
  project(input: { projectId: string; range: RangeKey }): Promise<ProjectSnapshot>;
  session(input: { sessionId: string }): Promise<SessionSnapshot>;
  /** Range-certified grouped model/provider analytics (one exact query). */
  groups(input: AnalyticsGroupQuery): Promise<AnalyticsGroupSnapshot>;
  settings(): Promise<SettingsSnapshot>;
  saveSettings(input: {
    patch: Record<string, JsonValue>;
    expectedRevision: string;
  }): Promise<SettingsWriteResult>;
  saveVisibility(input: {
    hiddenCards: string[];
    hiddenRows: string[];
    expectedRevision: string;
  }): Promise<SettingsWriteResult>;
  importPreview(): Promise<ImportPreview>;
  importApply(input: { expectedRevision: string }): Promise<SettingsWriteResult>;
  /**
   * Optional additive seam: open the fixed canonical GUI settings file with
   * the OS default application. No arguments, no caller path.
   */
  openSettingsFile?(): Promise<void>;
  /**
   * Optional additive seam: delete one harness's imported history from the
   * plugin's private usage store. It never changes the import switches, and a
   * harness that is still enabled re-imports on its next opportunity.
   */
  deleteImportedHistory?(harness: UsageImportHarness): Promise<DeleteImportedHistoryResult>;
  subscribe(onEvent: (event: DashboardEvent) => void): () => void;
}

/** Read/write config seam for the GUI server (P2 store satisfies this Pick). */
export type GuiSettingsStore = Pick<
  DashboardDataSource,
  | "settings"
  | "saveSettings"
  | "saveVisibility"
  | "importPreview"
  | "importApply"
  | "openSettingsFile"
>;

/**
 * Cold 7d/30d/lifetime analytics catch-up reads the full source store and can
 * legitimately take tens of seconds on a slow local disk; a foreground request
 * queued behind one can add its own scoped read. The old 90 s budget retired
 * healthy workers mid-read on measured sources. Keep a finite budget above the
 * measured worst request (112.9 s on the reported source), so genuinely stuck
 * workers are still retired and recovered on the next request. The Analytics
 * view also stops re-joining a host-timed-out read after this long.
 */
export const ANALYTICS_DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
