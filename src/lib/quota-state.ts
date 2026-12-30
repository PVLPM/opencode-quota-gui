import { createHash } from "node:crypto";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { rowKeyForEntry } from "../contracts/identity.js";
import { CLAUDE_AGENT_RESETS_ROW_KEY } from "../contracts/openai-quota.js";
import {
  isCredentialRejection,
  isTransientProviderFailureCategory,
} from "../contracts/provider-failure.js";
import { writeJsonAtomic } from "./atomic-json.js";
import type {
  QuotaProvider,
  QuotaProviderCacheContext,
  QuotaProviderContext,
  QuotaProviderResult,
  QuotaToastEntry,
} from "./entries.js";
import { QUOTA_FORCE_REFRESH } from "./entries.js";

export { QUOTA_FORCE_REFRESH } from "./entries.js";

import { getGuiPrivateCacheDir } from "./private-state-paths.js";
import { getQuotaProviderDisplayLabel, isLiveLocalUsageProviderId } from "./provider-metadata.js";
import type { QuotaProviderDefinition } from "./quota-providers.js";
import {
  QUOTA_PROVIDERS_AGGREGATE_ID,
  selectEligibleQuotaProviderDefinitions,
} from "./quota-providers.js";
import type { PersistedQuotaProviderCacheEntry } from "./quota-state-codec.js";
import {
  cloneQuotaProviderResult,
  decodePersistedQuotaProviderCacheEntry,
  describeQuotaProviderResultViolation,
  encodePersistedQuotaProviderCacheEntry,
  normalizeQuotaProviderResult,
} from "./quota-state-codec.js";
import { updateQuotaTelemetrySnapshot } from "./quota-telemetry.js";
import {
  isProcessLocalResolvedAuthIdentity,
  type ResolvedAuthIdentity,
} from "./resolved-auth-identity.js";
import { getPackageVersion } from "./version.js";

const QUOTA_PROVIDER_CACHE_PACKAGE_VERSION_FALLBACK = "unknown";
const QUOTA_PROVIDER_CACHE_DIRNAME = "quota-provider-state";
const QUOTA_PROVIDER_CACHE_RETENTION_MS = 24 * 60 * 60 * 1000;
const QUOTA_PROVIDER_CACHE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function isClaudeResetsEntry(entry: QuotaToastEntry): boolean {
  return "rowKey" in entry && entry.rowKey === CLAUDE_AGENT_RESETS_ROW_KEY;
}

function retainedEntryIdentity(entry: QuotaToastEntry): string {
  // Legacy rows without a typed semantic or explicit rowKey all share the aggregate row key, so
  // their name keeps distinct untyped rows from colliding in the identity.
  const legacyName = entry.semantic === undefined && entry.rowKey === undefined ? entry.name : "";
  return JSON.stringify([entry.accounting.sourceId ?? "", rowKeyForEntry(entry), legacyName]);
}

/**
 * Previous rows a partial failure still has to carry: every last-good row whose stable identity
 * is absent from the current rows, in their stored order. Current rows win for the same identity.
 */
export function missingRetainedEntries(
  current: readonly QuotaToastEntry[],
  previous: readonly QuotaToastEntry[],
): QuotaToastEntry[] {
  const seen = new Set(current.map(retainedEntryIdentity));
  const missing: QuotaToastEntry[] = [];
  for (const entry of previous) {
    const identity = retainedEntryIdentity(entry);
    if (seen.has(identity)) continue;
    seen.add(identity);
    missing.push(entry);
  }
  return missing;
}

/**
 * What a provider's optional Claude Agent saved-resets read established for one result. It is kept
 * off the DTO on purpose: it describes this attempt, never the inventory, so it must not be cached,
 * persisted or exported. `measured` owns the inventory (including a measured absence); `skipped`
 * and `failed` made no successful measurement, so an earlier unexpired row may be carried;
 * `rejected` is a credential rejection and must never carry.
 */
export type ClaudeAgentSavedResetsRead = "measured" | "skipped" | "failed" | "rejected";

const claudeAgentSavedResetsReadByResult = new WeakMap<object, ClaudeAgentSavedResetsRead>();

/** Records what a provider's optional saved-resets read established for this result. */
export function markClaudeAgentSavedResetsRead<T extends QuotaProviderResult>(
  result: T,
  read: ClaudeAgentSavedResetsRead,
): T {
  claudeAgentSavedResetsReadByResult.set(result, read);
  return result;
}

/** The read outcome a provider recorded for this result, absent when it made no claim. */
export function claudeAgentSavedResetsReadState(
  result: QuotaProviderResult,
): ClaudeAgentSavedResetsRead | undefined {
  return claudeAgentSavedResetsReadByResult.get(result);
}

/**
 * Saved-resets rows with credits whose `expiresAtIso` has passed removed. Unknown (absent)
 * and explicit-null expiries are kept; `availableCount` and `value` are rewritten, and a row
 * with no remaining credit is dropped. Every cached or retained path must apply this so an
 * expired credit is never shown as still available.
 */
export function withoutExpiredClaudeResetEntries(
  entries: readonly QuotaToastEntry[],
  nowMs: number = Date.now(),
): QuotaToastEntry[] {
  return entries.flatMap((entry): QuotaToastEntry[] => {
    if (!isClaudeResetsEntry(entry) || entry.kind !== "value" || !entry.bankedResets)
      return [entry];
    const credits = entry.bankedResets.credits.filter(
      (credit) =>
        typeof credit.expiresAtIso !== "string" || Date.parse(credit.expiresAtIso) > nowMs,
    );
    const availableCount =
      entry.bankedResets.availableCount - (entry.bankedResets.credits.length - credits.length);
    return availableCount > 0
      ? [
          {
            ...entry,
            value: `${availableCount} available`,
            bankedResets: { availableCount, credits },
          },
        ]
      : [];
  });
}

