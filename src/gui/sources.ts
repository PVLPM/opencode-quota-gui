/**
 * Production dashboard read source (design spec §5.1/§6; plan P3 step 8 and
 * the unified analytics/quota split).
 *
 * Analytics and quota are independent:
 *
 * - `home`/`project`/`session` delegate to one lazy `AnalyticsReadService`
 *   (`createAnalyticsReadService` from `./analytics-service.js`). No worker,
 *   database read, config read, or provider probe happens until the first
 *   analytics request, and the transport never loads a lifetime dataset by
 *   default. A quota viewer therefore never starts the analytics worker.
 * - `quota` loads config, selects the configured enabled provider set, and runs
 *   one existing `collectQuotaDashboardProviderResults` cycle over it (existing
 *   quota-state cache/cooldowns). Visibility is presentation-only: every
 *   selected provider is polled and its cards remain in the snapshot; the
 *   browser filters hidden cards. Per-provider last-good results survive a
 *   slow/empty/error cycle.
 *
 * `loadDataset`/`createAnalytics`/`collectProviderResults` remain plain
 * callback seams for synthetic tests; production uses the analytics service
 * and the real provider collector.
 */
import type {
  AnalyticsGroupQuery,
  AnalyticsGroupSnapshot,
  AnalyticsWorkerState,
  DashboardDataSource,
  HomeSnapshot,
  ProjectSnapshot,
  ProviderCard,
  QuotaSnapshot,
  SessionSnapshot,
} from "../contracts/dashboard.js";
import { OPENAI_RESETS_ROW_KEY, OPENAI_RESETS_ROW_RESULT_TYPE } from "../contracts/openai-quota.js";
import {
  isCredentialRejection,
  isTransientProviderFailureCategory,
} from "../contracts/provider-failure.js";
import type { RangeKey } from "../contracts/ranges.js";
import type { UsageActivitySnapshot, UsageQuery, UsageSnapshot } from "../contracts/usage.js";
import type { UsageActivityQuery, UsageActivityResult } from "../contracts/usage-activity.js";
import { readBillingAccountLinks } from "../lib/billing-account-links.js";
import { createLoadConfigMeta, loadConfig } from "../lib/config.js";
import type { QuotaProvider, QuotaProviderContext, QuotaToastEntry } from "../lib/entries.js";
import { dropCredentialReadCaches } from "../lib/opencode-auth.js";
import { rawAssistantRowHasTokenUsage } from "../lib/opencode-storage.js";
import { PLAN_KEY_PREFIX } from "../lib/quota-identity.js";
import {
  collectQuotaDashboardProviderResults,
  type QuotaStatusLiveProbe,
} from "../lib/quota-render-data.js";
import {
  missingRetainedEntries,
  quotaResultMeasuredAtMs,
  withoutExpiredClaudeResetEntries,
} from "../lib/quota-state.js";
import type { QuotaToastConfig } from "../lib/types.js";
import { clearOpenCodeGoNotSubscribedCache } from "../providers/opencode-go.js";
import { getProviders } from "../providers/registry.js";
import {
  AnalyticsNotFoundError,
  createUsageAnalytics,
  messagePositionMs,
  type UsageAnalytics,
  type UsageAnalyticsDataset,
} from "./aggregation.js";
import { createAnalyticsModel } from "./analytics-model.js";
import { type AnalyticsReadService, createAnalyticsReadService } from "./analytics-service.js";
import {
  buildCardId,
  buildProviderScopeCardId,
  hashQuotaCardIdentity,
  rowIdForEntry,
} from "./identity.js";
import {
  buildProviderCards,
  cardSourceKey,
  type MergedProbe,
  optionalValueRowId,
  type ProviderCardPreferences,
  type SourceKey,
  UNSCOPED,
} from "./provider-cards.js";
import { markQuotaObservationCycle, markQuotaObservationLive } from "./quota-observation.js";
import { DEFAULT_POLL_INTERVAL_MS } from "./snapshot-service.js";
import { TEMPORAL_QUOTA_POLICIES } from "./temporal-quota-policy-data.js";
import {
  buildTemporalStatus,
  listTemporalProviderSources,
  readBundledTemporalCatalog,
} from "./temporal-status.js";
import { resolveHostTimeZone, utcOffsetTable } from "./time-zone.js";
import type { UsageActivityRetention } from "./usage-activity-retention.js";
import { createUsageActivityRetention } from "./usage-activity-retention.js";
import type { UsageImportStatus } from "./usage-import-service.js";
import { createUsageSnapshotBuilder } from "./usage-service.js";

/**
 * Controlled source error codes the HTTP layer maps to status codes
 * (spec §5.3): `project-not-found`/`session-not-found` → 404, `bad-request`
 * → 400. Messages are fixed generics; no path or provider body is carried.
 */
export type DashboardSourceErrorCode = "bad-request" | "project-not-found" | "session-not-found";

const SOURCE_ERROR_MESSAGES: Readonly<Record<DashboardSourceErrorCode, string>> = {
  "bad-request": "Bad request",
  "project-not-found": "Project not found",
  "session-not-found": "Session not found",
};

export class DashboardSourceError extends Error {
  readonly code: DashboardSourceErrorCode;

  constructor(code: DashboardSourceErrorCode) {
    super(SOURCE_ERROR_MESSAGES[code]);
    this.name = "DashboardSourceError";
    this.code = code;
  }
}

