/**
 * One snapshot service over the transport-neutral source (design spec §4.2, R9).
 *
 * Owns computation, caching, single-flight, viewer-scoped polling and
 * invalidation. Cache keys are `(kind, resourceId, range)`; quota is its own
 * key. Failures serve the last good snapshot with `stale: true` when one
 * exists. Pollers run only while at least one transport viewer (SSE or RPC) is
 * attached and ticks never overlap within a kind.
 *
 * Quota and analytics poll on independent timers: quota uses the existing
 * positive `minIntervalMs` configuration (default 60000), analytics defaults
 * to 600000. One analytics tick asks the source for at most one shared
 * underlying refresh, then re-derives only the loaded home/project/session
 * keys; a quota-only viewer therefore starts no analytics work, and a slow
 * provider cycle never delays a home/project/session read. The quota
 * registration is pinned outside the analytics LRU bound, and a viewer-scoped
 * view signal (`quota`) suspends analytics refresh even when analytics pages
 * were visited earlier.
 *
 * Retention is bounded: at most `MAX_TRACKED_PAGES` keys keep a cache entry and
 * a poll registration, ordered by actual page loads (HTTP requests), never by
 * poll ticks. Eviction removes both the cache entry and the registration. A
 * compute or poll that settles after its key was evicted still resolves its
 * caller but never caches or re-registers that key. The last viewer disconnect
 * clears all registrations (and dirties retained entries), so a reconnect only
 * polls pages that are loaded again. A tick in flight when the last viewer
 * disconnects is abandoned: it polls no further keys and discards any result
 * that settles afterwards. The same viewer epoch guards HTTP commits: a load
 * that began before the last disconnect cannot re-freshen a dirtied entry, and
 * a post-reconnect load never joins a pre-disconnect in-flight task (the old
 * caller still resolves, and its late completion cannot delete or overwrite the
 * newer one). A load on a closed service still computes for its caller but
 * never touches tracking, registration, or cache.
 *
 * An owner/source handoff uses a source generation: entries retain the
 * generation that produced them and old entries are last-good only. A
 * pre-handoff result is marked stale when the DTO supports it, or failed when
 * it does not (`SessionSnapshot`), so the previous owner's data is never
 * presented as fresh.
 *
 * No TTL, sequence, watermark, or budget machinery exists (R9).
 */

import { encodeAnalyticsGroupQueryKey } from "../contracts/analytics-entity.js";
import type {
  AnalyticsGroupQuery,
  AnalyticsGroupSnapshot,
  AnalyticsRefreshInput,
  AnalyticsRefreshStatus,
  DashboardDataSource,
  DashboardEvent,
  DashboardEventTopic,
  HomeSnapshot,
  ProjectSnapshot,
  QuotaSnapshot,
  SessionSnapshot,
} from "../contracts/dashboard.js";
import { isRecord } from "../contracts/dto-guards.js";
import { isTransientProviderFailureCategory } from "../contracts/provider-failure.js";
import type { RangeKey } from "../contracts/ranges.js";
import type { UsageActivitySnapshot, UsageRangeKey } from "../contracts/usage.js";
import { createGuiLogger, type GuiLogger } from "./log.js";
import type { UsageActivityRetention } from "./usage-activity-retention.js";

/** Default quota/provider poll interval (spec §4.2; existing config overrides). */
export const DEFAULT_QUOTA_INTERVAL_MS = 60_000;

/** Backwards-compatible alias for the quota interval (existing importers). */
export const DEFAULT_POLL_INTERVAL_MS = DEFAULT_QUOTA_INTERVAL_MS;

/** Default analytics refresh/poll interval (spec: 600000ms). */
export const DEFAULT_ANALYTICS_INTERVAL_MS = 600_000;

/**
 * Hard cap on *analytics* pages with a cache entry and poll registration (R9
 * poller fix). The independent quota registration is pinned and excluded from
 * the bound, so analytics page churn can never evict the quota poller.
 *
 * Recency is refreshed only by an actual page load (`load`, i.e. an HTTP
 * snapshot request), never by a poll tick. When a new load pushes the tracked
 * analytic set past this bound, the least recently loaded key is evicted: its
 * cache entry, poll registration, and recency record are dropped together.
 */
export const MAX_TRACKED_PAGES = 16;

/**
 * The read side of the dashboard source the service consumes. `quota` is
 * optional at this seam so older injected mocks keep compiling; production
 * always provides it and `/api/v1/quota` returns a controlled 500 otherwise.
 * `refreshAnalytics` is an optional shared worker refresh seam, and `close` is
 * closed by the lifecycle when the last lease disposes, not by this service.
 */
/** Same-key home reads must coalesce, including foreground priority joins. */
export type SnapshotSource = Pick<DashboardDataSource, "home" | "project" | "session"> & {
  quota?: DashboardDataSource["quota"];
  /** Local history only; absent means `/api/v1/usage` answers unavailable. */
  usage?: DashboardDataSource["usage"];
  /**
   * Analytics-fed recorded-activity enrichment for the same range. It is an
   * analytics key on purpose (D13): it may start the worker and may be slow,
   * which is exactly why the chart read never waits for it.
   */
  usageActivity?: DashboardDataSource["usageActivity"];
  groups?: DashboardDataSource["groups"];
  refreshAnalytics?: (range?: RangeKey) => Promise<void>;
  /** Optional worker generation notifications; never starts analytics eagerly. */
  subscribeAnalytics?: (listener: () => void) => () => void;
  close?: () => void | Promise<void>;
};

export interface SnapshotServiceOptions {
  source: SnapshotSource;
  /**
   * Quota poll interval (legacy name retained for the production lifecycle):
   * a fixed value or a getter re-read on settings changes. This is the existing
   * `minIntervalMs` setting, with no invented minimum.
   */
  minIntervalMs?: number | (() => number);
  /** Explicit quota interval; wins over `minIntervalMs`. */
  quotaIntervalMs?: number | (() => number);
  /** Analytics poll interval; defaults to `DEFAULT_ANALYTICS_INTERVAL_MS`. */
  analyticsIntervalMs?: number | (() => number);
  /** Test seam for deterministic event timestamps. */
  now?: () => number;
  /**
   * The host's last known recorded-activity snapshot per range, written by the
   * Usage enrichment read. Seeding the cache with it answers a cold open in
   * milliseconds: the payload is marked stale and a background read replaces it,
   * so the owner sees the numbers recorded last time instead of an empty header.
   */
  retainedActivity?: Pick<UsageActivityRetention, "read">;
  logger?: GuiLogger;
}