/** Cached reads must not show a saved reset past its expiry. */
function withoutExpiredClaudeResets(result: QuotaProviderResult): QuotaProviderResult {
  if (!result.entries.some(isClaudeResetsEntry)) return result;
  return { ...result, entries: withoutExpiredClaudeResetEntries(result.entries) };
}

/**
 * Carries a previously measured saved-resets row onto a fresh, error-less result whose cycle made
 * no successful measurement of the inventory. A skipped read made no request and a failed read
 * proved nothing about the inventory, so the row - and only the row, keeping its measured expiry -
 * travels; the measurement itself stays this cycle's. A row whose credits have all expired is
 * dropped.
 *
 * The carry needs positive evidence of such an outcome. A result that measured no saved reset and
 * one that never asked are the same shape otherwise, and resurrecting the row a fresh measurement
 * just disproved would keep a dead inventory visible until every credit expired. A credential
 * rejection (`rejected`) forbids the carry as well.
 */
function withCarriedClaudeResets(
  snapshot: QuotaProviderResult,
  previous: QuotaProviderResult | undefined,
  read: ClaudeAgentSavedResetsRead | undefined,
): QuotaProviderResult {
  if (read !== "skipped" && read !== "failed") return snapshot;
  if (snapshot.entries.some(isClaudeResetsEntry)) return snapshot;
  const measured = previous?.entries.filter(isClaudeResetsEntry) ?? [];
  if (measured.length === 0) return snapshot;
  const carried = withoutExpiredClaudeResets({ ...snapshot, entries: measured }).entries;
  if (carried.length === 0) return snapshot;
  return { ...snapshot, entries: [...snapshot.entries, ...carried] };
}

/** Previous non-entry metadata a failed snapshot omitted, keeping the snapshot's own outcome. */
function retainedSnapshot(
  previous: QuotaProviderResult,
  snapshot: QuotaProviderResult,
  entries: QuotaToastEntry[],
): QuotaProviderResult {
  const accounts = snapshot.accounts ?? previous.accounts;
  const planLabel = snapshot.planLabel ?? previous.planLabel;
  const presentation = snapshot.presentation ?? previous.presentation;
  const rawDetails = snapshot.rawDetails ?? previous.rawDetails;
  return withoutExpiredClaudeResets({
    ...previous,
    ...snapshot,
    ...(accounts !== undefined ? { accounts } : {}),
    ...(planLabel !== undefined ? { planLabel } : {}),
    ...(presentation !== undefined ? { presentation } : {}),
    ...(rawDetails !== undefined ? { rawDetails } : {}),
    entries,
  });
}

const inMemoryCache = new Map<string, PersistedQuotaProviderCacheEntry & { stale?: boolean }>();
const inFlightByKey = new Map<string, Promise<QuotaProviderResult>>();
const refreshByKey = new Map<string, Promise<QuotaProviderResult>>();

/**
 * Genuine measurement time of one returned provider result, kept off the DTO.
 * A fresh fetch records its completion/cache-entry timestamp; a memory or disk
 * replay records the cache entry's original timestamp, so the same measurement
 * read twice maps to the same usage sample. Clones must be re-marked.
 */
const measuredAtByResult = new WeakMap<object, number>();

export function quotaResultMeasuredAtMs(result: QuotaProviderResult): number | undefined {
  return measuredAtByResult.get(result);
}

export function markQuotaResultMeasuredAt<T extends QuotaProviderResult>(
  result: T,
  measuredAtMs: number,
): T {
  measuredAtByResult.set(result, measuredAtMs);
  return result;
}

function measuredClone(result: QuotaProviderResult, measuredAtMs: number): QuotaProviderResult {
  return markQuotaResultMeasuredAt(cloneQuotaProviderResult(result), measuredAtMs);
}

type ProcessLocalLatestEntry = { result: QuotaProviderResult; timestamp: number };
let processLocalLatestByRuntime = new WeakMap<
  object,
  WeakMap<QuotaProvider, Map<string, ProcessLocalLatestEntry>>
>();
let lastPruneAtMs = 0;