/**
 * The analytics read service contract, re-exported for the transport seams
 * (`./analytics-service.js`; see the analytics-api contract document).
 */
export type DashboardAnalyticsService = AnalyticsReadService;

export interface DashboardReadSourceOptions {
  /** Plugin client, exactly the core provider-context contract the collector takes. */
  client: QuotaProviderContext["client"];
  workspaceRoot: string;
  /** Explicit global config dir; defaults to the loader's OPENCODE_CONFIG_DIR/XDG resolution. */
  configDir?: string;
  /** Clock for one snapshot read; defaults to `Date.now`. */
  now?: () => number;
  /** Host calendar zone for DTO formatting; defaults to the machine zone. */
  timeZone?: string;
  loadConfig?: () => Promise<QuotaToastConfig>;
  /** Test seam: per-request in-memory dataset (never the production default). */
  loadDataset?: () => Promise<UsageAnalyticsDataset>;
  /** Test seam: analytics factory over `loadDataset`. */
  createAnalytics?: (dataset: UsageAnalyticsDataset) => UsageAnalytics;
  /** Test/embedding seam: a ready analytics service. */
  analyticsService?: DashboardAnalyticsService;
  /** Test/embedding seam: lazy analytics service factory. */
  createAnalyticsService?: () => DashboardAnalyticsService | Promise<DashboardAnalyticsService>;
  /** Test seam for provider collection; receives the filtered provider list. */
  collectProviderResults?: (input: {
    config: QuotaToastConfig;
    nowMs: number;
    providers: QuotaProvider[];
    openaiResetDetailsVisible: (sourceId?: string) => boolean;
  }) => Promise<QuotaStatusLiveProbe[]>;
  /** Test/embedding seam for the provider registry; defaults to `getProviders()`. */
  providers?: QuotaProvider[];
  providerLabel?: (providerId: string) => string;
  /** Test/embedding seam: the same usage-history path the recorder writes. */
  usageStorePath?: string;
  /** Recorder import seams; absent reports imports disabled. */
  usageImportStatus?: () => Promise<UsageImportStatus[]>;
  usageImportedActivity?: (query: UsageActivityQuery) => Promise<UsageActivityResult>;
  /**
   * Last known recorded-activity snapshot per range; defaults to this product's
   * private derived-state file. A test seam can point it at a temporary path.
   */
  retainedActivity?: UsageActivityRetention;
}

export type DashboardReadSource = Pick<
  DashboardDataSource,
  "home" | "quota" | "project" | "session" | "groups"
> & {
  /** Host-only usage-activity read; never added to the browser DashboardDataSource. */
  activity(query: UsageActivityQuery): Promise<UsageActivityResult>;
  /**
   * Optional local observation-history read. This workstream types only the
   * seam: the producing backend lands separately, so an absent implementation
   * answers exactly like an absent quota read (a controlled unavailable error).
   */
  usage?: DashboardDataSource["usage"];
  /**
   * Recorded-activity enrichment. It is the only Usage read allowed to start
   * the analytics worker; `usage` above never does (D7.2, D13).
   */
  usageActivity?: DashboardDataSource["usageActivity"];
  /**
   * The last known recorded-activity snapshot per range this source produced.
   * The snapshot service serves it before a cold open's own read can answer.
   */
  retainedActivity?: Pick<UsageActivityRetention, "read">;
  /**
   * One shared analytics refresh per transport tick, if the service loaded.
   * With a range (an analytics page asked) it loads the service when needed.
   */
  refreshAnalytics?(range?: RangeKey): Promise<void>;
  /**
   * Closed analytics worker state for diagnostics. Never starts the worker: a
   * service that was never loaded answers `disabled`.
   */
  analyticsState?(): AnalyticsWorkerState;
  /** Worker background-generation notifications (lazy; never starts analytics). */
  subscribeAnalytics?(listener: () => void): () => void;
  /** Final host-dispose cleanup; closes the analytics worker. */
  close?(): Promise<void>;
};

/** Maps the analytics not-found error; anything else propagates unchanged. */
function notFoundSourceError(error: AnalyticsNotFoundError): DashboardSourceError {
  return new DashboardSourceError(
    error.resource === "project" ? "project-not-found" : "session-not-found",
  );
}

function translateAnalyticsError(error: unknown): unknown {
  return error instanceof AnalyticsNotFoundError ? notFoundSourceError(error) : error;
}

/**
 * The production default. Creating the service starts no worker and performs
 * no read; the worker is built lazily by the service on the first analytics
 * request (analytics-api contract). The worker receives the owner's pricing
 * snapshot policy; a config read failure keeps safe defaults.
 */
async function createDefaultAnalyticsService(
  loadConfigForService: () => Promise<QuotaToastConfig>,
): Promise<DashboardAnalyticsService> {
  try {
    const config = await loadConfigForService();
    return createAnalyticsReadService({ pricingSnapshot: config.pricingSnapshot });
  } catch {
    return createAnalyticsReadService();
  }
}

/**
 * A readable Console login whose workspace has no Go entitlement is a valid
 * current result, not a transient failure. Keeping the previous measurement in
 * that case would leave a revoked subscription visible as a stale Go card.
 */
function hasRevokedOpenCodeGoEntitlement(probe: QuotaStatusLiveProbe): boolean {
  return (
    probe.providerId === "opencode-go" &&
    probe.result.errors.length === 0 &&
    (probe.result.statusDetails ?? []).some(
      (detail) => detail.key === "opencode_go_state" && detail.value === "not_subscribed",
    )
  );
}