/**
 * Which surface the attached viewers are currently looking at. `quota` stops
 * automatic analytics refresh even when analytics pages were loaded before
 * (visited once is not an active interest); `analytics` restores it. Defaults
 * to `analytics` so clients that never signal keep the previous behaviour.
 */
export type SnapshotViewScope = "analytics" | "quota";

/** One viewer that carries its own active-surface scope. */
export interface SnapshotViewer {
  release(): void;
}

export interface SnapshotService
  extends Pick<
    DashboardDataSource,
    "home" | "quota" | "usage" | "usageActivity" | "project" | "session" | "groups"
  > {
  /** Invalidations broadcast over SSE (three topics, never raw snapshots). */
  subscribe(listener: (event: DashboardEvent) => void): () => void;
  /**
   * Registers a legacy unscoped viewer (HTTP/SSE); the returned disposer
   * detaches it. Its active surface comes from `setViewScope`.
   */
  addViewer(): () => void;
  /**
   * Registers a viewer that carries its own active-surface scope (RPC/native).
   * Concurrent viewers aggregate: analytics refresh runs while any viewer needs
   * analytics, regardless of other viewers' quota signals.
   */
  addScopedViewer(scope: SnapshotViewScope): SnapshotViewer;
  /**
   * A settings write: clears quota/home/project caches and broadcasts
   * `settings.changed`. `scope: "visibility"` only broadcasts (no invalidation,
   * no provider poll, no analytics change); the next quota cycle still uses the
   * current selected-provider set.
   */
  notifySettingsChanged(options?: { scope?: "visibility" }): void;
  /**
   * Local usage history changed outside a quota cycle (an import, or the
   * imported-history delete). Emitted as `quota.changed` with the scope
   * `usage-history`, so a client drops the rows a delete may have removed.
   */
  notifyUsageChanged(): void;
  /**
   * The one forced analytics sync every viewer shares. Answers at once, so no
   * transport call is held for the length of a sync.
   */
  analyticsRefresh(input: AnalyticsRefreshInput): Promise<AnalyticsRefreshStatus>;
  /**
   * OpenCode reported a credential event, which token renewals raise too. With
   * viewers it forces one coalesced quota refresh; without, it only marks the
   * cached quota stale so the next view reads fresh.
   */
  credentialsChanged(): void;
  /**
   * Viewer-scoped interest signal. An explicit `signal` (UI route change) wins
   * over an inferred `request` (a read of that kind) until the last disconnect;
   * while the scope is `quota`, analytics refresh/derivation is skipped.
   */
  setViewScope(scope: SnapshotViewScope, origin?: "signal" | "request"): void;
  /**
   * The host's active source identity changed (owner handoff in the lifecycle).
   * Cached pages belong to the previous owner, so they are marked stale; any
   * pre-handoff in-flight result is never presented as fresh (stale-marked when
   * the DTO supports it, otherwise failed), and both data topics are emitted so
   * connected clients refetch through the new source.
   */
  sourceChanged(): void;
  close(): void;
}

interface CacheEntry {
  snapshot: unknown;
  substantive: string;
  stale: boolean;
  invalidated?: boolean;
  /**
   * A forced sync ran since: the next read waits for a new compute, and this
   * payload is only the fallback if that fails.
   */
  outdated?: boolean;
  /** Source identity that produced this entry; old entries are only last-good. */
  sourceGeneration: number;
  /**
   * Usage-history version this entry was computed under (usage-history keys
   * only). A payload older than the current version predates a delete, so it is
   * last-good at most and never a fallback for a failed read.
   */
  usageVersion?: number;
}

interface InflightTask {
  promise: Promise<unknown>;
  promote?: () => void;
  /** Viewer epoch at creation; ending that session disowns this task. */
  epoch: number;
  /** Source generation at creation; a handoff disowns this task's result. */
  sourceGeneration: number;
  /** Recency generation captured when this compute should be allowed to cache. */
  version: number;
  /** Usage invalidation generation at creation; older work never re-caches. */
  usageVersion: number;
}

function quotaKey(): string {
  return "quota\u0000\u0000";
}

function homeKey(range: RangeKey): string {
  return `home\u0000\u0000${range}`;
}

function usageKey(range: UsageRangeKey): string {
  return `usage\u0000\u0000${range}`;
}

/** The enrichment read's own cache entry: never shared with the chart read. */
function usageActivityKey(range: UsageRangeKey): string {
  return `usageActivity\u0000\u0000${range}`;
}

function projectKey(projectId: string, range: RangeKey): string {
  return `project\u0000${projectId}\u0000${range}`;
}

function sessionKey(sessionId: string): string {
  return `session\u0000${sessionId}\u0000`;
}

function groupsKey(query: AnalyticsGroupQuery): string {
  return `groups\u0000${encodeAnalyticsGroupQueryKey(query)}`;
}

function kindOf(key: string): string {
  const separator = key.indexOf("\u0000");
  return separator === -1 ? key : key.slice(0, separator);
}

/**
 * Keys the analytics worker feeds. Quota and Usage are filled by the provider
 * poll (Usage reads the stored observations only), so neither waits on, is
 * invalidated by, nor is re-derived for an analytics generation. The Usage
 * enrichment (`usageActivity`) *is* analytics-fed, so it re-derives with an
 * analytics generation while the chart read never does (D13).
 */
function isAnalyticsKey(key: string): boolean {
  const kind = kindOf(key);
  return kind !== "quota" && kind !== "usage";
}

/**
 * Reads derived from the local usage history. Both are versioned by
 * `staleUsageEntries`: an observation landing, an import switch or an
 * imported-history delete invalidates them, so a read that started before the
 * invalidation is never joined, never caches its pre-invalidation result, and is
 * never a fallback after a later failure.
 */
function isUsageHistoryKey(key: string): boolean {
  const kind = kindOf(key);
  return kind === "usage" || kind === "usageActivity";
}

function topicFor(key: string): DashboardEventTopic {
  // Home used to include provider cards and emit quota.changed. It is now
  // analytics-only (usage/projects), so the independent quota read and the
  // observation-history read emit quota.changed; every analytics key is a
  // session change. Usage history is filled by the quota poll, so it refreshes
  // with that topic rather than pretending to be analytics.
  const kind = kindOf(key);
  return kind === "quota" || kind === "usage" ? "quota.changed" : "sessions.changed";
}