export function buildQuotaProviderStateCacheKey(
  providerId: string,
  ctx: QuotaProviderContext,
  options: {
    runtimeEligibleQuotaProviders?: readonly QuotaProviderDefinition[];
    resolvedAuthIdentity?: ResolvedAuthIdentity;
  } = {},
): string {
  const cursorPlan = ctx.config.cursorPlan;
  const cursorIncludedApiUsd = ctx.config.cursorIncludedApiUsd ?? "";
  const cursorBillingCycleStartDay = ctx.config.cursorBillingCycleStartDay ?? "";
  const opencodeGoWindows = ctx.config.opencodeGoWindows?.join(",") ?? "";
  const onlyCurrentModel = ctx.config.onlyCurrentModel ? "yes" : "no";
  const currentModel = ctx.config.currentModel ?? "";
  const currentProviderID = ctx.config.currentProviderID ?? "";
  const anthropicBinaryPath = ctx.config.anthropicBinaryPath ?? "";
  const isAggregateCache =
    providerId === QUOTA_PROVIDERS_AGGREGATE_ID ||
    providerId.startsWith(`${QUOTA_PROVIDERS_AGGREGATE_ID}:`);
  const relevantQuotaProviders = isAggregateCache
    ? (ctx.config.quotaProviders ?? [])
    : (ctx.config.quotaProviders ?? []).filter((definition) => definition.id === providerId);
  const quotaProvidersIdentity =
    relevantQuotaProviders.length > 0
      ? `|quotaProviders=${JSON.stringify(["quota-providers-cache-v1", relevantQuotaProviders])}`
      : "";
  const resolvedAuthIdentity = options.resolvedAuthIdentity
    ? `|resolvedAuthIdentity=${options.resolvedAuthIdentity}`
    : "";
  const runtimeEligibleIdentity = isAggregateCache
    ? `|runtimeEligibleQuotaProviders=${JSON.stringify([
        "quota-providers-runtime-eligible-v1",
        options.runtimeEligibleQuotaProviders ?? [],
      ])}`
    : "";

  return `${providerId}${quotaProvidersIdentity}${runtimeEligibleIdentity}|anthropicBinaryPath=${anthropicBinaryPath}|cursorPlan=${cursorPlan}|cursorIncludedApiUsd=${cursorIncludedApiUsd}|cursorBillingCycleStartDay=${cursorBillingCycleStartDay}|opencodeGoWindows=${opencodeGoWindows}|onlyCurrentModel=${onlyCurrentModel}|currentModel=${currentModel}|currentProviderID=${currentProviderID}${resolvedAuthIdentity}`;
}

function getQuotaProviderCacheDir(): string {
  return join(getGuiPrivateCacheDir(), QUOTA_PROVIDER_CACHE_DIRNAME);
}

function getQuotaProviderStateCacheLocator(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function getQuotaProviderCacheFileStem(providerId: string): string {
  const windowsReserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;
  if (
    providerId !== "." &&
    providerId !== ".." &&
    /^[A-Za-z0-9._-]+$/u.test(providerId) &&
    !windowsReserved.test(providerId)
  ) {
    return providerId;
  }
  return `provider-${createHash("sha256").update(providerId).digest("hex")}`;
}

export function getQuotaProviderStateCacheFilePath(providerId: string, key: string): string {
  return join(
    getQuotaProviderCacheDir(),
    `${getQuotaProviderCacheFileStem(providerId)}-${getQuotaProviderStateCacheLocator(key)}.json`,
  );
}

async function getQuotaProviderCachePackageVersion(): Promise<string> {
  return (await getPackageVersion()) ?? QUOTA_PROVIDER_CACHE_PACKAGE_VERSION_FALLBACK;
}

async function safeRm(path: string): Promise<void> {
  try {
    await rm(path, { force: true, recursive: true });
  } catch {
    // best-effort cleanup
  }
}

// In-memory entries, including Windows memory-only ones, must not outlive the
// persisted retention even when the caller asks for a longer TTL.
function pruneExpiredInMemoryQuotaProviderCache(now: number): void {
  for (const [key, entry] of inMemoryCache) {
    if (now - entry.timestamp > QUOTA_PROVIDER_CACHE_RETENTION_MS) {
      inMemoryCache.delete(key);
    }
  }
}

async function maybePrunePersistedQuotaProviderCache(now: number): Promise<void> {
  pruneExpiredInMemoryQuotaProviderCache(now);
  if (now - lastPruneAtMs < QUOTA_PROVIDER_CACHE_PRUNE_INTERVAL_MS) {
    return;
  }

  lastPruneAtMs = now;
  const cacheDir = getQuotaProviderCacheDir();

  try {
    const entries = await readdir(cacheDir, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isFile()) {
          return;
        }

        const path = join(cacheDir, entry.name);
        try {
          const info = await stat(path);
          if (now - info.mtimeMs > QUOTA_PROVIDER_CACHE_RETENTION_MS) {
            await safeRm(path);
          }
        } catch {
          // ignore unreadable files during best-effort pruning
        }
      }),
    );
  } catch {
    // missing/unreadable cache dir is non-fatal
  }
}

async function readPersistedQuotaProviderCacheEntry(params: {
  key: string;
  providerId: string;
  packageVersion: string;
  ttlMs: number;
  now: number;
  ignoreExpiry?: boolean;
}): Promise<PersistedQuotaProviderCacheEntry | null> {
  if (params.ttlMs <= 0 && !params.ignoreExpiry) {
    return null;
  }

  const path = getQuotaProviderStateCacheFilePath(params.providerId, params.key);
  const cacheLocator = getQuotaProviderStateCacheLocator(params.key);

  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    const decoded = decodePersistedQuotaProviderCacheEntry(parsed, {
      key: cacheLocator,
      providerId: params.providerId,
      packageVersion: params.packageVersion,
    });
    if (!decoded) {
      await safeRm(path);
      return null;
    }
    if (!params.ignoreExpiry && params.now - decoded.timestamp >= params.ttlMs) {
      return null;
    }

    return decoded;
  } catch {
    return null;
  }
}

async function writePersistedQuotaProviderCacheEntry(
  entry: PersistedQuotaProviderCacheEntry,
  logicalKey: string,
): Promise<void> {
  try {
    await writeJsonAtomic(getQuotaProviderStateCacheFilePath(entry.providerId, logicalKey), entry, {
      trailingNewline: true,
    });
  } catch {
    // persistence failures should not break quota fetches
  }
}