/**
 * Host-side Resets visibility for one OpenAI account. It mirrors the same
 * hashed card id and stable row id the card projection emits, so a hidden
 * account/card/row suppresses the optional detail GET before it happens. The
 * callback never sees raw ids in the browser payload.
 *
 * This is a separate optional-metadata gate: quota polling and the collected
 * snapshot are unaffected by it.
 */
export function createOpenAiResetDetailsVisibility(
  config: Pick<QuotaToastConfig, "dashboard">,
): (sourceId?: string) => boolean {
  const hiddenCards = new Set(config.dashboard.hiddenCards);
  const hiddenRows = new Set(config.dashboard.hiddenRows);
  return (sourceId?: string): boolean => {
    if (!sourceId) return false;
    if (
      hiddenCards.has("openai") ||
      hiddenCards.has(sourceId) ||
      hiddenCards.has(hashQuotaCardIdentity("openai", sourceId))
    ) {
      return false;
    }
    const cardId = buildCardId("openai", sourceId);
    if (hiddenCards.has(cardId)) return false;
    const resetsRowId = optionalValueRowId(
      cardId,
      OPENAI_RESETS_ROW_KEY,
      OPENAI_RESETS_ROW_RESULT_TYPE,
    );
    return !hiddenRows.has(resetsRowId);
  };
}

/**
 * Configured enabled set, applied before any `isAvailable`/`isDiscovered`
 * probe. Hidden cards are presentation-only: no hidden-card id removes a
 * provider from polling or from the collected snapshot.
 */
export function selectQuotaProviders(
  config: Pick<QuotaToastConfig, "enabledProviders">,
  providers: readonly QuotaProvider[],
): QuotaProvider[] {
  const enabled = config.enabledProviders === "auto" ? undefined : new Set(config.enabledProviders);
  return providers.filter((provider) => enabled === undefined || enabled.has(provider.id));
}

/**
 * Every instant a quota answer dates: the poll time, each row's reset boundary,
 * each banked reset's expiry, and each retry it schedules.
 *
 * A provider may report a reset months out (an annual window) or a reset credit
 * that expires next quarter, so the table follows the payload's own instants
 * rather than a fixed horizon around "now".
 */
function quotaInstants(cards: QuotaSnapshot["providers"]["cards"], polledAtMs: number): number[] {
  const instants: number[] = [polledAtMs];
  function consider(iso: string | null | undefined): void {
    if (iso === undefined || iso === null) return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) instants.push(ms);
  }
  for (const card of cards) {
    for (const row of card.rows) {
      consider(row.resetAtIso);
      for (const credit of row.bankedResets?.credits ?? []) consider(credit.expiresAtIso);
    }
    for (const error of card.errors) {
      if (error.retryAtMs !== undefined) instants.push(error.retryAtMs);
    }
  }
  return instants;
}

/** Every instant the temporal half dates: the phase changes it names. */
function temporalInstants(temporal: QuotaSnapshot["temporal"]): number[] {
  const instants: number[] = [];
  if (temporal === undefined) return instants;
  for (const provider of temporal.providers) {
    for (const model of provider.models) {
      if (model.nextChangeAtMs !== undefined) instants.push(model.nextChangeAtMs);
    }
  }
  return instants;
}

/**
 * Live temporal status is additive: a missing or invalid snapshot must never
 * fail quota reads. All temporal-capable providers are projected, including
 * those without an account; discovery only sets the default visibility.
 */
function temporalStatusForCards(
  cards: QuotaSnapshot["providers"]["cards"],
  nowMs: number,
): QuotaSnapshot["temporal"] | undefined {
  try {
    const catalog = readBundledTemporalCatalog();
    const providers = listTemporalProviderSources(catalog, TEMPORAL_QUOTA_POLICIES, cards);
    if (providers.length === 0) return undefined;
    return buildTemporalStatus({
      providers,
      nowMs,
      routes: catalog.routes,
      holidays: catalog.holidays,
      quotaPolicies: TEMPORAL_QUOTA_POLICIES,
    });
  } catch {
    return undefined;
  }
}

function cardPreferences(config: QuotaToastConfig): ProviderCardPreferences {
  const preferences: ProviderCardPreferences = {
    accountingDetail: config.accountingDetail,
    providerOrder: config.dashboard.providerOrder,
    cardOrder: config.dashboard.cardOrder,
    rowOrder: config.dashboard.rowOrder,
  };
  if (config.resetTimeDecimals !== undefined) {
    preferences.resetTimeDecimals = config.resetTimeDecimals;
  }
  if (config.resetTimeSpaced !== undefined) preferences.resetTimeSpaced = config.resetTimeSpaced;
  return preferences;
}

/** Per-row evidence the card projection intentionally drops (never a DTO field). */
interface RowMeasurementEvidence {
  providerId: string;
  limitKey?: string;
  resetPrecision?: "exact" | "estimated";
}

/**
 * Recover reset precision and percent-row capacity from the provider entries
 * before `buildProviderCards` reduces them to display rows. The row id is the
 * same identity the card projection emits, so the recorder can attach the
 * evidence to the stored sample without provider-id string matching.
 */