/**
 * Derived noise excluded from the substantive-change comparison (spec §4.2).
 *
 * `generatedAtMs`, `polledAtMs`, and `countdown` are derived display noise.
 * `sinceMs`/`untilMs` (Usage.window) and `startMs`/`endMs` (clipped Bucket
 * boundaries) advance with the real clock on every source poll without any
 * token or data change, so they must not trigger broadcasts. These four names
 * are clock boundaries only: step `atMs`, `latestActivityAtMs`, `*Iso`
 * timestamps, and every token value stay substantive.
 */
const DERIVED_NOISE_KEYS: ReadonlySet<string> = new Set([
  "generatedAtMs",
  "polledAtMs",
  "countdown",
  "sinceMs",
  "untilMs",
  "startMs",
  "endMs",
  // A provisional first paint is replaced by the same numbers: the marker is
  // presentation state, and the unconditional replacement event below clears it.
  "provisional",
  "exactError",
]);

function stripDerivedNoise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDerivedNoise);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (DERIVED_NOISE_KEYS.has(key)) continue;
      out[key] = stripDerivedNoise(child);
    }
    return out;
  }
  return value;
}

function substantiveOf(snapshot: unknown): string {
  return JSON.stringify(stripDerivedNoise(snapshot));
}

function staleFlag(value: unknown): boolean {
  return typeof value === "object" && value !== null && "stale" in value && value.stale === true;
}

/** A provisional first paint whose exact replacement is still computing. */
function isProvisional(value: unknown): value is object {
  return isRecord(value) && value.provisional === true;
}

/** Terminal exact-read failure marker on a provisional payload. */
function hasExactError(cause: unknown): boolean {
  return isRecord(cause) && "exactError" in cause && cause.exactError !== undefined;
}

/** Terminal exact-read failure carrying the still-useful provisional payload. */
function withExactFailure<T extends object>(snapshot: T, message: string): T {
  return { ...snapshot, exactError: message };
}

/**
 * True when the source payload itself reports stale data. Such a payload must
 * not enter the cache as fresh: the next read revalidates instead of serving it
 * as current until the next poll. Home/project snapshots also flag staleness on
 * `usage`; session snapshots have no `stale` field and stay unchanged.
 */
function payloadIsStale(snapshot: unknown): boolean {
  if (staleFlag(snapshot)) return true;
  if (typeof snapshot !== "object" || snapshot === null || !("usage" in snapshot)) return false;
  return staleFlag(snapshot.usage);
}

/** True when the contract carries the top-level `stale` marker. */
function hasStaleMarker(snapshot: unknown): boolean {
  return typeof snapshot === "object" && snapshot !== null && "stale" in snapshot;
}

/** Session snapshots have no `stale` field; they are served as-is. */
function markStale<T>(snapshot: T): T {
  if (!hasStaleMarker(snapshot)) return snapshot;
  return { ...snapshot, stale: true };
}

/**
 * A source handoff completed while a load that cannot carry the `stale` marker
 * was still in flight. Failing is safer than returning the previous owner's
 * payload as fresh; the transport maps it like any other snapshot failure.
 */
class SnapshotSourceChangedError extends Error {
  constructor() {
    super("Snapshot source changed before the snapshot completed");
    this.name = "SnapshotSourceChangedError";
  }
}

/** Safe log label: an allowlisted-shape code, never a raw message. */
function failureLabel(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = error.code;
    if (typeof code === "string" && /^[a-z][a-z0-9-]{0,40}$/.test(code)) return code;
  }
  return "unavailable";
}