async function fetchValidatedProviderResult(
  provider: QuotaProvider,
  ctx: QuotaProviderContext,
  cacheContext?: QuotaProviderCacheContext,
): Promise<QuotaProviderResult> {
  const fetched = await provider.fetch(ctx, cacheContext);
  const normalized = normalizeQuotaProviderResult(fetched);
  if (normalized) {
    // Normalization rebuilds the result and the read outcome is deliberately not a DTO field, so
    // the provider's claim is copied forward instead of dying with the object identity.
    const read = claudeAgentSavedResetsReadState(fetched);
    if (read !== undefined) markClaudeAgentSavedResetsRead(normalized, read);
    return normalized;
  }

  return {
    attempted: true,
    entries: [],
    errors: [
      {
        label: getQuotaProviderDisplayLabel(provider.id),
        message: "Invalid normalized provider result",
      },
    ],
    statusDetails: [
      { key: "normalization_violation", value: describeQuotaProviderResultViolation(fetched) },
    ],
  };
}

async function resolveRuntimeEligibleQuotaProviders(
  providerId: string,
  ctx: QuotaProviderContext,
): Promise<QuotaProviderDefinition[] | null | undefined> {
  if (providerId !== QUOTA_PROVIDERS_AGGREGATE_ID) {
    return undefined;
  }

  try {
    const availableProviderIds = await ctx.resolveRuntimeProviderIds();
    return selectEligibleQuotaProviderDefinitions({
      definitions: ctx.config.quotaProviders ?? [],
      availableProviderIds,
      onlyCurrentModel: ctx.config.onlyCurrentModel,
      currentModel: ctx.config.currentModel,
      currentProviderID: ctx.config.currentProviderID,
    });
  } catch {
    return null;
  }
}

type ProviderCacheScope = {
  resolvedAuthIdentity?: ResolvedAuthIdentity;
  /** No protected identity storage: the key may only live in the in-memory tier. */
  memoryOnly?: boolean;
} | null;

async function resolveProviderCacheScope(
  provider: QuotaProvider,
  ctx: QuotaProviderContext,
  cacheContext: QuotaProviderCacheContext,
): Promise<ProviderCacheScope> {
  const policy = provider.cachePolicy;
  if (!policy || policy.kind === "uncached") return null;
  if (policy.kind === "account-neutral") return {};

  try {
    const resolvedAuthIdentity = await policy.resolveIdentity(ctx, cacheContext);
    if (!resolvedAuthIdentity) return null;
    return {
      resolvedAuthIdentity,
      ...(isProcessLocalResolvedAuthIdentity(resolvedAuthIdentity) ? { memoryOnly: true } : {}),
    };
  } catch {
    return null;
  }
}

/** Private, opaque identity for server-side last-good matching; never a DTO field. */
export async function getQuotaProviderResultScope(
  provider: QuotaProvider,
  ctx: QuotaProviderContext,
): Promise<string | undefined> {
  const runtimeEligibleQuotaProviders = await resolveRuntimeEligibleQuotaProviders(
    provider.id,
    ctx,
  );
  if (runtimeEligibleQuotaProviders === null) return undefined;
  const scope = await resolveProviderCacheScope(provider, ctx, { runtimeEligibleQuotaProviders });
  if (!scope) return undefined;
  return getQuotaProviderStateCacheLocator(
    buildQuotaProviderStateCacheKey(provider.id, ctx, {
      runtimeEligibleQuotaProviders,
      resolvedAuthIdentity: scope.resolvedAuthIdentity,
    }),
  );
}

async function isProviderCacheScopeCurrent(
  provider: QuotaProvider,
  ctx: QuotaProviderContext,
  scope: Exclude<ProviderCacheScope, null>,
): Promise<boolean> {
  if (provider.cachePolicy?.kind === "account-neutral") return true;
  if (provider.cachePolicy?.kind !== "resolved-auth") return false;
  try {
    const runtimeEligibleQuotaProviders = await resolveRuntimeEligibleQuotaProviders(
      provider.id,
      ctx,
    );
    if (runtimeEligibleQuotaProviders === null) return false;
    return (
      (await provider.cachePolicy.resolveIdentity(
        provider.cachePolicy.revalidateWithCycleCache ? ctx : { ...ctx, operationCache: undefined },
        { runtimeEligibleQuotaProviders },
      )) === scope.resolvedAuthIdentity
    );
  } catch {
    return false;
  }
}

function getProcessLocalRuntimeOwner(ctx: QuotaProviderContext): object | null {
  const owner = ctx.client;
  return owner && (typeof owner === "object" || typeof owner === "function") ? owner : null;
}

function buildProcessLocalRouteKey(params: {
  provider: QuotaProvider;
  ctx: QuotaProviderContext;
  runtimeEligibleQuotaProviders?: readonly QuotaProviderDefinition[];
}): string {
  return buildQuotaProviderStateCacheKey(params.provider.id, params.ctx, {
    runtimeEligibleQuotaProviders: params.runtimeEligibleQuotaProviders,
  });
}

function rememberProcessLocalLatest(params: {
  provider: QuotaProvider;
  ctx: QuotaProviderContext;
  result: QuotaProviderResult;
  runtimeEligibleQuotaProviders?: readonly QuotaProviderDefinition[];
}): void {
  const owner = getProcessLocalRuntimeOwner(params.ctx);
  if (!owner) return;
  let runtime = processLocalLatestByRuntime.get(owner);
  if (!runtime) {
    runtime = new WeakMap();
    processLocalLatestByRuntime.set(owner, runtime);
  }
  let routes = runtime.get(params.provider);
  if (!routes) {
    routes = new Map();
    runtime.set(params.provider, routes);
  }
  routes.set(buildProcessLocalRouteKey(params), {
    result: cloneQuotaProviderResult(params.result),
    timestamp: Date.now(),
  });
}