function rowMeasurementEvidence(
  probes: readonly MergedProbe[],
  cards: readonly ProviderCard[],
): {
  resetPrecisionByRow?: Map<string, "exact" | "estimated">;
  capacityKeyByRow?: Map<string, string>;
} {
  const rows = new Map<string, RowMeasurementEvidence>();
  for (const probe of probes) {
    const accounts = probe.result.accounts ?? [];
    const accountIds = new Set(accounts.map((account) => account.sourceId));
    const cardIdBySource = new Map(
      accounts.map((account) => [
        account.sourceId,
        buildCardId(
          probe.providerId,
          account.identityKey?.trim() ? account.identityKey : account.sourceId,
        ),
      ]),
    );
    const providerScopeCardId = buildProviderScopeCardId(probe.providerId);
    for (const entry of probe.result.entries) {
      const sourceId = entry.accounting.sourceId;
      const cardId =
        sourceId !== undefined && accountIds.has(sourceId)
          ? (cardIdBySource.get(sourceId) ?? providerScopeCardId)
          : providerScopeCardId;
      const rowId = rowIdForEntry(cardId, entry);
      const limit = "basis" in entry ? entry.basis?.limit?.quantity : undefined;
      const limitKey =
        limit !== undefined ? `limit:${limit.decimal}:${JSON.stringify(limit.unit)}` : undefined;
      const resetPrecision =
        "resetPrecision" in entry && entry.resetPrecision !== undefined
          ? entry.resetPrecision
          : undefined;
      rows.set(rowId, {
        providerId: probe.providerId,
        ...(limitKey !== undefined ? { limitKey } : {}),
        ...(resetPrecision !== undefined ? { resetPrecision } : {}),
      });
    }
  }

  // A plan change is an identity change even when capacity is unchanged. The
  // hash is persisted; the display label itself is never stored.
  const planKeyByCard = new Map<string, string>();
  for (const card of cards) {
    if (card.planLabel === undefined) continue;
    planKeyByCard.set(
      card.cardId,
      `${PLAN_KEY_PREFIX}${hashQuotaCardIdentity(card.providerId, card.planLabel)}`,
    );
  }

  const resetPrecisionByRow = new Map<string, "exact" | "estimated">();
  const capacityKeyByRow = new Map<string, string>();
  for (const [rowId, evidence] of rows) {
    if (evidence.resetPrecision !== undefined) {
      resetPrecisionByRow.set(rowId, evidence.resetPrecision);
    }
    const cardId = rowId.slice(0, rowId.indexOf("#"));
    const parts = [
      ...(evidence.limitKey !== undefined ? [evidence.limitKey] : []),
      ...(planKeyByCard.get(cardId) !== undefined ? [planKeyByCard.get(cardId) as string] : []),
    ];
    if (parts.length > 0) capacityKeyByRow.set(rowId, parts.join("|"));
  }
  return {
    ...(resetPrecisionByRow.size > 0 ? { resetPrecisionByRow } : {}),
    ...(capacityKeyByRow.size > 0 ? { capacityKeyByRow } : {}),
  };
}