export function createSnapshotService(options: SnapshotServiceOptions): SnapshotService {
  const logger = options.logger ?? createGuiLogger();
  const now = options.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  /**
   * A just-settled rejected compute. The host's final probe can arrive right
   * after the worker died; joining this outcome briefly avoids starting a
   * second full scan for the same logical read.
   */
  const settledFailures = new Map<
    string,
    { error: unknown; untilMs: number; epoch: number; sourceGeneration: number }
  >();
  /** One announcement per exact payload object; joined exact reads share it. */
  const announcedExact = new WeakSet<object>();
  const SETTLED_FAILURE_GRACE_MS = 5_000;
  let quotaRefresh: Promise<QuotaSnapshot> | undefined;
  let quotaPoll: Promise<boolean> | undefined;
  const computes = new Map<string, () => Promise<unknown>>();
  const inflight = new Map<string, InflightTask>();
  const listeners = new Set<(event: DashboardEvent) => void>();
  /** Key -> recency generation; Map insertion order is LRU order. */
  const tracked = new Map<string, number>();
  let versionCounter = 0;
  /** Bumped on every Usage invalidation; in-flight usage work is versioned. */
  let usageVersionCounter = 0;
  const MAX_USAGE_INVALIDATION_RETRIES = 3;
  let analyticsSync: AnalyticsRefreshStatus["state"] = "idle";
  let analyticsSyncFailedAtMs: number | undefined;

  let viewers = 0;
  /**
   * Scoped viewers are real consumers with their own active surface. Legacy
   * (HTTP/SSE) viewers stay unscoped and vote through `viewScope`; the effective
   * scope below aggregates both instead of letting the last signal win.
   */
  const scopedViewers = new Map<number, SnapshotViewScope>();
  let nextScopedViewerId = 1;
  /**
   * Bumped when the viewer session ends (last disconnect or close). It disowns
   * in-flight poll ticks and any HTTP cache commit started before that point.
   */
  let viewerEpoch = 0;
  /**
   * Bumped when the active source identity changes (owner handoff). The cache
   * remains as last-good fallback, but pre-handoff commits and poll results must
   * not freshen it, and a new request must not join a pre-handoff task.
   */
  let sourceGeneration = 0;
  let viewScope: SnapshotViewScope = "analytics";
  /** Explicit UI signal outranks read-request inference for this viewer session. */
  let viewScopeExplicit = false;
  let quotaTimer: NodeJS.Timeout | undefined;
  let quotaRetryTimer: NodeJS.Timeout | undefined;
  let quotaRetried = false;
  let pollerEpoch = 0;
  let analyticsTimer: NodeJS.Timeout | undefined;
  let quotaTicking = false;
  let analyticsTicking = false;
  let analyticsRetryPending = false;
  /** A pending retry keeps the Usage derivation an arrived notification asked for. */
  let analyticsRetryDerivesActivity = false;
  let closed = false;
  let unsubscribeAnalytics: (() => void) | undefined;
  let analyticsNotifyChain: Promise<void> | undefined;

  function handleGenerationNotification(): void {
    if (closed || viewers === 0) return;
    const epoch = viewerEpoch;
    const run = async (): Promise<void> => {
      // Let reads already in flight finish first; otherwise an old result could
      // re-cache itself after invalidation and delay the fresh SSE event.
      const pending = Array.from(inflight.entries())
        .filter(([key]) => isAnalyticsKey(key))
        .map(([, task]) => task.promise.catch(() => undefined));
      if (pending.length > 0) await Promise.all(pending);
      if (closed || viewerEpoch !== epoch || viewers === 0) return;
      for (const [key, entry] of cache) {
        if (isAnalyticsKey(key)) entry.stale = true;
      }
      // Derivation only: the worker already produced this generation. The
      // Usage enrichment is re-derived whatever surface the viewers are on: it
      // is analytics-fed, yet the Usage view signals the quota scope, and a
      // generation that finally certifies its span must still reach it.
      await tickAnalytics(false, true, true);
    };
    analyticsNotifyChain = (analyticsNotifyChain ?? Promise.resolve())
      .then(run, run)
      .catch(() => undefined);
  }

  if (options.source.subscribeAnalytics) {
    try {
      unsubscribeAnalytics = options.source.subscribeAnalytics(handleGenerationNotification);
    } catch {
      unsubscribeAnalytics = undefined;
    }
  }

  function readInterval(configured: number | (() => number) | undefined, fallback: number): number {
    let value: number | undefined;
    try {
      value = typeof configured === "function" ? configured() : configured;
    } catch {
      value = undefined;
    }
    return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
  }

  function quotaIntervalMs(): number {
    return readInterval(
      options.quotaIntervalMs ?? options.minIntervalMs,
      DEFAULT_QUOTA_INTERVAL_MS,
    );
  }

  function analyticsIntervalMs(): number {
    return readInterval(options.analyticsIntervalMs, DEFAULT_ANALYTICS_INTERVAL_MS);
  }

  /**
   * True when any real consumer still needs analytics. A scoped analytics
   * viewer always wins, so a quota signal from a concurrent window cannot stop
   * another window's refresh. Legacy viewers vote through `viewScope`; with no
   * legacy viewer only scoped interests count.
   */
  function analyticsViewActive(): boolean {
    for (const scope of scopedViewers.values()) {
      if (scope === "analytics") return true;
    }
    const legacyViewers = viewers - scopedViewers.size;
    return legacyViewers > 0 && viewScope === "analytics";
  }

  function retainViewer(): void {
    if (closed) return;
    viewers += 1;
    if (viewers === 1) startPollers();
  }

  function releaseViewer(): void {
    if (closed) return;
    viewers = Math.max(0, viewers - 1);
    if (viewers === 0) {
      stopPollers();
      // End the viewer session: abandoned ticks poll no further keys, a
      // reconnect starts with no stale poll interests, and pages are only
      // polled again after an actual load re-registers them. Scope signals are
      // viewer-scoped and reset with it.
      viewerEpoch += 1;
      viewScope = "analytics";
      viewScopeExplicit = false;
      scopedViewers.clear();
      computes.clear();
      dirty();
    }
  }

  function emit(event: DashboardEvent): void {
    // Copy before calling out: a listener may unsubscribe while it runs.
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch {
        // A subscriber failure never breaks invalidation.
      }
    }
  }

  function evict(key: string): void {
    tracked.delete(key);
    cache.delete(key);
    computes.delete(key);
    // Any in-flight task stays in `inflight` so already-waiting callers still
    // share the result, but its guarded completion cannot cache this key.
  }

  function isQuotaKey(key: string): boolean {
    return kindOf(key) === "quota";
  }

  function analyticsTrackedCount(): number {
    let count = 0;
    for (const key of tracked.keys()) {
      if (!isQuotaKey(key)) count += 1;
    }
    return count;
  }

  /**
   * Marks a page as the most recently loaded and evicts analytics pages past
   * the bound. The quota registration is never a victim (checkpoint limitation
   * 115: analytics churn must not stop the independent quota poller).
   */
  function touch(key: string): number {
    const version = ++versionCounter;
    tracked.delete(key);
    tracked.set(key, version);
    while (analyticsTrackedCount() > MAX_TRACKED_PAGES) {
      let oldestAnalytics: string | undefined;
      for (const candidate of tracked.keys()) {
        if (!isQuotaKey(candidate)) {
          oldestAnalytics = candidate;
          break;
        }
      }
      if (oldestAnalytics === undefined) break;
      evict(oldestAnalytics);
    }
    return version;
  }

  const notifiedLoads = new WeakSet<Promise<unknown>>();

  /**
   * Foreground analytics read, stale-while-revalidate. The single analytics
   * worker cannot answer while a synchronous scan runs, so a stale entry returns
   * the last-good DTO immediately flagged stale. A key with no DTO awaits its compute. The compute stays
   * single-flight and commits when it lands; `sessions.changed` is emitted only
   * when a changed result was actually stored, so clients refetch exactly once.
   */
  function load<T>(
    key: string,
    compute: () => Promise<T>,
    force = false,
    promote?: () => void,
    foreground = false,
  ): Promise<T> {
    const prior = cache.get(key);
    const fresh = loadSingleFlight(key, compute, force, promote, foreground);
    if (force || closed || isQuotaKey(key) || !inflight.has(key)) return fresh;
    const lastGood =
      prior &&
      !prior.outdated &&
      prior.sourceGeneration === sourceGeneration &&
      hasStaleMarker(prior.snapshot)
        ? (markStale(prior.snapshot) as T)
        : undefined;
    if (lastGood === undefined) return fresh;
    const epoch = viewerEpoch;
    void fresh.then(
      (value) => {
        if (
          closed ||
          epoch !== viewerEpoch ||
          cache.get(key)?.snapshot !== value ||
          notifiedLoads.has(fresh) ||
          // The exact-replacement path owns this announcement when the prior
          // paint was provisional; the scheduler emits once for the payload.
          (prior !== undefined && isProvisional(prior.snapshot)) ||
          // A provisional entry must always announce its exact replacement,
          // even when the substantive payload is unchanged: that event is the
          // only way the UI learns the exact result has landed.
          (prior && !isProvisional(prior.snapshot) && substantiveOf(value) === prior.substantive)
        ) {
          return;
        }
        notifiedLoads.add(fresh);
        emit({ topic: topicFor(key), at: now() });
      },
      () => {},
    );
    return Promise.resolve(lastGood);
  }

  function loadSingleFlight<T>(
    key: string,
    compute: () => Promise<T>,
    force = false,
    promote?: () => void,
    foreground = false,
    usageRetry = 0,
  ): Promise<T> {
    const epoch = viewerEpoch;
    const generation = sourceGeneration;
    const usageVersion = usageVersionCounter;
    // A closed service does not track, register, or cache: the caller still
    // gets its computation, but a probe (or a late request) cannot repopulate
    // state that close() released.
    const version = closed ? 0 : touch(key);
    if (!closed) computes.set(key, compute);
    const existing = cache.get(key);
    if (
      !force &&
      existing &&
      existing.sourceGeneration === sourceGeneration &&
      (!existing.stale ||
        (isQuotaKey(key) && !existing.invalidated && payloadIsStale(existing.snapshot)))
    ) {
      // SAFETY: `load<T>` is only called with a key built from `(kind, resourceId,
      // range)`, and the entry under this key was stored by a compute of that key.
      return Promise.resolve(existing.snapshot as T);
    }

    const pending = inflight.get(key);
    if (
      pending &&
      pending.epoch === epoch &&
      pending.sourceGeneration === generation &&
      // A usage-history read must not join work that started before the latest
      // local history invalidation: that result may already be known stale.
      (!isUsageHistoryKey(key) || pending.usageVersion === usageVersion)
    ) {
      if (foreground && pending.promote) {
        pending.promote();
        pending.promote = undefined;
      }
      // The key was requested again in the same viewer session and source
      // generation while its compute was still pending: preserve single-flight
      // and let it cache again.
      if (!closed) pending.version = version;
      // SAFETY: same key contract as the cache above; the inflight task was created
      // by a `load<T>` call for this exact key.
      return pending.promise as Promise<T>;
    }
    // A pending task from an ended viewer session or a previous source identity
    // is disowned: this caller runs its own compute instead.

    const settled = settledFailures.get(key);
    if (settled !== undefined) {
      if (
        !force &&
        settled.epoch === epoch &&
        settled.sourceGeneration === generation &&
        settled.untilMs > now()
      ) {
        return Promise.reject<T>(settled.error);
      }
      settledFailures.delete(key);
    }

    let computation: Promise<T>;
    try {
      computation = compute();
    } catch (error: unknown) {
      computation = Promise.reject(error);
    }

    const task: InflightTask = {
      promote,
      epoch,
      sourceGeneration: generation,
      promise: Promise.resolve(),
      version,
      usageVersion,
    };
    const attempt = (async (): Promise<T> => {
      let snapshot: T;
      try {
        snapshot = await computation;
      } catch (error: unknown) {
        const fallback = tracked.get(key) === task.version ? cache.get(key) : undefined;
        // A previous owner's last-good entry may be served only when the DTO
        // can carry the stale marker. Session snapshots cannot, so their
        // failure is surfaced rather than presented as fresh old-owner data.
        // A usage-history payload computed before the latest invalidation is
        // older than the current history (a delete removed its rows), so it is
        // never served either.
        if (
          !fallback ||
          (isUsageHistoryKey(key) && fallback.usageVersion !== usageVersionCounter) ||
          (fallback.sourceGeneration !== sourceGeneration && !hasStaleMarker(fallback.snapshot))
        ) {
          if (!closed) {
            settledFailures.set(key, {
              error,
              epoch: task.epoch,
              sourceGeneration: task.sourceGeneration,
              untilMs: now() + SETTLED_FAILURE_GRACE_MS,
            });
          }
          throw error;
        }
        if (!closed && task.epoch === viewerEpoch && task.sourceGeneration === sourceGeneration) {
          fallback.stale = true;
          logger.warn("snapshot compute failed; serving last good snapshot", failureLabel(error));
        }
        // SAFETY: the cached entry under this key is a previous successful compute
        // of the same `(kind, resourceId, range)` key, so it is a T snapshot.
        return markStale(fallback.snapshot) as T;
      }

      // Local history changed while this usage read was computed: the result
      // may predate the newest observation. Drop it and retry rather than paint
      // or cache it; a bounded retry prevents a pathological livelock.
      if (isUsageHistoryKey(key) && task.usageVersion !== usageVersionCounter) {
        if (usageRetry >= MAX_USAGE_INVALIDATION_RETRIES) {
          throw new Error("usage snapshot invalidated");
        }
        return loadSingleFlight(key, compute, true, promote, foreground, usageRetry + 1);
      }

      settledFailures.delete(key);
      // A commit belongs to the viewer session and source identity that started
      // the load: a disconnect or owner handoff already dirtied the entries, so
      // an old result never re-freshens them.
      if (
        !closed &&
        task.epoch === viewerEpoch &&
        task.sourceGeneration === sourceGeneration &&
        task.usageVersion === usageVersionCounter &&
        tracked.get(key) === task.version
      ) {
        cache.set(key, {
          snapshot,
          substantive: substantiveOf(snapshot),
          // A payload the source already reports stale stays a cache hit only
          // for this caller; the next read must recompute rather than serve
          // stale data as fresh until the next poll.
          stale: payloadIsStale(snapshot),
          sourceGeneration: task.sourceGeneration,
          ...(isUsageHistoryKey(key) ? { usageVersion: task.usageVersion } : {}),
        });
        return snapshot;
      }

      if (task.sourceGeneration !== sourceGeneration) {
        // A handoff happened while this load was in flight. Never present the
        // previous owner's payload as fresh: mark it when the contract supports
        // it, otherwise fail like a post-handoff read would.
        if (!hasStaleMarker(snapshot)) throw new SnapshotSourceChangedError();
        return markStale(snapshot);
      }
      return snapshot;
    })();
    task.promise = attempt.finally(() => {
      // Never delete a newer task that replaced this one after reconnect.
      if (inflight.get(key) === task) inflight.delete(key);
    });

    inflight.set(key, task);
    return task.promise as Promise<T>;
  }

  /**
   * Polls one registered key. Returns false when the viewer session ended or
   * the service closed and the tick must stop.
   */
  async function pollOne(
    key: string,
    compute: () => Promise<unknown>,
    epoch: number,
    changed: Set<DashboardEventTopic>,
    onSnapshot?: (snapshot: unknown) => void,
  ): Promise<boolean> {
    const generation = sourceGeneration;
    const usageVersion = usageVersionCounter;
    if (closed || viewerEpoch !== epoch || viewers === 0) return false;
    if (computes.get(key) !== compute) return true;
    if (inflight.has(key)) return true;
    const version = tracked.get(key);
    if (version === undefined) return true;
    let snapshot: unknown;
    try {
      snapshot = await compute();
    } catch (error: unknown) {
      // A key evicted (or re-loaded) while the poll was pending must not be
      // marked current by this late result; an ended viewer session or a
      // previous source identity must not be updated or logged for at all.
      if (closed || viewerEpoch !== epoch || viewers === 0) return false;
      if (sourceGeneration !== generation) return false;
      if (tracked.get(key) === version && computes.get(key) === compute) {
        const entry = cache.get(key);
        if (entry) entry.stale = true;
        logger.warn("snapshot poll failed", failureLabel(error));
      }
      return true;
    }
    // Late poll results never resurrect an evicted key, overwrite a key loaded
    // again mid-poll, land in a viewer session that has ended, or cross a
    // source-identity handoff.
    if (closed || viewerEpoch !== epoch || viewers === 0) return false;
    if (sourceGeneration !== generation) return false;
    if (tracked.get(key) !== version || computes.get(key) !== compute) return true;
    // A usage-history derivation that read the history before the latest
    // invalidation must not publish or cache its result: the imported rows it
    // counted are gone, so the entry stays stale and the next read recomputes.
    if (isUsageHistoryKey(key) && usageVersion !== usageVersionCounter) {
      const entry = cache.get(key);
      if (entry) entry.stale = true;
      return true;
    }
    const substantive = substantiveOf(snapshot);
    const entry = cache.get(key);
    const stale = payloadIsStale(snapshot);
    const changedNow =
      entry === undefined ||
      entry.stale !== stale ||
      entry.substantive !== substantive ||
      (isQuotaKey(key) &&
        (entry.snapshot as QuotaSnapshot).providers.polledAtMs !==
          (snapshot as QuotaSnapshot).providers.polledAtMs);
    cache.set(key, {
      snapshot,
      substantive,
      stale,
      sourceGeneration: generation,
      ...(isUsageHistoryKey(key) ? { usageVersion } : {}),
    });
    onSnapshot?.(snapshot);
    if (changedNow) changed.add(topicFor(key));
    return true;
  }

  async function tickQuota(earlyRetry = false): Promise<void> {
    if (quotaTicking || quotaRefresh || closed || viewers === 0) return;
    if (!earlyRetry && quotaRetryTimer) {
      clearTimeout(quotaRetryTimer);
      quotaRetryTimer = undefined;
      quotaRetried = true;
    }
    quotaTicking = true;
    const epoch = viewerEpoch;
    const tickPollerEpoch = pollerEpoch;
    const generation = sourceGeneration;
    const changed = new Set<DashboardEventTopic>();
    let polledSnapshot: QuotaSnapshot | undefined;
    try {
      // Copy before the async body: `load` can register new computes while a
      // tick awaits, and one tick must not grow while it runs.
      for (const [key, compute] of Array.from(computes)) {
        if (kindOf(key) !== "quota") continue;
        const poll = pollOne(key, compute, epoch, changed, (snapshot) => {
          polledSnapshot = snapshot as QuotaSnapshot;
        });
        quotaPoll = poll;
        try {
          if (!(await poll)) break;
        } finally {
          if (quotaPoll === poll) quotaPoll = undefined;
        }
      }
    } finally {
      quotaTicking = false;
    }

    if (closed || viewerEpoch !== epoch || pollerEpoch !== tickPollerEpoch) return;
    if (sourceGeneration !== generation) return;
    if (polledSnapshot) {
      const eligible = polledSnapshot.providers.cards.some((card) =>
        card.errors.some(
          (error) =>
            error.kind !== "intentional-filter" &&
            isTransientProviderFailureCategory(error.failureCategory) &&
            !(error.retryAtMs !== undefined && error.retryAtMs > now()),
        ),
      );
      if (!eligible) {
        quotaRetried = false;
        if (quotaRetryTimer) clearTimeout(quotaRetryTimer);
        quotaRetryTimer = undefined;
      } else if (!earlyRetry && !quotaRetried && !quotaRetryTimer && !quotaRefresh) {
        // quota-state caches per provider, so healthy accounts within the failed provider may also be re-requested once per episode.
        quotaRetryTimer = setTimeout(
          () => {
            quotaRetryTimer = undefined;
            quotaRetried = true;
            void tickQuota(true);
          },
          Math.min(10_000, quotaIntervalMs()),
        );
        quotaRetryTimer.unref();
      }
    }
    if (changed.has("quota.changed")) {
      // New provider observations change the local history this read serves.
      // Mark it stale instead of polling it: the next Usage read recomputes from
      // the stored observations without touching a provider.
      staleUsageEntries();
      emit({ topic: "quota.changed", at: now() });
    }
  }

  /**
   * `deriveUsageActivity` re-derives the loaded Usage enrichment even while
   * every viewer sits on the quota surface. It is the one analytics-fed key the
   * Usage view owns, and its view never signals the analytics scope, so a
   * generation notification is the only thing that can refresh it. Existing
   * keys only: this starts no timer and polls nothing that was not loaded.
   */
  async function tickAnalytics(
    refresh = true,
    retryIfBusy = false,
    deriveUsageActivity = false,
  ): Promise<void> {
    if (analyticsTicking) {
      // A periodic tick or another notification tick is still running. Only a
      // generation notification retries after it; periodic ticks still skip
      // (the running tick already covers their interval).
      if (retryIfBusy && !closed && viewers > 0) {
        analyticsRetryPending = true;
        // The pending request keeps the derivation scope it asked for, even
        // when the tick that is running was a periodic one that never derives.
        if (deriveUsageActivity) analyticsRetryDerivesActivity = true;
      }
      return;
    }
    if (closed || viewers === 0) return;
    // Visited once is not an active interest: while every live viewer is on
    // the quota surface, no analytics refresh or range derivation runs even
    // though keys are loaded.
    const analyticsActive = analyticsViewActive();
    if (!analyticsActive && !deriveUsageActivity) return;
    const epoch = viewerEpoch;
    // Analytics interests are exactly the loaded home/project/session keys, plus
    // the Usage enrichment when a generation notification asks for it. With
    // only quota viewers this list is empty, so no refresh and no worker start.
    const analyticsComputes = Array.from(computes).filter(([key]) =>
      analyticsActive ? isAnalyticsKey(key) : kindOf(key) === "usageActivity",
    );
    if (analyticsComputes.length === 0) return;

    analyticsTicking = true;
    const changed = new Set<DashboardEventTopic>();
    try {
      // A generation notification means fresh data already exists: derive the
      // loaded views without forcing another refresh (no feedback loop).
      // A periodic tick still performs one shared underlying refresh first.
      // A quota-only surface never asks for a new worker generation.
      if (refresh && analyticsActive && options.source.refreshAnalytics) {
        try {
          await options.source.refreshAnalytics();
        } catch (error: unknown) {
          if (!closed && viewerEpoch === epoch && viewers > 0) {
            logger.warn("analytics refresh failed", failureLabel(error));
          }
        }
      }
      for (const [key, compute] of analyticsComputes) {
        if (!(await pollOne(key, compute, epoch, changed))) break;
      }
    } finally {
      analyticsTicking = false;
      // OR-merge the scopes: a notification that arrived while this tick ran
      // must still derive the Usage enrichment, whatever this tick asked for.
      const retryDerivesUsageActivity = deriveUsageActivity || analyticsRetryDerivesActivity;
      analyticsRetryDerivesActivity = false;
      if (analyticsRetryPending) {
        analyticsRetryPending = false;
        if (!closed && viewers > 0 && viewerEpoch === epoch) {
          queueMicrotask(() => {
            void tickAnalytics(false, true, retryDerivesUsageActivity);
          });
        }
      }
    }

    if (closed || viewerEpoch !== epoch) return;
    if (changed.has("sessions.changed")) emit({ topic: "sessions.changed", at: now() });
  }

  /**
   * Makes every loaded analytics page compute again on its next read, so no
   * answer from before the sync is served as current, joined or committed
   * afterwards.
   */
  function outdateAnalyticsPages(): void {
    for (const key of Array.from(tracked.keys())) {
      if (!isAnalyticsKey(key)) continue;
      tracked.set(key, ++versionCounter);
      const entry = cache.get(key);
      if (entry) {
        entry.stale = true;
        entry.outdated = true;
      }
      inflight.delete(key);
      settledFailures.delete(key);
    }
  }

  async function runAnalyticsSync(range: RangeKey): Promise<void> {
    const generation = sourceGeneration;
    let outcome: AnalyticsRefreshStatus["state"] = "failed";
    try {
      if (options.source.refreshAnalytics) {
        await options.source.refreshAnalytics(range);
        outcome = "done";
      }
    } catch (error: unknown) {
      logger.warn("analytics refresh failed", failureLabel(error));
    }
    if (closed) return;
    // A sync of the previous owner says nothing about the current one.
    if (generation !== sourceGeneration) outcome = "idle";
    analyticsSyncFailedAtMs = outcome === "failed" ? now() : undefined;
    if (outcome === "done") outdateAnalyticsPages();
    analyticsSync = outcome;
    // Other windows re-read too. A failed sync changed nothing to read.
    if (outcome === "done") emit({ topic: "sessions.changed", at: now() });
  }

  function startPollers(): void {
    if (closed || quotaTimer || analyticsTimer) return;
    quotaTimer = setInterval(() => {
      void tickQuota();
    }, quotaIntervalMs());
    quotaTimer.unref();
    analyticsTimer = setInterval(() => {
      void tickAnalytics();
    }, analyticsIntervalMs());
    analyticsTimer.unref();
  }

  function stopPollers(): void {
    pollerEpoch += 1;
    if (quotaRetryTimer) clearTimeout(quotaRetryTimer);
    quotaRetryTimer = undefined;
    quotaRetried = false;
    if (quotaTimer) {
      clearInterval(quotaTimer);
      quotaTimer = undefined;
    }
    if (analyticsTimer) {
      clearInterval(analyticsTimer);
      analyticsTimer = undefined;
    }
  }

  /** Restarts both timers so getter-based settings are read again immediately. */
  function restartPollers(): void {
    if (closed || viewers === 0) return;
    stopPollers();
    startPollers();
  }

  function dirty(): void {
    settledFailures.clear();
    for (const entry of cache.values()) {
      entry.stale = true;
      entry.invalidated = true;
    }
  }

  /**
   * Local history changed: recompute every cached Usage range on next read,
   * including the enrichment read, which serves the imported sections.
   */
  function staleUsageEntries(): void {
    // Version the invalidation so in-flight reads cannot join pre-invalidation
    // work or cache its result, and retry instead.
    usageVersionCounter += 1;
    for (const [key, entry] of cache) {
      if (isUsageHistoryKey(key)) entry.stale = true;
    }
  }

  /**
   * A cold open has no cache entry for the enrichment, so the analytics-fed read
   * would be its first paint. The host's last known payload stands in for it: it
   * is stored marked stale, which is exactly how `load` treats a last-good
   * payload — this caller gets it at once, the read runs once in the background,
   * and the replacement announces itself when it lands.
   */
  function seedRetainedActivity(range: UsageRangeKey): void {
    if (closed) return;
    const retained = options.retainedActivity;
    if (retained === undefined) return;
    const key = usageActivityKey(range);
    if (cache.has(key) || inflight.has(key)) return;
    let snapshot: UsageActivitySnapshot | undefined;
    try {
      snapshot = retained.read(range);
    } catch {
      return;
    }
    if (snapshot === undefined || snapshot.range !== range) return;
    cache.set(key, {
      snapshot: { ...snapshot, stale: true as const },
      substantive: substantiveOf(snapshot),
      stale: true,
      sourceGeneration,
      usageVersion: usageVersionCounter,
    });
  }

  const service: SnapshotService = {
    home: (input) => {
      const key = homeKey(input.range);
      const request = load(
        key,
        () => {
          const homeRequest =
            input.background && input.exact === true
              ? { range: input.range, background: true, exact: true }
              : input.background
                ? { range: input.range, background: true }
                : input.exact === true
                  ? { range: input.range, exact: true }
                  : { range: input.range };
          return options.source.home(homeRequest);
        },
        // An exact read is an explicit revalidation request and must not be
        // satisfied by a cached provisional/marker entry.
        input.exact === true,
        input.background
          ? () => {
              void options.source.home({ range: input.range }).catch(() => {});
            }
          : undefined,
        !input.background,
      );
      void request.then(
        (snapshot) => {
          if (
            !isProvisional(snapshot) ||
            hasExactError(snapshot) ||
            cache.get(key)?.snapshot !== snapshot ||
            closed
          )
            return;
          const exact = load(
            key,
            () => options.source.home({ range: input.range, exact: true, background: true }),
            // An exact replacement is explicitly requested; a still-cached
            // provisional paint must never satisfy it.
            true,
            () => {
              void options.source.home({ range: input.range, exact: true }).catch(() => {});
            },
          );
          const settle = () => {
            const current = cache.get(key);
            if (closed || !current || !isProvisional(current.snapshot)) return;
            if (hasExactError(current.snapshot)) return;
            const failed = withExactFailure(
              current.snapshot,
              "The exact analytics read failed. Retry to finish this range.",
            );
            cache.set(key, {
              ...current,
              snapshot: failed,
              substantive: substantiveOf(failed),
              // Keep the provisional data as a cache hit, but advertise the
              // terminal status. A manual exact retry forces a fresh compute.
              stale: false,
            });
            emit({ topic: topicFor(key), at: now() });
          };
          void exact.then(
            (value) => {
              if (isProvisional(value)) {
                settle();
                return;
              }
              if (isRecord(value)) {
                if (announcedExact.has(value)) return;
                announcedExact.add(value);
              }
              emit({ topic: topicFor(key), at: now() });
            },
            () => settle(),
          );
        },
        () => {},
      );
      return request;
    },
    analyticsRefresh: async ({ range, manual }) => {
      if (closed) return { state: "failed" };
      if (range !== undefined && analyticsSync !== "running") {
        // A page asking on its own never retries a sync that just failed.
        const backingOff =
          manual !== true &&
          analyticsSyncFailedAtMs !== undefined &&
          now() - analyticsSyncFailedAtMs < DEFAULT_ANALYTICS_INTERVAL_MS;
        if (backingOff) return { state: "failed" };
        analyticsSync = "running";
        void runAnalyticsSync(range);
      }
      return { state: analyticsSync };
    },
    quota: (input) => {
      const compute = () => {
        if (!options.source.quota) {
          return Promise.reject(new Error("Quota source unavailable"));
        }
        return options.source.quota();
      };
      if (!input?.refresh) return load(quotaKey(), compute);
      if (quotaRefresh) return quotaRefresh;
      const refresh = (async () => {
        await quotaPoll;
        await inflight.get(quotaKey())?.promise.catch(() => undefined);
        const cached = cache.get(quotaKey());
        if (cached) cached.stale = true;
        const forcedCompute = () => options.source.quota!({ refresh: true });
        try {
          const result = await load(quotaKey(), forcedCompute, true);
          if (!closed) {
            // A manual refresh records observations too, exactly like the timer.
            staleUsageEntries();
            emit({ topic: "quota.changed", at: now() });
          }
          return result;
        } finally {
          if (!closed && computes.get(quotaKey()) === forcedCompute)
            computes.set(quotaKey(), compute);
        }
      })();
      quotaRefresh = refresh;
      void refresh
        .finally(() => {
          if (quotaRefresh === refresh) quotaRefresh = undefined;
        })
        .catch(() => undefined);
      return refresh;
    },
    usage: (input) =>
      load(usageKey(input.range), () => {
        if (!options.source.usage) {
          return Promise.reject(new Error("Usage source unavailable"));
        }
        return options.source.usage(input);
      }),
    usageActivity: (input) => {
      seedRetainedActivity(input.range);
      return load(usageActivityKey(input.range), () => {
        if (!options.source.usageActivity) {
          return Promise.reject(new Error("Usage activity source unavailable"));
        }
        return options.source.usageActivity(input);
      });
    },
    project: (input) =>
      load(projectKey(input.projectId, input.range), () =>
        options.source.project({ projectId: input.projectId, range: input.range }),
      ),
    session: (input) =>
      load(sessionKey(input.sessionId), () =>
        options.source.session({ sessionId: input.sessionId }),
      ),
    groups: (query) =>
      load(groupsKey(query), () => {
        if (!options.source.groups) {
          return Promise.reject(new Error("Analytics groups source unavailable"));
        }
        return options.source.groups(query);
      }),

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    addViewer() {
      if (closed) return () => {};
      retainViewer();
      let released = false;
      return () => {
        if (released || closed) return;
        released = true;
        releaseViewer();
      };
    },

    addScopedViewer(scope) {
      if (closed) return { release: () => {} };
      const id = nextScopedViewerId;
      nextScopedViewerId += 1;
      scopedViewers.set(id, scope);
      retainViewer();
      let released = false;
      return {
        release: () => {
          if (released || closed) return;
          released = true;
          scopedViewers.delete(id);
          releaseViewer();
        },
      };
    },

    notifyUsageChanged(): void {
      if (closed) return;
      staleUsageEntries();
      // The scope tells a client this is a local history change, not a poll: a
      // delete may have removed rows it still shows, so it drops that payload.
      emit({ topic: "quota.changed", at: now(), scope: "usage-history" });
    },

    credentialsChanged(): void {
      if (closed) return;
      if (viewers > 0) {
        void service.quota({ refresh: true }).catch(() => undefined);
        return;
      }
      const cached = cache.get(quotaKey());
      if (cached) {
        cached.stale = true;
        cached.invalidated = true;
      }
    },

    notifySettingsChanged(settingsOptions?: { scope?: "visibility" }): void {
      if (closed) return;
      if (settingsOptions?.scope !== "visibility") {
        for (const [key, entry] of cache) {
          const kind = kindOf(key);
          if (kind === "quota" || kind === "home" || kind === "project") {
            entry.stale = true;
            entry.invalidated = true;
          }
        }
        // Import toggles and visibility settings change what Usage serves.
        staleUsageEntries();
        // Re-read both interval getters from live settings (R16).
        restartPollers();
      }
      const event: DashboardEvent = { topic: "settings.changed", at: now() };
      if (settingsOptions?.scope) event.scope = settingsOptions.scope;
      emit(event);
    },

    setViewScope(scope, origin = "signal") {
      if (closed) return;
      // A later read-request must not undo the UI's explicit route signal.
      if (origin === "request" && viewScopeExplicit) return;
      viewScope = scope;
      if (origin === "signal") viewScopeExplicit = true;
    },

    sourceChanged(): void {
      if (closed) return;
      if (quotaRetryTimer) clearTimeout(quotaRetryTimer);
      quotaRetryTimer = undefined;
      quotaRetried = false;
      // The cached payloads remain useful as last-good fallback, but they must
      // never be served as fresh data from the previous owner.
      sourceGeneration += 1;
      dirty();
      emit({ topic: "quota.changed", at: now() });
      emit({ topic: "sessions.changed", at: now() });
    },

    close(): void {
      if (closed) return;
      closed = true;
      viewerEpoch += 1;
      stopPollers();
      if (unsubscribeAnalytics) {
        unsubscribeAnalytics();
        unsubscribeAnalytics = undefined;
      }
      listeners.clear();
      computes.clear();
      cache.clear();
      inflight.clear();
      settledFailures.clear();
      tracked.clear();
      scopedViewers.clear();
    },
  };
  return service;
}