function readProcessLocalLatest(params: {
  provider: QuotaProvider;
  ctx: QuotaProviderContext;
  runtimeEligibleQuotaProviders?: readonly QuotaProviderDefinition[];
}): CachedProviderRead {
  const owner = getProcessLocalRuntimeOwner(params.ctx);
  if (!owner) return { hit: false };
  const entry = processLocalLatestByRuntime
    .get(owner)
    ?.get(params.provider)
    ?.get(buildProcessLocalRouteKey(params));
  return entry
    ? { hit: true, result: cloneQuotaProviderResult(entry.result), timestamp: entry.timestamp }
    : { hit: false };
}

function publishQuotaTelemetry(params: {
  ctx: QuotaProviderContext;
  providerId: string;
  uncached?: boolean;
  result: QuotaProviderResult;
  cacheTimestamp?: number;
}): void {
  if (!params.ctx.config.telemetryToken) return;
  const isUncached = params.uncached === true;
  const uncachedSnapshotId = `uncached:${params.providerId}`;
  const cachedSnapshotId = `cached:${params.providerId}`;
  // Telemetry never receives the cache key: it may carry a resolved auth identity.
  updateQuotaTelemetrySnapshot({
    token: params.ctx.config.telemetryToken,
    snapshotId: isUncached ? uncachedSnapshotId : cachedSnapshotId,
    supersededSnapshotIds: [isUncached ? cachedSnapshotId : uncachedSnapshotId],
    providerId: params.providerId,
    result: params.result,
    ...(params.cacheTimestamp !== undefined ? { cacheTimestamp: params.cacheTimestamp } : {}),
  });
}