export function createDashboardReadSource(
  options: DashboardReadSourceOptions,
): DashboardReadSource {
  const now = options.now ?? Date.now;
  const timeZone = options.timeZone ?? resolveHostTimeZone();
  // Lazy: constructing this store touches no disk, so a host that never opens
  // Usage never reads or writes the derived file.
  const retainedActivity = options.retainedActivity ?? createUsageActivityRetention();

  // -------------------------------------------------------------------------
  // Lazy analytics service
  // -------------------------------------------------------------------------

  let analyticsPromise: Promise<DashboardAnalyticsService> | undefined;
  /** The resolved service, so a diagnostics read never waits on the worker. */
  let analyticsServiceReady: DashboardAnalyticsService | undefined;
  const analyticsEventListeners = new Set<() => void>();
  let analyticsUnsubscribe: (() => void) | undefined;

  function attachAnalyticsEvents(service: DashboardAnalyticsService): void {
    if (analyticsUnsubscribe || !service.subscribe) return;
    try {
      analyticsUnsubscribe = service.subscribe(() => {
        for (const listener of Array.from(analyticsEventListeners)) {
          try {
            listener();
          } catch {
            // A subscriber failure never breaks delivery.
          }
        }
      });
    } catch {
      analyticsUnsubscribe = undefined;
    }
  }

  function createLegacyAnalyticsService(): DashboardAnalyticsService {
    const createAnalytics =
      options.createAnalytics ??
      ((dataset: UsageAnalyticsDataset) => createUsageAnalytics(dataset, { timeZone }));
    const loadDataset = options.loadDataset;
    if (!loadDataset) throw new Error("Analytics dataset seam unavailable");

    /**
     * Parity with the worker model: zero-token rows are metadata/activity only
     * and stay out of usage rollups, steps, and pricing. Session/project
     * metadata is left intact so zero-token-only scopes remain visible.
     */
    const usageDataset = (dataset: UsageAnalyticsDataset): UsageAnalyticsDataset => ({
      ...dataset,
      messages: dataset.messages.filter(rawAssistantRowHasTokenUsage),
      excluded: dataset.messages
        .filter((row) => !rawAssistantRowHasTokenUsage(row))
        .map((row) => ({ sessionId: row.sessionID, atMs: messagePositionMs(row) })),
    });

    /** Fresh legacy model over the in-memory dataset; shared by groups/activity. */
    const loadLegacyModel = async () => {
      const dataset = await loadDataset();
      const model = createAnalyticsModel({ timeZone });
      model.setMetadata(dataset.sessions, dataset.projects);
      model.apply(dataset.messages, []);
      return model;
    };

    return {
      async home({ range }) {
        const analytics = createAnalytics(usageDataset(await loadDataset()));
        const nowMs = now();
        const { usage, projects } = analytics.home(range, nowMs);
        return {
          generatedAtMs: nowMs,
          range,
          stale: false,
          // Analytics never waits on providers; quota is a separate read.
          providers: { cards: [], enabledProviders: [], polledAtMs: nowMs },
          usage,
          projects,
        };
      },
      async project({ projectId, range }) {
        try {
          return createAnalytics(usageDataset(await loadDataset())).project(
            projectId,
            range,
            now(),
          );
        } catch (error) {
          throw translateAnalyticsError(error);
        }
      },
      async session({ sessionId }) {
        try {
          return createAnalytics(usageDataset(await loadDataset())).session(sessionId);
        } catch (error) {
          throw translateAnalyticsError(error);
        }
      },
      async groups(query) {
        return (await loadLegacyModel()).groups(query, now());
      },
      async activity(query) {
        // The legacy model is rebuilt from the whole in-memory dataset per
        // request, so it read every activity the source can offer: the queried
        // intervals are certified rather than merely unpruned.
        return {
          ...(await loadLegacyModel()).activity(query),
          coverage: { complete: true, stale: false },
        };
      },
      // The in-memory dataset is rebuilt per request; there is no worker.
      state() {
        return "disabled";
      },
      async refresh() {},
      subscribe() {
        return () => {};
      },
      async close() {},
    };
  }

  function getAnalyticsService(): Promise<DashboardAnalyticsService> {
    if (analyticsPromise) return analyticsPromise;
    let created: Promise<DashboardAnalyticsService>;
    try {
      if (options.analyticsService) {
        created = Promise.resolve(options.analyticsService);
      } else if (options.createAnalyticsService) {
        created = Promise.resolve(options.createAnalyticsService());
      } else if (options.loadDataset) {
        created = Promise.resolve(createLegacyAnalyticsService());
      } else {
        created = createDefaultAnalyticsService(loadDashboardConfig);
      }
    } catch (error) {
      return Promise.reject(error);
    }
    analyticsPromise = created.then((service) => {
      analyticsServiceReady = service;
      attachAnalyticsEvents(service);
      return service;
    });
    return analyticsPromise;
  }

  // -------------------------------------------------------------------------
  // Independent quota cycle
  // -------------------------------------------------------------------------

  let lastQuotaSnapshot: QuotaSnapshot | undefined;
  let quotaCycle: Promise<QuotaSnapshot> | undefined;
  const lastGoodProbes = new Map<
    string,
    { cacheScope: string; bySource: Map<SourceKey, QuotaToastEntry[]> }
  >();

  async function loadDashboardConfig(): Promise<QuotaToastConfig> {
    if (options.loadConfig) return options.loadConfig();
    return loadConfig(undefined, createLoadConfigMeta(), {
      configRootDir: options.workspaceRoot,
      globalConfigDir: options.configDir,
    });
  }

  async function collect(
    config: QuotaToastConfig,
    nowMs: number,
    providers: QuotaProvider[],
    refresh = false,
  ): Promise<QuotaStatusLiveProbe[]> {
    const openaiResetDetailsVisible = createOpenAiResetDetailsVisibility(config);
    if (options.collectProviderResults) {
      return options.collectProviderResults({
        config,
        nowMs,
        providers,
        openaiResetDetailsVisible,
      });
    }
    // Unprojected, all-windows, `onlyCurrentModel` off (P1b seam). The existing
    // quota-state cache/cooldowns are used unchanged (no bypass).
    return collectQuotaDashboardProviderResults({
      client: options.client,
      config,
      workspaceRoot: options.workspaceRoot,
      providers,
      forceProviderRefresh: refresh,
      openaiResetDetailsVisible,
    });
  }

  interface MergedCycle {
    probes: MergedProbe[];
    /** No fresh measurement was available and data failed or was retained. */
    substituted: boolean;
  }

  /** Keep last-good entries scoped to the current credential and card identity. */
  function mergeProviderResults(
    probes: readonly QuotaStatusLiveProbe[],
    selected: readonly QuotaProvider[],
  ): MergedCycle {
    const selectedIds = new Set(selected.map((provider) => provider.id));
    for (const providerId of lastGoodProbes.keys()) {
      if (!selectedIds.has(providerId)) lastGoodProbes.delete(providerId);
    }

    const expiryNowMs = now();
    const merged: MergedProbe[] = [];
    const seen = new Set<string>();
    let anyFresh = false;
    let anyError = false;
    let dropped = false;
    let anyRetained = false;
    for (const probe of probes) {
      seen.add(probe.providerId);
      if (hasRevokedOpenCodeGoEntitlement(probe)) {
        // A revoked entitlement replaces the measurement instead of falling
        // back to it; the current result (possibly descriptor-only) is fresh.
        lastGoodProbes.delete(probe.providerId);
        anyFresh = true;
        merged.push(probe);
        continue;
      }
      let store = lastGoodProbes.get(probe.providerId);
      if (!probe.cacheScope || store?.cacheScope !== probe.cacheScope) {
        lastGoodProbes.delete(probe.providerId);
        store = undefined;
      }
      const accountIds = new Set((probe.result.accounts ?? []).map((account) => account.sourceId));
      const entries = new Map<SourceKey, QuotaToastEntry[]>();
      for (const entry of probe.result.entries) {
        const key = cardSourceKey(entry.accounting.sourceId, accountIds);
        const group = entries.get(key) ?? [];
        group.push(entry);
        entries.set(key, group);
      }
      const errors = probe.result.errors.filter((error) => error.kind !== "intentional-filter");
      anyError ||= errors.length > 0;
      const keyForError = (error: (typeof errors)[number]) =>
        cardSourceKey(error.sourceId, accountIds);
      // A credential rejection wins over every retryable/transient/unclassified outcome on the
      // same key: the account may have changed, so its stored rows must be purged, never kept.
      const credentialKeys = new Set(errors.filter(isCredentialRejection).map(keyForError));
      const providerWideCredentialFailure = errors.some(
        (error) => isCredentialRejection(error) && error.sourceId === undefined,
      );
      const failed = new Set(errors.map(keyForError));
      const rateLimited = new Set(
        errors
          .filter(
            (error) => error.retryAtMs !== undefined && !credentialKeys.has(keyForError(error)),
          )
          .map(keyForError),
      );
      // A transient failure key that still carries entries is treated as a quota-state last-good
      // snapshot: those rows were measured before the failure, so they are retained and marked
      // stale, never fresh. Other errors can accompany genuinely fresh entries and do not imply
      // retention.
      const keyHasLastGood = (key: SourceKey) => (store?.bySource.get(key)?.length ?? 0) > 0;
      const explicitTransientKeys = new Set(
        errors
          .filter(
            (error) =>
              !credentialKeys.has(keyForError(error)) &&
              (isTransientProviderFailureCategory(error.failureCategory) ||
                error.attemptOutcome === "transient" ||
                error.attemptOutcome === "cooldown"),
          )
          .map(keyForError),
      );
      // A provider that previously produced rows for this key keeps them when a later attempt
      // fails in an unclassified way: an unknown category is treated as transient instead of
      // purging a valid measurement, and is normalized so the card mutes it. If this probe also
      // carries entries for the key, those are the measurement; the error stays visible. Credential
      // rejections still prove the account changed and never retain.
      const unknownRetainedKeys = new Set(
        errors
          .filter((error) => {
            const key = keyForError(error);
            if (credentialKeys.has(key)) return false;
            if (entries.has(key) || rateLimited.has(key) || explicitTransientKeys.has(key))
              return false;
            return keyHasLastGood(key);
          })
          .map(keyForError),
      );
      const transientKeys = new Set([...explicitTransientKeys, ...unknownRetainedKeys]);
      const retainedEntryKeys = [...entries.keys()].filter(
        (key) => transientKeys.has(key) && !rateLimited.has(key),
      );
      const freshKeys = [...entries.keys()].filter(
        (key) => !rateLimited.has(key) && !transientKeys.has(key),
      );
      anyFresh ||= freshKeys.length > 0;
      // A provider-wide credential failure invalidates every stored row for this probe, not only
      // the keys its errors name: scoped rows from before a sign-in change must not survive.
      if (providerWideCredentialFailure) store?.bySource.clear();
      const next = new Map<SourceKey, QuotaToastEntry[]>();
      const retained = new Set<SourceKey>();
      for (const key of freshKeys) next.set(key, entries.get(key)!);
      for (const key of retainedEntryKeys) {
        const current = entries.get(key)!;
        // A transient failure for a key that still carries rows may be a partial measurement: the
        // stored last-good rows it omitted are kept, while its own rows win for the same identity.
        // Credential rejections are excluded from transientKeys, so they never merge.
        const stored = store?.bySource
          .get(key)
          ?.filter((entry) => cardSourceKey(entry.accounting.sourceId, accountIds) === key);
        const merged = stored ? [...current, ...missingRetainedEntries(current, stored)] : current;
        const live = withoutExpiredClaudeResetEntries(merged, expiryNowMs);
        entries.set(key, live);
        if (live.length > 0) {
          next.set(key, live);
          retained.add(key);
        }
      }
      for (const key of rateLimited)
        if (entries.has(key)) {
          // A failed refresh proves neither eligibility nor expiry, so the probe's own rows are
          // this cycle's last-good measurement and are kept for the next cycle too instead of
          // only when an earlier cycle already stored some. Expired resets are dropped from both
          // the returned rows and the stored copy.
          const liveCurrent = withoutExpiredClaudeResetEntries(entries.get(key)!, expiryNowMs);
          entries.set(key, liveCurrent);
          const storedLive = withoutExpiredClaudeResetEntries(
            store?.bySource.get(key) ?? liveCurrent,
            expiryNowMs,
          );
          const old = storedLive.length > 0 ? storedLive : liveCurrent;
          if (liveCurrent.length > 0 || old.length > 0) retained.add(key);
          if (old.length > 0) next.set(key, old);
        }
      // A failure that is neither transient nor rate-limited (a credential rejection) proves the
      // account may have changed. It must not reattach the old measurement, and the stored copy is
      // purged so a later empty result cannot bring it back. Credential keys are purged even when
      // another error on the same key would otherwise have retained them.
      for (const key of failed) {
        if (credentialKeys.has(key) || (!transientKeys.has(key) && !rateLimited.has(key))) {
          store?.bySource.delete(key);
        }
      }
      for (const [key, old] of store?.bySource ?? []) {
        if (credentialKeys.has(key)) continue;
        if (entries.has(key) || (freshKeys.length > 0 && !failed.has(key))) continue;
        if (key !== UNSCOPED && !accountIds.has(key)) continue;
        const scoped = withoutExpiredClaudeResetEntries(
          old.filter((entry) => cardSourceKey(entry.accounting.sourceId, accountIds) === key),
          expiryNowMs,
        );
        if (scoped.length === 0) continue;
        entries.set(key, scoped);
        next.set(key, scoped);
        retained.add(key);
      }
      if (probe.cacheScope)
        lastGoodProbes.set(probe.providerId, { cacheScope: probe.cacheScope, bySource: next });
      anyRetained ||= retained.size > 0;
      const normalizedErrors = errors.map((error) => {
        const key = cardSourceKey(error.sourceId, accountIds);
        const normalized = unknownRetainedKeys.has(key)
          ? { ...error, failureCategory: "provider_api" as const }
          : error;
        // A retained non-credential failure is a last-good measurement with a
        // recoverable error. Mark an unspecified outcome so the card mutes it
        // instead of leaving a red provider error over valid retained rows.
        if (
          retained.has(key) &&
          normalized.failureCategory !== "credentials" &&
          normalized.attemptOutcome === undefined
        ) {
          return { ...normalized, attemptOutcome: "transient" as const };
        }
        return normalized;
      });
      merged.push({
        ...probe,
        result: {
          ...probe.result,
          errors: normalizedErrors,
          entries: [...entries.values()].flat(),
        },
        retainedSourceIds: new Set([...retained].filter((key): key is string => key !== UNSCOPED)),
        retainedUnscoped: retained.has(UNSCOPED),
      });
    }
    for (const provider of selected) {
      if (seen.has(provider.id)) continue;
      lastGoodProbes.delete(provider.id);
      dropped = true;
    }
    return { probes: merged, substituted: !anyFresh && (anyRetained || anyError || dropped) };
  }

  async function runQuotaCycle(refresh = false): Promise<QuotaSnapshot> {
    if (refresh) {
      // A user-forced refresh re-reads credentials and re-asks keys that were
      // remembered as not subscribed; ordinary polls and probes keep caches.
      dropCredentialReadCaches();
      clearOpenCodeGoNotSubscribedCache();
    }
    const nowMs = now();
    try {
      const config = await loadDashboardConfig();
      const allProviders = options.providers ?? getProviders();
      const selected = selectQuotaProviders(config, allProviders);
      const probes = await collect(config, nowMs, selected, refresh);
      const merged = mergeProviderResults(probes, selected);
      // OpenAI's observation timestamp is captured after its usage body is
      // consumed. Project and timestamp the completed collection together.
      const projectionNowMs = now();
      // No hidden-card id filters this list: hidden cards remain collected and
      // are hidden by the browser. Ordering is still applied to assembled cards.
      const cards = buildProviderCards({
        probes: merged.probes,
        preferences: cardPreferences(config),
        nowMs: projectionNowMs,
        providerLabel: options.providerLabel,
      });
      const temporal = temporalStatusForCards(cards, nowMs);
      const snapshot: QuotaSnapshot = {
        generatedAtMs: nowMs,
        stale: merged.substituted,
        timeZone,
        // The poll, every reset expiry, retry and phase change this answer dates.
        utcOffsets: utcOffsetTable(
          [...quotaInstants(cards, projectionNowMs), ...temporalInstants(temporal)],
          timeZone,
        ),
        providers: {
          cards,
          enabledProviders: config.enabledProviders,
          polledAtMs: projectionNowMs,
        },
      };
      if (temporal) snapshot.temporal = temporal;
      // Genuine measurement identity per card, never part of the DTO: the
      // provider's own accounting time when supplied, else the fetch/cache
      // timestamp propagated through `fetchQuotaProviderResult`.
      const measuredAtByProvider = new Map<string, number>();
      for (const probe of probes) {
        const measuredAt = quotaResultMeasuredAtMs(probe.result);
        if (measuredAt !== undefined) measuredAtByProvider.set(probe.providerId, measuredAt);
      }
      const measuredAtByCard = new Map<string, number>();
      for (const card of cards) {
        const observedAtMs =
          card.observedAtIso === undefined ? undefined : Date.parse(card.observedAtIso);
        const measuredAt =
          observedAtMs !== undefined && Number.isFinite(observedAtMs)
            ? observedAtMs
            : measuredAtByProvider.get(card.providerId);
        if (measuredAt !== undefined) measuredAtByCard.set(card.cardId, measuredAt);
      }
      const configuredInterval = config.minIntervalMs;
      const evidence = rowMeasurementEvidence(merged.probes, cards);
      markQuotaObservationCycle(snapshot, {
        measuredAtByCard,
        attemptedAtMs: nowMs,
        ...evidence,
        intervalMs:
          typeof configuredInterval === "number" &&
          Number.isFinite(configuredInterval) &&
          configuredInterval > 0
            ? configuredInterval
            : DEFAULT_POLL_INTERVAL_MS,
        providerIds: selected.map((provider) => provider.id),
      });
      lastQuotaSnapshot = snapshot;
      return markQuotaObservationLive(snapshot);
    } catch (error) {
      if (lastQuotaSnapshot) {
        return {
          ...lastQuotaSnapshot,
          generatedAtMs: nowMs,
          stale: true,
          temporal: undefined,
          providers: { ...lastQuotaSnapshot.providers, cards: [] },
        };
      }
      throw error;
    }
  }

  let quotaRefresh: Promise<QuotaSnapshot> | undefined;
  function quota(input?: { refresh?: boolean }): Promise<QuotaSnapshot> {
    if (input?.refresh) {
      if (quotaRefresh) return quotaRefresh;
      const refresh = (async () => {
        await quotaCycle?.catch(() => undefined);
        return runQuotaCycle(true);
      })();
      quotaRefresh = refresh;
      void refresh
        .finally(() => {
          if (quotaRefresh === refresh) quotaRefresh = undefined;
        })
        .catch(() => undefined);
      return refresh;
    }
    // Every selected provider starts in one cycle; concurrent readers share it.
    if (quotaRefresh) return quotaRefresh;
    if (quotaCycle) return quotaCycle;
    const cycle = runQuotaCycle().finally(() => {
      if (quotaCycle === cycle) quotaCycle = undefined;
    });
    quotaCycle = cycle;
    return cycle;
  }

  // -------------------------------------------------------------------------
  // Read surface
  // -------------------------------------------------------------------------

  async function home(input: {
    range: RangeKey;
    exact?: boolean;
    background?: boolean;
  }): Promise<HomeSnapshot> {
    return (await getAnalyticsService()).home(input);
  }

  async function project(input: { projectId: string; range: RangeKey }): Promise<ProjectSnapshot> {
    try {
      return await (await getAnalyticsService()).project(input);
    } catch (error) {
      throw translateAnalyticsError(error);
    }
  }

  async function session(input: { sessionId: string }): Promise<SessionSnapshot> {
    try {
      return await (await getAnalyticsService()).session(input);
    } catch (error) {
      throw translateAnalyticsError(error);
    }
  }

  async function groups(query: AnalyticsGroupQuery): Promise<AnalyticsGroupSnapshot> {
    return (await getAnalyticsService()).groups(query);
  }

  async function activity(query: UsageActivityQuery): Promise<UsageActivityResult> {
    return (await getAnalyticsService()).activity(query);
  }

  const usageSnapshots = createUsageSnapshotBuilder({
    ...(options.usageStorePath !== undefined ? { path: options.usageStorePath } : {}),
    // The worker activity read feeds `activity()` only. `usage()` keeps no
    // activity seam, so model attribution stays deferred (D7.2) and opening
    // Usage never starts or waits for the analytics worker.
    ...(options.usageImportStatus !== undefined ? { importStatus: options.usageImportStatus } : {}),
    ...(options.usageImportedActivity !== undefined
      ? { importedActivity: options.usageImportedActivity }
      : {}),
    // The analytics worker seam: reached only by `activity()`.
    activity,
    // The enrichment records what it derived and keeps a card's last known
    // numbers when this read cannot certify that card.
    retention: retainedActivity,
    now,
    timeZone,
    latestQuotaCards: () => lastQuotaSnapshot?.providers.cards,
    // A proven billing-account relation outlives a restart and a failed read,
    // so Usage names one account even before the first quota cycle.
    presentationLinks: async () => readBillingAccountLinks(),
  });

  async function usage(input: UsageQuery): Promise<UsageSnapshot> {
    return usageSnapshots.usage(input);
  }

  async function usageActivity(input: UsageQuery): Promise<UsageActivitySnapshot> {
    return usageSnapshots.activity(input);
  }

  async function refreshAnalytics(range?: RangeKey): Promise<void> {
    // A quota-only dashboard never loaded analytics, so never start the worker.
    // A range is an open analytics page, which needs it anyway.
    if (!analyticsPromise && range === undefined) return;
    const service = await getAnalyticsService();
    await service.refresh?.(range);
  }

  function analyticsState(): AnalyticsWorkerState {
    // A quota-only dashboard never loaded analytics; asking must not start it.
    if (!analyticsPromise) return "disabled";
    // Still starting, or a legacy in-memory service with no state seam.
    return analyticsServiceReady?.state?.() ?? "unknown";
  }

  function subscribeAnalytics(listener: () => void): () => void {
    analyticsEventListeners.add(listener);
    // If the service is already loaded, re-attach idempotently; subscribing
    // alone must never create the worker or start analytics work.
    if (analyticsPromise) {
      void analyticsPromise.then(attachAnalyticsEvents, () => undefined);
    }
    return () => {
      analyticsEventListeners.delete(listener);
      if (analyticsEventListeners.size === 0 && analyticsUnsubscribe) {
        analyticsUnsubscribe();
        analyticsUnsubscribe = undefined;
      }
    };
  }

  async function close(): Promise<void> {
    const pending = analyticsPromise;
    analyticsPromise = undefined;
    analyticsServiceReady = undefined;
    analyticsEventListeners.clear();
    if (analyticsUnsubscribe) {
      analyticsUnsubscribe();
      analyticsUnsubscribe = undefined;
    }
    if (!pending) return;
    const service = await pending.catch(() => undefined);
    await service?.close?.();
  }

  return {
    home,
    quota,
    project,
    session,
    groups,
    activity,
    usage,
    usageActivity,
    retainedActivity,
    refreshAnalytics,
    analyticsState,
    subscribeAnalytics,
    close,
  };
}