export async function fetchQuotaProviderResult(params: {
  provider: QuotaProvider;
  ctx: QuotaProviderContext;
  ttlMs: number;
  bypassCache?: boolean;
  forceRefresh?: boolean;
}): Promise<QuotaProviderResult> {
  const { provider, ttlMs, bypassCache = false } = params;
  const ctx = params.forceRefresh
    ? { ...params.ctx, operationCache: new Map(params.ctx.operationCache) }
    : params.ctx;
  if (params.forceRefresh) ctx.operationCache!.set(QUOTA_FORCE_REFRESH, true);

  const fetchUncached = async (
    cacheContext: QuotaProviderCacheContext = {},
  ): Promise<QuotaProviderResult> => {
    const snapshot = await fetchValidatedProviderResult(provider, ctx, cacheContext);
    const measuredAtMs = Date.now();
    rememberProcessLocalLatest({
      provider,
      ctx,
      result: snapshot,
      runtimeEligibleQuotaProviders: cacheContext.runtimeEligibleQuotaProviders,
    });
    publishQuotaTelemetry({
      ctx,
      providerId: provider.id,
      uncached: true,
      result: snapshot,
    });
    return markQuotaResultMeasuredAt(snapshot, measuredAtMs);
  };

  if (bypassCache && !isLiveLocalUsageProviderId(provider.id)) return fetchUncached();

  const runtimeEligibleQuotaProviders = await resolveRuntimeEligibleQuotaProviders(
    provider.id,
    ctx,
  );
  if (runtimeEligibleQuotaProviders === null) return fetchUncached();

  const cacheContext: QuotaProviderCacheContext = { runtimeEligibleQuotaProviders };
  const scope = await resolveProviderCacheScope(provider, ctx, cacheContext);
  if (!scope) return fetchUncached(cacheContext);

  const key = buildQuotaProviderStateCacheKey(provider.id, ctx, {
    runtimeEligibleQuotaProviders,
    resolvedAuthIdentity: scope.resolvedAuthIdentity,
  });
  // A clone of an already-measured result keeps that measurement's time; the
  // cache entry is the fallback when the result came from another writer. A
  // result with no evidence stays unmarked so the usage recorder rejects it
  // instead of inventing a `Date.now()` observation.
  const measuredReplay = (result: QuotaProviderResult): QuotaProviderResult => {
    const measuredAt = quotaResultMeasuredAtMs(result) ?? inMemoryCache.get(key)?.timestamp;
    return measuredAt === undefined
      ? cloneQuotaProviderResult(result)
      : measuredClone(result, measuredAt);
  };
  // A process-local identity (Windows) may key only the in-memory tier: the value is not stable
  // across restarts, so it must never name a persisted file.
  const memoryOnly = scope.memoryOnly === true;
  const removePersistedCacheFile = async (): Promise<void> => {
    if (!memoryOnly) await safeRm(getQuotaProviderStateCacheFilePath(provider.id, key));
  };

  if (params.forceRefresh && !isLiveLocalUsageProviderId(provider.id)) {
    const existing = refreshByKey.get(key);
    if (existing) {
      return measuredReplay(await existing);
    }
    const refresh = (async () => {
      // An earlier ordinary request is not a refresh; wait for it to settle
      // before retrying so its result cannot overwrite the newer measurement.
      await inFlightByKey.get(key)?.catch(() => undefined);
      return fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    })();
    refreshByKey.set(key, refresh);
    try {
      return measuredReplay(await refresh);
    } finally {
      if (refreshByKey.get(key) === refresh) refreshByKey.delete(key);
    }
  }

  if (isLiveLocalUsageProviderId(provider.id)) {
    const snapshot = await fetchValidatedProviderResult(provider, ctx, cacheContext);
    if (!(await isProviderCacheScopeCurrent(provider, ctx, scope))) {
      return markQuotaResultMeasuredAt(snapshot, Date.now());
    }
    const entry = encodePersistedQuotaProviderCacheEntry({
      packageVersion: await getQuotaProviderCachePackageVersion(),
      key: getQuotaProviderStateCacheLocator(key),
      providerId: provider.id,
      timestamp: Date.now(),
      result: snapshot,
    });
    inMemoryCache.set(key, {
      ...entry,
      result: cloneQuotaProviderResult(entry.result),
    });
    publishQuotaTelemetry({
      ctx,
      providerId: provider.id,
      result: snapshot,
      cacheTimestamp: entry.timestamp,
    });
    return markQuotaResultMeasuredAt(snapshot, entry.timestamp);
  }

  const forceAggregateRefresh =
    provider.id === QUOTA_PROVIDERS_AGGREGATE_ID &&
    runtimeEligibleQuotaProviders?.some((definition) => definition.mode === "local-estimate") ===
      true;
  const now = Date.now();
  const packageVersion = await getQuotaProviderCachePackageVersion();
  await maybePrunePersistedQuotaProviderCache(now);

  const inMemory = forceAggregateRefresh ? undefined : inMemoryCache.get(key);
  if (
    inMemory &&
    !inMemory.stale &&
    inMemory.packageVersion === packageVersion &&
    ttlMs > 0 &&
    now - inMemory.timestamp < ttlMs
  ) {
    publishQuotaTelemetry({
      ctx,
      providerId: provider.id,
      result: inMemory.result,
      cacheTimestamp: inMemory.timestamp,
    });
    return markQuotaResultMeasuredAt(
      withoutExpiredClaudeResets(cloneQuotaProviderResult(inMemory.result)),
      inMemory.timestamp,
    );
  }

  const inFlight = inFlightByKey.get(key);
  if (inFlight) {
    if (ctx.operationCache?.get(QUOTA_FORCE_REFRESH) === true) {
      await inFlight.catch(() => undefined);
      return fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    }
    const snapshot = await inFlight;
    publishQuotaTelemetry({
      ctx,
      providerId: provider.id,
      result: snapshot,
      cacheTimestamp: inMemoryCache.get(key)?.timestamp,
    });
    return measuredReplay(snapshot);
  }

  const persisted =
    forceAggregateRefresh || memoryOnly
      ? null
      : await readPersistedQuotaProviderCacheEntry({
          key,
          providerId: provider.id,
          packageVersion,
          ttlMs,
          now,
        });
  if (persisted && !inMemoryCache.has(key)) {
    inMemoryCache.set(key, {
      ...persisted,
      result: cloneQuotaProviderResult(persisted.result),
    });
    publishQuotaTelemetry({
      ctx,
      providerId: provider.id,
      result: persisted.result,
      cacheTimestamp: persisted.timestamp,
    });
    return markQuotaResultMeasuredAt(
      withoutExpiredClaudeResets(cloneQuotaProviderResult(persisted.result)),
      persisted.timestamp,
    );
  }

  const inFlightAfterDiskRead = inFlightByKey.get(key);
  if (inFlightAfterDiskRead) {
    if (ctx.operationCache?.get(QUOTA_FORCE_REFRESH) === true) {
      await inFlightAfterDiskRead.catch(() => undefined);
      return fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    }
    const snapshot = await inFlightAfterDiskRead;
    publishQuotaTelemetry({
      ctx,
      providerId: provider.id,
      result: snapshot,
      cacheTimestamp: inMemoryCache.get(key)?.timestamp,
    });
    return measuredReplay(snapshot);
  }

  const fetchPromise = (async () => {
    let snapshot: QuotaProviderResult;
    try {
      snapshot = await fetchValidatedProviderResult(provider, ctx, cacheContext);
    } catch (error) {
      if (ctx.operationCache?.get(QUOTA_FORCE_REFRESH) === true) {
        const previous =
          inMemoryCache.get(key) ??
          (memoryOnly
            ? null
            : await readPersistedQuotaProviderCacheEntry({
                key,
                providerId: provider.id,
                packageVersion,
                ttlMs,
                now: Date.now(),
                ignoreExpiry: true,
              }));
        if (previous && (await isProviderCacheScopeCurrent(provider, ctx, scope))) {
          inMemoryCache.set(key, {
            ...previous,
            stale: true,
            result: previous.result,
          });
          // The persisted measurement is kept for the same reason as in the retention
          // branch below: another restart during this failure still has it. It stays
          // expired for ordinary reads, and a rejected scope still removes it.
        } else {
          inMemoryCache.delete(key);
          await removePersistedCacheFile();
        }
      }
      throw error;
    }

    const completedAtMs = Date.now();
    const failures = snapshot.errors.filter((error) => error.kind !== "intentional-filter");
    // Credential rejections are never retained, and nothing measured for an account they reject
    // may ride along beside them: the account itself may have changed.
    const credentialFailures = failures.filter(isCredentialRejection);
    const credentialFailedAccounts = new Set(
      credentialFailures
        .map((error) => error.sourceId)
        .filter((sourceId): sourceId is string => sourceId !== undefined),
    );
    const providerWideCredentialFailure = credentialFailures.some(
      (error) => error.sourceId === undefined,
    );
    const allFailuresTransient =
      failures.length > 0 &&
      failures.every((error) => isTransientProviderFailureCategory(error.failureCategory));
    // A rate-limited account and a transient provider failure both prove nothing about that
    // account's quota, so its last measurement stays. A credentials failure (or a mixed result
    // that includes one) still drops it, even when the same account also reported a retryable
    // error: no retention failure may belong to a credential-rejected account.
    const retentionFailures = providerWideCredentialFailure
      ? []
      : allFailuresTransient
        ? failures.filter(
            (error) =>
              !isCredentialRejection(error) &&
              !(error.sourceId !== undefined && credentialFailedAccounts.has(error.sourceId)),
          )
        : snapshot.errors.filter(
            (error) =>
              error.retryAtMs !== undefined &&
              !isCredentialRejection(error) &&
              !(error.sourceId !== undefined && credentialFailedAccounts.has(error.sourceId)),
          );
    const previousInMemory = inMemoryCache.get(key);
    // A cooldown or an outage outlives the process that measured the account, and the
    // cooldown itself is cross-process. The persisted cache holds that measurement, so it
    // is read here past its TTL: otherwise a still-running cooldown starts this process with
    // no last-good rows and the card has nothing to keep. The scope check below still
    // refuses another login's rows, and a credentials rejection never reaches here.
    const previous =
      previousInMemory ??
      (retentionFailures.length === 0 || memoryOnly
        ? undefined
        : ((await readPersistedQuotaProviderCacheEntry({
            key,
            providerId: provider.id,
            packageVersion,
            ttlMs,
            now,
            ignoreExpiry: true,
          })) ?? undefined));
    if (
      retentionFailures.length > 0 &&
      previous !== undefined &&
      (await isProviderCacheScopeCurrent(provider, ctx, scope))
    ) {
      const failedAccounts = new Set(
        retentionFailures.map((error) => error.sourceId).filter((id) => id !== undefined),
      );
      const unscopedFailure = retentionFailures.some((error) => error.sourceId === undefined);
      // A failed refresh proves neither eligibility nor remaining expiry: the account's last
      // measurement stays, saved resets included, until the next successful poll. Expiry still
      // applies to the carried result, and an account a credential failure rejected is never
      // carried.
      const previousEntries = previous.result.entries.filter(
        (entry) =>
          entry.accounting.sourceId === undefined ||
          !credentialFailedAccounts.has(entry.accounting.sourceId),
      );
      const fallback =
        snapshot.entries.length > 0
          ? missingRetainedEntries(
              snapshot.entries,
              previousEntries.filter((entry) =>
                entry.accounting.sourceId === undefined
                  ? unscopedFailure
                  : failedAccounts.has(entry.accounting.sourceId),
              ),
            )
          : unscopedFailure
            ? provider.id === "openrouter"
              ? previousEntries.filter((entry) => entry.accounting.sourceId === undefined)
              : previousEntries
            : previousEntries.filter(
                (entry) =>
                  entry.accounting.sourceId !== undefined &&
                  failedAccounts.has(entry.accounting.sourceId),
              );
      if (fallback.length > 0) {
        const stale = retainedSnapshot(previous.result, snapshot, [
          ...snapshot.entries,
          ...fallback,
        ]);
        inMemoryCache.set(key, {
          ...previous,
          stale: true,
          result: cloneQuotaProviderResult(stale),
        });
        // The persisted entry is the only copy that outlives this process, and the
        // failure that made it the answer is cross-process. Keeping it - rather than
        // deleting it after restoring it into memory - is what lets a second restart
        // during the same cooldown still show the last measurement. It stays expired
        // for every ordinary read; only this retention branch reads it past its TTL.
        // A credential-rejected account in the same result must not survive on disk.
        if (credentialFailures.length > 0) await removePersistedCacheFile();
        return markQuotaResultMeasuredAt(stale, previous.timestamp);
      }
    }

    if (
      !snapshot.attempted ||
      snapshot.entries.length === 0 ||
      !(await isProviderCacheScopeCurrent(provider, ctx, scope))
    ) {
      inMemoryCache.delete(key);
      await removePersistedCacheFile();
      return markQuotaResultMeasuredAt(snapshot, completedAtMs);
    }

    const snapshotFailed = snapshot.errors.some((error) => error.kind !== "intentional-filter");
    // The optional saved-resets read can skip its request, and a fresh error-less result that
    // skipped it says nothing about this account's inventory. The row measured earlier under
    // this same key stays true while its credits are unexpired, so it is carried into the write
    // below instead of being dropped - otherwise the first cycle after a restart replaces the
    // last copy that had it. The provider's own read outcome is what distinguishes that skip or
    // failure from a measurement that found nothing: a row is only ever carried for a cycle that
    // made no successful measurement, and an expired-inventory row is dropped by the carry itself.
    // The key carries the resolved auth identity, so another login's row is never reachable, and a
    // credentials rejection deleted both copies already. Memory is asked first: a retained failure
    // copy is this process's newest knowledge.
    let storedResult = snapshot;
    if (!snapshotFailed && !snapshot.entries.some(isClaudeResetsEntry)) {
      const carrySource =
        previousInMemory ??
        (memoryOnly
          ? undefined
          : ((await readPersistedQuotaProviderCacheEntry({
              key,
              providerId: provider.id,
              packageVersion,
              ttlMs,
              now,
              ignoreExpiry: true,
            })) ?? undefined));
      storedResult = withCarriedClaudeResets(
        snapshot,
        carrySource?.result,
        claudeAgentSavedResetsReadState(snapshot),
      );
    }

    const entry = encodePersistedQuotaProviderCacheEntry({
      packageVersion,
      key: getQuotaProviderStateCacheLocator(key),
      providerId: provider.id,
      timestamp: Date.now(),
      result: storedResult,
    });

    if (snapshotFailed) {
      // The error-bearing snapshot is never written to disk, but the previous persisted
      // measurement is kept so a restart during a transient failure can still retain it. A
      // credential rejection proves the account may have changed, so it removes that copy.
      // Any other failure still keeps the account's non-entry metadata (accounts, plan label,
      // presentation, raw details) when this snapshot omitted it.
      let failedResult = snapshot;
      if (credentialFailures.length === 0) {
        const metadataSource =
          previous ??
          (memoryOnly
            ? undefined
            : ((await readPersistedQuotaProviderCacheEntry({
                key,
                providerId: provider.id,
                packageVersion,
                ttlMs,
                now,
                ignoreExpiry: true,
              })) ?? undefined));
        if (metadataSource !== undefined) {
          failedResult = retainedSnapshot(metadataSource.result, snapshot, snapshot.entries);
        }
      }
      inMemoryCache.set(key, {
        ...entry,
        stale: true,
        result: cloneQuotaProviderResult(failedResult),
      });
      if (credentialFailures.length > 0) await removePersistedCacheFile();
      return markQuotaResultMeasuredAt(failedResult, entry.timestamp);
    }

    inMemoryCache.set(key, {
      ...entry,
      result: cloneQuotaProviderResult(entry.result),
    });
    if (!memoryOnly) await writePersistedQuotaProviderCacheEntry(entry, key);
    return markQuotaResultMeasuredAt(storedResult, entry.timestamp);
  })().finally(() => {
    inFlightByKey.delete(key);
  });

  inFlightByKey.set(key, fetchPromise);
  const snapshot = await fetchPromise;
  publishQuotaTelemetry({
    ctx,
    providerId: provider.id,
    result: snapshot,
    cacheTimestamp: inMemoryCache.get(key)?.timestamp,
  });
  return measuredReplay(snapshot);
}

export type CachedProviderRead =
  | { hit: true; result: QuotaProviderResult; timestamp: number }
  | { hit: false };

export async function readCachedProviderResult(params: {
  provider: QuotaProvider;
  ctx: QuotaProviderContext;
  ttlMs: number;
}): Promise<CachedProviderRead> {
  const runtimeEligibleQuotaProviders = await resolveRuntimeEligibleQuotaProviders(
    params.provider.id,
    params.ctx,
  );
  if (runtimeEligibleQuotaProviders === null) return { hit: false };
  if (runtimeEligibleQuotaProviders?.length === 0) return { hit: false };

  const cacheContext: QuotaProviderCacheContext = { runtimeEligibleQuotaProviders };
  const scope = await resolveProviderCacheScope(params.provider, params.ctx, cacheContext);
  if (!scope) {
    if (params.provider.cachePolicy?.kind === "resolved-auth") return { hit: false };
    return readProcessLocalLatest({
      provider: params.provider,
      ctx: params.ctx,
      runtimeEligibleQuotaProviders,
    });
  }

  const key = buildQuotaProviderStateCacheKey(params.provider.id, params.ctx, {
    runtimeEligibleQuotaProviders,
    resolvedAuthIdentity: scope.resolvedAuthIdentity,
  });
  const now = Date.now();
  const memoryOnly = scope.memoryOnly === true;
  pruneExpiredInMemoryQuotaProviderCache(now);

  const inMemory = inMemoryCache.get(key);
  if (inMemory) {
    publishQuotaTelemetry({
      ctx: params.ctx,
      providerId: params.provider.id,
      result: inMemory.result,
      cacheTimestamp: inMemory.timestamp,
    });
    return {
      hit: true,
      result: withoutExpiredClaudeResets(cloneQuotaProviderResult(inMemory.result)),
      timestamp: inMemory.timestamp,
    };
  }

  const packageVersion = await getQuotaProviderCachePackageVersion();
  const persisted = memoryOnly
    ? null
    : await readPersistedQuotaProviderCacheEntry({
        key,
        providerId: params.provider.id,
        packageVersion,
        ttlMs: params.ttlMs,
        now,
        ignoreExpiry: true,
      });

  if (persisted) {
    if (!(await isProviderCacheScopeCurrent(params.provider, params.ctx, scope))) {
      return { hit: false };
    }
    const current = inMemoryCache.get(key);
    const selected = current ?? persisted;
    if (!current) {
      inMemoryCache.set(key, {
        ...persisted,
        result: cloneQuotaProviderResult(persisted.result),
      });
    }
    publishQuotaTelemetry({
      ctx: params.ctx,
      providerId: params.provider.id,
      result: selected.result,
      cacheTimestamp: selected.timestamp,
    });
    return {
      hit: true,
      result: withoutExpiredClaudeResets(cloneQuotaProviderResult(selected.result)),
      timestamp: selected.timestamp,
    };
  }

  return { hit: false };
}

export function __resetQuotaStateForTests(): void {
  inMemoryCache.clear();
  inFlightByKey.clear();
  refreshByKey.clear();
  processLocalLatestByRuntime = new WeakMap();
  lastPruneAtMs = 0;
}
