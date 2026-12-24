/**
 * Production dashboard lifecycle (design spec §4.3, R8, R34).
 *
 * `startDashboard` is the single entry point the server plugin calls after RPC,
 * commands, and the credential binding are in place. Repeated setup in one
 * process is a lease/refcount over one host per port. Every lease registers its
 * own source factory/client/workspace; requests are served through the active
 * owner's source, and when that owner disposes while other leases remain the
 * host switches to a live owner's source — created lazily on the next request —
 * without dropping the socket. The settings store is host-scoped file access.
 * One runtime — the stable delegating source and one `SnapshotService` — is
 * shared by every transport attached to that host. The host closes with the
 * last lease, releasing the snapshot service and every source it created. The
 * web transport is optional and follows the host version when `dashboard.enabled`
 * is absent (on below OpenCode 2.2.1, off from 2.2.1): when it is off, or when
 * its fixed port cannot bind, the shared runtime stays available for the
 * remaining leases and no HTTP/SSE/static surface is started.
 *
 * The registry lives on `globalThis` under a versioned `Symbol.for` key (the
 * quota-telemetry precedent), so two separately loaded copies of this module in
 * one process share the same host and refcount instead of racing for the port.
 * Failures are classified by their controlled `code`, never by class identity:
 * an error thrown by another module graph is structurally identical.
 *
 * Nothing here throws into the plugin: every failure becomes one controlled log
 * line and a lease in state `unavailable`. A failed bind is terminal for the web
 * transport (spec §4.3) — no alternate port is ever tried, and the plugin's
 * other surfaces are untouched.
 */

import { existsSync, readFileSync } from "node:fs";

import type {
  AnalyticsWorkerState,
  DashboardDataSource,
  GuiSettingsStore,
  QuotaSnapshot,
} from "../contracts/dashboard.js";
import type { RangeKey } from "../contracts/ranges.js";
import type { UsageActivitySnapshot, UsageQuery, UsageSnapshot } from "../contracts/usage.js";
import type { UsageActivityQuery, UsageActivityResult } from "../contracts/usage-activity.js";
import { createLoadConfigMeta, getGuiConfigPath, loadConfig } from "../lib/config.js";
import {
  getDashboardEnabledSetting,
  hasInvalidDashboardWebConfig,
  resolveDashboardWebEnabled,
} from "../lib/dashboard-web-policy.js";
import type { QuotaProviderContext } from "../lib/entries.js";
import { parseConfigDocument } from "../lib/opencode-config-editor.js";
import { getOpencodeRuntimeDirs } from "../lib/opencode-runtime-paths.js";
import { detectOpenCodeVersion } from "../lib/opencode-version.js";
import { type OpenCodeVersion, parseOpenCodeVersion } from "../lib/opencode-version-core.js";
import {
  createGuiSettingsStore,
  type GuiSettingsStoreOptions,
  getGuiDashboardPort,
} from "./config.js";
import { createGuiLogger, type GuiLogger } from "./log.js";
import {
  createQuotaNotificationObserver,
  type QuotaNotificationObserver,
  quotaNotificationSettingsFromSnapshot,
} from "./quota-notification-observer.js";
import {
  createDashboardServer,
  type DashboardServerHandle,
  type DashboardServerOptions,
} from "./server.js";
import {
  createSnapshotService,
  DEFAULT_POLL_INTERVAL_MS,
  type SnapshotService,
  type SnapshotServiceOptions,
} from "./snapshot-service.js";
import { createDashboardReadSource } from "./sources.js";
import type { UsageActivityRetention } from "./usage-activity-retention.js";
import { emptyImportedActivity } from "./usage-import-service.js";
import { createUsageRecorder, type UsageRecorder } from "./usage-recorder.js";

/**
 * The V1-shaped client the quota read path already receives (plugin `client`):
 * config reads plus the provider id list. The P3 read source accepts this shape.
 */
export type DashboardClient = QuotaProviderContext["client"];

/** The read side of the dashboard source this lifecycle needs (P3 producer). */
export type DashboardReadSource = Pick<
  DashboardDataSource,
  "home" | "project" | "session" | "groups"
> & {
  quota?(input?: { refresh?: boolean }): Promise<QuotaSnapshot>;
  activity(query: UsageActivityQuery): Promise<UsageActivityResult>;
  usage?(input: UsageQuery): Promise<UsageSnapshot>;
  /** Analytics-fed recorded activity for Usage; may be slow on a cold worker. */
  usageActivity?(input: UsageQuery): Promise<UsageActivitySnapshot>;
  /**
   * The last known recorded-activity snapshot per range this source produced.
   * The snapshot service serves it before a cold open's own read can answer.
   */
  retainedActivity?: Pick<UsageActivityRetention, "read">;
  /** One shared analytics refresh per transport tick, when the owner loaded analytics. */
  refreshAnalytics?(range?: RangeKey): Promise<void>;
  /** Closed analytics worker state for diagnostics; never starts the worker. */
  analyticsState?(): AnalyticsWorkerState;
  /** Owner dispose / host close: releases lazily created analytics resources. */
  close?(): Promise<void>;
};

export interface DashboardSourceOptions {
  client: DashboardClient;
  workspaceRoot: string;
  configDir: string;
  /** Same plugin-owned usage-history path the host recorder writes. */
  usageStorePath?: string;
  /** Recorder import status/activity seams for the Usage snapshot (D2). */
  usageImportStatus?: UsageRecorder["importStatus"];
  usageImportedActivity?: UsageRecorder["queryImportedActivity"];
}

export type DashboardSourceFactory = (
  options: DashboardSourceOptions,
) => DashboardReadSource | Promise<DashboardReadSource>;

export type DashboardUnavailableReason =
  | "port-unavailable"
  | "source-unavailable"
  | "settings-unavailable"
  | "server-unavailable";

/**
 * The host-owned dependencies every transport attaches to. Both objects are
 * created once per shared host; transports never construct or close them.
 */
export interface DashboardTransportRuntime {
  readonly snapshots: SnapshotService;
  readonly settings: GuiSettingsStore;
  /** OpenCode host version this host already resolved; absent when unknown. */
  readonly hostVersion?: string;
  /** Closed analytics worker state; never starts the worker. */
  readonly analyticsState?: () => AnalyticsWorkerState;
  /** One host-owned observer; its safe events use the quota notification channel. */
  readonly quotaNotifications?: QuotaNotificationObserver;
  /** One host-owned usage recorder; also the import exclusion sink. */
  readonly usage?: UsageRecorder;
}

/**
 * One setup's claim on the dashboard host. `running` leases share the host
 * runtime; `url` is present only when the web transport is enabled and bound.
 * `unavailable` leases report a controlled `reason`; a web-only failure keeps
 * the shared runtime alive until the last lease disposes. `runtime` is present
 * whenever the shared source/settings/snapshot service started, including when
 * web is disabled or its bind failed. Disposing is idempotent and never rejects.
 */
export interface DashboardLease {
  readonly port: number;
  readonly state: "running" | "unavailable";
  readonly url?: string;
  readonly reason?: DashboardUnavailableReason;
  readonly runtime?: DashboardTransportRuntime;
  dispose(): Promise<void>;
}

export interface StartDashboardOptions {
  client: DashboardClient;
  /** The first owner's workspace: supplies the project config import root. */
  workspaceRoot: string;
  /** Global OpenCode config dir; defaults to the runtime dirs. */
  configDir?: string;
  /**
   * Running OpenCode host version (`ctx.app?.version`). When absent, a bounded
   * `opencode --version` probe supplies it; if that also fails, the
   * version-dependent web default stays off.
   */
  hostVersion?: string;
  /** Test/embedding seam: replaces the bounded host-version probe. */
  detectHostVersion?: () => Promise<OpenCodeVersion | undefined>;
  /** Test/P7 seam: replaces the P3 read-source factory. */
  createSource?: DashboardSourceFactory;
  /** Test seam: replaces the P2 settings store factory. */
  createSettingsStore?: (options: GuiSettingsStoreOptions) => GuiSettingsStore;
  /** Test seam: replaces the per-host snapshot service factory. */
  createSnapshots?: (options: SnapshotServiceOptions) => SnapshotService;
  /** Test/embedding seam: private quota notification cooldown state path. */
  quotaNotificationStatePath?: string;
  /** Test/embedding seam: plugin-owned usage history database path. */
  usageStorePath?: string;
  /** Test seam: replaces the transport factory. */
  createServer?: (options: DashboardServerOptions) => Promise<DashboardServerHandle>;
  logger?: GuiLogger;
}

/**
 * One live setup's source registration. The first owner's source is created
 * eagerly so a broken factory still fails setup; every other owner's source is
 * created lazily on the first request after that owner becomes active. Dispose
 * clears the factory/client/workspace references, so a disposed owner retains
 * nothing that belongs to an ended plugin setup.
 */
interface DashboardOwner {
  factory: DashboardSourceFactory | undefined;
  sourceOptions: DashboardSourceOptions | undefined;
  source?: DashboardReadSource;
  creating?: Promise<DashboardReadSource>;
  disposed: boolean;
}

/** Which owner's source serves the host right now; switched on active dispose. */
interface OwnerDelegation {
  readonly owners: DashboardOwner[];
  activeOwner?: DashboardOwner;
}

/**
 * Host-scoped shared runtime: the stable delegating source plus the single
 * `SnapshotService` every transport for this host shares. It is created when
 * the host starts and released once, when the last lease disposes. A failed web
 * bind detaches only that transport; it never releases this runtime. A surviving
 * lease keeps the cache and poll registrations across owner handoff.
 */
interface DashboardRuntime {
  readonly source: DashboardReadSource;
  /** Host version resolved at startup, or `undefined` when it could not be. */
  hostVersion: string | undefined;
  snapshots: SnapshotService | undefined;
  /** One host-lifetime quota interest, independent of any transport viewer. */
  quotaMonitor: ReturnType<SnapshotService["addScopedViewer"]> | undefined;
  quotaNotifications: QuotaNotificationObserver | undefined;
  usage: UsageRecorder | undefined;
  settings: GuiSettingsStore | undefined;
  close(): Promise<void>;
}

interface DashboardHost {
  readonly port: number;
  readonly logger: GuiLogger;
  readonly delegation: OwnerDelegation;
  readonly runtime: DashboardRuntime;
  refs: number;
  /**
   * Resolves with the web handle, or `undefined` when the effective web policy
   * keeps the transport off. Rejects only when the shared runtime or the enabled
   * transport could not start.
   */
  readonly start: Promise<DashboardServerHandle | undefined>;
  failure?: DashboardUnavailableReason;
}

interface HostContext {
  configDir: string;
  port: number;
  /** Effective web transport switch; false means no HTTP/SSE/static transport. */
  webEnabled: boolean;
  /** Resolved host version for the version-gated settings snapshot default. */
  hostVersion: string | OpenCodeVersion | undefined;
  minIntervalMs: number | undefined;
  logger: GuiLogger;
}

/**
 * Versioned process-wide host registry. `Symbol.for` is realm-global, so every
 * separately loaded copy of this module in the same process resolves the same
 * map and shares the refcount and socket. The version is bumped when the host
 * record or start semantics change (`v2` added owner delegation, `v3` added the
 * shared snapshot/source runtime, `v4` made the web transport optional while
 * keeping the runtime, `v5` publishes the shared settings/snapshot runtime for
 * RPC): an older copy then fails the fixed port terminally instead of mutating
 * a host it does not understand.
 */
const HOST_REGISTRY_KEY = Symbol.for("opencode-quota-gui/dashboard-lifecycle/v5");

interface DashboardHostRegistry {
  readonly hosts: Map<number, DashboardHost>;
}

function hostRegistry(): DashboardHostRegistry {
  const globalState = globalThis as unknown as Record<PropertyKey, unknown>;
  const existing = globalState[HOST_REGISTRY_KEY] as DashboardHostRegistry | undefined;
  if (existing) return existing;

  const registry: DashboardHostRegistry = { hosts: new Map() };
  globalState[HOST_REGISTRY_KEY] = registry;
  return registry;
}

function createOwner(
  options: StartDashboardOptions,
  configDir: string,
  usageRuntime?: () => UsageRecorder | undefined,
): DashboardOwner {
  return {
    factory: options.createSource ?? createProductionSource,
    sourceOptions: {
      client: options.client,
      workspaceRoot: options.workspaceRoot,
      configDir,
      ...(options.usageStorePath !== undefined ? { usageStorePath: options.usageStorePath } : {}),
      ...(usageRuntime !== undefined
        ? {
            usageImportStatus: () => usageRuntime()?.importStatus() ?? Promise.resolve([]),
            usageImportedActivity: (query) => {
              const usage = usageRuntime();
              if (usage !== undefined) return usage.queryImportedActivity(query);
              return Promise.resolve(emptyImportedActivity(query));
            },
          }
        : {}),
    },
    disposed: false,
  };
}

/**
 * One host's shared runtime. `close` is idempotent and is called by the final
 * lease disposal; only the first call releases the snapshot service and every
 * owner source still registered at that moment.
 */
function createRuntime(
  source: DashboardReadSource,
  logger: GuiLogger,
  hostVersion?: string,
): DashboardRuntime {
  let closing: Promise<void> | undefined;
  const runtime: DashboardRuntime = {
    source,
    hostVersion,
    snapshots: undefined,
    quotaMonitor: undefined,
    quotaNotifications: undefined,
    usage: undefined,
    settings: undefined,
    close() {
      if (closing) return closing;
      closing = (async () => {
        try {
          await runtime.quotaNotifications?.close();
        } catch (error) {
          logger.warn("quota notification observer close failed", failureLabel(error));
        }
        runtime.quotaNotifications = undefined;
        try {
          await runtime.usage?.close();
        } catch (error) {
          logger.warn("usage recorder close failed", failureLabel(error));
        }
        runtime.usage = undefined;
        try {
          runtime.quotaMonitor?.release();
        } catch (error) {
          logger.warn("dashboard quota monitor close failed", failureLabel(error));
        }
        runtime.quotaMonitor = undefined;
        try {
          runtime.snapshots?.close();
        } catch (error) {
          logger.warn("dashboard runtime close failed", failureLabel(error));
        }
        runtime.snapshots = undefined;
        runtime.settings = undefined;
        await closeSource(source, logger);
      })();
      return closing;
    },
  };
  return runtime;
}

/** The owner's source, created at most once and shared by concurrent callers. */
function ownerSource(owner: DashboardOwner, logger: GuiLogger): Promise<DashboardReadSource> {
  if (owner.source) return Promise.resolve(owner.source);
  if (owner.creating) return owner.creating;

  const { factory, sourceOptions } = owner;
  if (!factory || !sourceOptions) {
    return Promise.reject(new DashboardLifecycleError("source-unavailable"));
  }

  let created: Promise<DashboardReadSource>;
  try {
    created = Promise.resolve(factory(sourceOptions));
  } catch (error) {
    return Promise.reject(error);
  }

  const attempt = created.then(async (source) => {
    if (owner.disposed) {
      // The lease ended while the source was being built: release it here so a
      // late resolution never becomes a leak.
      await closeSource(source, logger);
      throw new DashboardLifecycleError("source-unavailable");
    }
    owner.source = source;
    return source;
  });
  owner.creating = attempt;
  const clear = () => {
    if (owner.creating === attempt) owner.creating = undefined;
  };
  // Clears the shared attempt on both settlement paths without a floating
  // rejection of its own.
  void attempt.then(clear, clear);
  return attempt;
}

/** Closes one optional source; a close failure is contained and logged once. */
async function closeSource(source: DashboardReadSource, logger: GuiLogger): Promise<void> {
  try {
    await source.close?.();
  } catch (error) {
    logger.warn("dashboard source close failed", failureLabel(error));
  }
}

/** Releases the owner's source now, or when an in-flight creation settles. */
function releaseOwnerSource(owner: DashboardOwner, logger: GuiLogger): Promise<void> {
  const source = owner.source;
  const creating = owner.creating;
  owner.source = undefined;
  owner.creating = undefined;
  if (source) return closeSource(source, logger);
  if (creating) {
    return creating.then(
      (created) => closeSource(created, logger),
      () => undefined,
    );
  }
  return Promise.resolve();
}

/** Ends one owner: drop its client/workspace refs, then release its source. */
function disposeOwner(owner: DashboardOwner, logger: GuiLogger): Promise<void> {
  owner.disposed = true;
  owner.factory = undefined;
  owner.sourceOptions = undefined;
  return releaseOwnerSource(owner, logger);
}

/**
 * Removes a disposed owner and hands the host to the most recent live owner.
 * Returns true when the active serving identity changed.
 */
function dropOwner(host: DashboardHost, owner: DashboardOwner): boolean {
  const { owners } = host.delegation;
  const index = owners.indexOf(owner);
  if (index !== -1) owners.splice(index, 1);
  if (host.delegation.activeOwner !== owner) return false;
  host.delegation.activeOwner = owners[owners.length - 1];
  return true;
}

/** Late-bound pointers to the host recorder created after the source. */
interface QuotaObservationTarget {
  observer?: QuotaNotificationObserver;
  usage?: UsageRecorder;
}

/**
 * The stable source the transport keeps for the host's lifetime. Every read
 * resolves the active owner's source; a delegate's source is not created until
 * a request needs it, so a handoff starts no analytics work by itself.
 */
function createDelegatingSource(
  delegation: OwnerDelegation,
  logger: GuiLogger,
  observation: QuotaObservationTarget,
): DashboardReadSource {
  const requireSource = (): Promise<DashboardReadSource> => {
    const owner = delegation.activeOwner;
    if (!owner) return Promise.reject(new DashboardLifecycleError("source-unavailable"));
    return ownerSource(owner, logger);
  };

  return {
    home: async (input) => (await requireSource()).home(input),
    project: async (input) => (await requireSource()).project(input),
    session: async (input) => (await requireSource()).session(input),
    groups: async (query) => (await requireSource()).groups(query),
    activity: async (query) => (await requireSource()).activity(query),
    usage: async (input) => {
      const source = await requireSource();
      if (!source.usage) throw new Error("Usage source unavailable");
      return source.usage(input);
    },
    usageActivity: async (input) => {
      const source = await requireSource();
      if (!source.usageActivity) throw new Error("Usage activity source unavailable");
      return source.usageActivity(input);
    },
    // Host-global and file-backed, so it follows the active owner instead of
    // being copied: the snapshot service seeds a cold open from whatever the
    // source serving now last recorded.
    retainedActivity: {
      read: (range) => delegation.activeOwner?.source?.retainedActivity?.read(range),
    },
    quota: async (input) => {
      // Capture the source generation before resolving the owner and before the
      // asynchronous provider read. A handoff during either step changes the
      // token, and the observer drops the old source's snapshot instead of
      // classifying it against the replacement source's baseline.
      const observer = observation.observer;
      const epoch = observer?.epoch();
      const usage = observation.usage;
      const usageEpoch = usage?.epoch();
      const owner = delegation.activeOwner;
      const source = await requireSource();
      // Mirrors `SnapshotService`: a source without quota answers as unavailable.
      if (!source.quota) throw new Error("Quota source unavailable");
      const snapshot = await source.quota(input);
      if (observer !== undefined && delegation.activeOwner === owner) {
        observer.observe(snapshot, epoch);
      }
      if (usage !== undefined && delegation.activeOwner === owner) {
        usage.observe(snapshot, usageEpoch);
      }
      return snapshot;
    },
    refreshAnalytics: async (range) => {
      // Only refresh an already-created active source; never build one here.
      await delegation.activeOwner?.source?.refreshAnalytics?.(range);
    },
    analyticsState: () =>
      // Diagnostics only: an owner that never loaded analytics answers
      // `disabled` from its own source; an absent one is unknown.
      delegation.activeOwner?.source?.analyticsState?.() ?? "unknown",
    close: async () => {
      // Final host close lands here: release every source this host created,
      // without ending the leases themselves.
      await Promise.all(delegation.owners.map((owner) => releaseOwnerSource(owner, logger)));
    },
  };
}

/** A controlled failure; the code is the only thing ever logged. */
class DashboardLifecycleError extends Error {
  readonly code: DashboardUnavailableReason;

  constructor(code: DashboardUnavailableReason) {
    super(code);
    this.name = "DashboardLifecycleError";
    this.code = code;
  }
}

function positiveNumber(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  return value;
}

/** Strict finite-number check: `Number.isFinite` coerces nothing, so it implies a number primitive. */
function isFiniteNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

/** A safe log label: an error code shape, never a raw message. */
function failureLabel(error: unknown): string {
  const code = controlledCode(error);
  if (typeof code === "string" && /^[a-z][a-z0-9-]{0,40}$/.test(code)) return code;
  return "failed";
}

/** The stable `code` field of a controlled failure, across module graphs. */
function controlledCode(error: unknown): unknown {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  return error.code;
}

/**
 * Maps a thrown failure to the lease reason by its controlled code shape.
 * Class identity is graph-local: the transport bind error carries
 * `code: "unavailable"` (and already logged its one line), lifecycle errors
 * carry their reason directly. Anything else is an unexpected server failure.
 */
function unavailableReason(error: unknown): DashboardUnavailableReason {
  const code = controlledCode(error);
  switch (code) {
    case "port-unavailable":
    case "source-unavailable":
    case "settings-unavailable":
    case "server-unavailable":
      return code;
    case "unavailable":
      return "port-unavailable";
    default:
      return "server-unavailable";
  }
}

/**
 * The effective poll interval. `minIntervalMs` is effective without restart
 * (R16): the P2 store emits no events, so the getter re-reads the canonical file
 * on each call (a successful settings save or import lands there before the
 * transport restarts the poller) and falls back to the value loaded at startup
 * when the key is cleared, malformed or unreadable, then to the transport
 * default. Reading through also follows a foreign edit of the file.
 */
function minIntervalGetter(context: HostContext): () => number {
  const startup = positiveNumber(context.minIntervalMs);
  return () => canonicalMinIntervalMs(context.configDir) ?? startup ?? DEFAULT_POLL_INTERVAL_MS;
}

function canonicalMinIntervalMs(configDir: string): number | undefined {
  try {
    const path = getGuiConfigPath(configDir);
    if (!existsSync(path)) return undefined;
    const parsed = parseConfigDocument(readFileSync(path, "utf8"), "jsonc", path);
    // The parsed file is an I/O boundary: narrow once, then use the typed helper.
    const raw: unknown = parsed.minIntervalMs;
    if (!isFiniteNumber(raw)) return undefined;
    return positiveNumber(raw);
  } catch {
    return undefined;
  }
}

/**
 * Port, effective web switch and interval from the loaded config and host
 * version; a read failure keeps safe defaults. The version probe runs only when
 * the key is absent, so explicit configuration never spawns a CLI process.
 */
async function readDashboardConfig(
  workspaceRoot: string,
  configDir: string,
  logger: GuiLogger,
  hostVersion: string | undefined,
  detectHostVersion: () => Promise<OpenCodeVersion | undefined>,
): Promise<{
  port: number;
  webEnabled: boolean;
  hostVersion: string | OpenCodeVersion | undefined;
  minIntervalMs: number | undefined;
}> {
  try {
    const meta = createLoadConfigMeta();
    const config = await loadConfig(undefined, meta, {
      configRootDir: workspaceRoot,
      globalConfigDir: configDir,
    });
    const explicitEnabled = getDashboardEnabledSetting(config, meta);
    const invalidConfig = hasInvalidDashboardWebConfig(meta);
    let resolvedHostVersion: string | OpenCodeVersion | undefined =
      typeof hostVersion === "string" && hostVersion.trim().length > 0 ? hostVersion : undefined;
    if (explicitEnabled === undefined && !invalidConfig && resolvedHostVersion === undefined) {
      resolvedHostVersion = await detectHostVersion();
    }
    return {
      port: getGuiDashboardPort(config),
      webEnabled: resolveDashboardWebEnabled({
        ...(explicitEnabled !== undefined ? { explicitEnabled } : {}),
        ...(resolvedHostVersion !== undefined ? { hostVersion: resolvedHostVersion } : {}),
        invalidConfig,
      }),
      hostVersion: resolvedHostVersion,
      minIntervalMs: positiveNumber(config.minIntervalMs),
    };
  } catch {
    logger.warn("dashboard config unavailable; using safe defaults", "config-unavailable");
    return {
      port: getGuiDashboardPort(undefined),
      webEnabled: false,
      hostVersion: undefined,
      minIntervalMs: undefined,
    };
  }
}

async function createProductionSource(
  options: DashboardSourceOptions,
): Promise<DashboardReadSource> {
  return createDashboardReadSource(options);
}

/**
 * Settings store, first owner's eager source, one host snapshot service and the
 * optional web transport, in that order; each failure is contained. The
 * transport receives that snapshot service, whose stable delegating source
 * keeps the same cache and pollers across later owner handoffs. A disabled or
 * unavailable web transport never tears down that shared runtime.
 */
async function startHost(
  options: StartDashboardOptions,
  context: HostContext,
  delegation: OwnerDelegation,
  runtime: DashboardRuntime,
  observation: QuotaObservationTarget,
): Promise<DashboardServerHandle | undefined> {
  const createSettingsStore = options.createSettingsStore ?? createGuiSettingsStore;
  let settings: GuiSettingsStore;
  try {
    settings = createSettingsStore({
      configDir: context.configDir,
      workspaceRoot: options.workspaceRoot,
      ...(context.hostVersion !== undefined ? { hostVersion: context.hostVersion } : {}),
    });
  } catch {
    throw new DashboardLifecycleError("settings-unavailable");
  }
  // Publish the same store to every transport. It stays host-owned until the
  // last lease disposes, regardless of whether the web transport starts.
  runtime.settings = settings;

  // One observer for this shared host. It is fed by the stable delegating
  // source's quota cycle, so it adds no poller and works with every transport
  // combination, including a closed panel. Settings are read per cycle so a
  // saved threshold or visibility change applies without a restart.
  try {
    const quotaNotifications = createQuotaNotificationObserver({
      loadSettings: async () => quotaNotificationSettingsFromSnapshot(await settings.settings()),
      ...(options.quotaNotificationStatePath !== undefined
        ? { statePath: options.quotaNotificationStatePath }
        : {}),
      logger: context.logger,
    });
    runtime.quotaNotifications = quotaNotifications;
    observation.observer = quotaNotifications;
  } catch (error) {
    context.logger.warn("quota notifications unavailable", failureLabel(error));
  }

  // Local usage history shares the same completed cycle and epoch discipline.
  // Construction opens nothing: the SQLite store is created on the first live
  // observation, so a missing dashboard viewer or a broken state dir never
  // touches the quota read path.
  try {
    const usage = createUsageRecorder({
      ...(options.usageStorePath !== undefined ? { path: options.usageStorePath } : {}),
      logger: context.logger,
      loadImportSettings: async () => {
        const snapshot = await settings.settings();
        return {
          claudeCode: snapshot.values["usageImport.claudeCode"] === true,
          codex: snapshot.values["usageImport.codex"] === true,
        };
      },
      // Late-bound: the snapshot service is created after the recorder.
      onActivityImported: () => runtime.snapshots?.notifyUsageChanged(),
    });
    runtime.usage = usage;
    observation.usage = usage;
  } catch (error) {
    context.logger.warn("usage history unavailable", failureLabel(error));
  }

  const firstOwner = delegation.activeOwner;
  if (!firstOwner) throw new DashboardLifecycleError("source-unavailable");
  try {
    // Eager for the first owner only: a broken factory still fails setup with
    // `source-unavailable` and binding is never attempted.
    await ownerSource(firstOwner, context.logger);
  } catch {
    throw new DashboardLifecycleError("source-unavailable");
  }

  // The host owns exactly one snapshot service. HTTP and the typed RPC
  // transport receive it; they never construct or close it themselves.
  const createSnapshots = options.createSnapshots ?? createSnapshotService;
  let snapshots: SnapshotService;
  try {
    snapshots = createSnapshots({
      source: runtime.source,
      minIntervalMs: minIntervalGetter(context),
      // A cold open paints the last known recorded activity while the worker
      // revalidates it, instead of waiting for the enrichment read.
      retainedActivity: runtime.source.retainedActivity,
      logger: context.logger,
    });
  } catch {
    await runtime.close();
    throw new DashboardLifecycleError("server-unavailable");
  }
  runtime.snapshots = snapshots;
  // One host-lifetime quota viewer keeps `viewers >= 1` across ordinary window
  // watch aborts and silent renewals, so the original `viewers === 0` teardown
  // (stopPollers, compute clearing, cache dirtying) never runs on a timeout.
  // Global bounded analytics pages therefore stay warm until normal eviction.
  runtime.quotaMonitor = snapshots.addScopedViewer("quota");
  // A scoped viewer starts the shared pollers, but quota polling has no
  // registered interest until an actual quota read installs its compute key.
  // Prime it once so the single host poller remains useful between windows.
  void snapshots.quota().catch(() => undefined);

  // Web is a secondary transport; the version-gated policy decides whether it
  // starts. The shared quota monitor is already live; returning no handle starts
  // no HTTP listener, SSE hub, or static serving, and does not activate analytics.
  if (!context.webEnabled) return undefined;

  const createServer = options.createServer ?? createDashboardServer;
  try {
    return await createServer({
      port: context.port,
      snapshots,
      settings,
      ...(runtime.usage !== undefined ? { usage: runtime.usage } : {}),
      logger: context.logger,
    });
  } catch (error) {
    // A bind failure already logged its one controlled line inside the transport
    // and keeps its `port-unavailable` reason; every other server failure is
    // reported as `server-unavailable`. The shared runtime deliberately stays
    // alive for its leases (the RPC transport can still use it); only the
    // failed web transport is detached by the transport itself.
    throw new DashboardLifecycleError(unavailableReason(error));
  }
}

/**
 * The plain `x.y.z` host version this host resolved, whichever shape it arrived
 * in. Diagnostics print the numeric core only: it is the value the dashboard-web
 * policy already keys on, and it carries no host-specific suffix.
 */
function hostVersionLabel(version: string | OpenCodeVersion | undefined): string | undefined {
  if (version === undefined) return undefined;
  const parsed = typeof version === "string" ? parseOpenCodeVersion(version) : version;
  return parsed === undefined ? undefined : `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

/**
 * The transport-neutral host dependencies for a lease. A missing snapshot
 * service or settings store means the shared runtime never completed, so there
 * is nothing safe to attach a second transport to.
 */
function transportRuntime(runtime: DashboardRuntime): DashboardTransportRuntime | undefined {
  if (!runtime.snapshots || !runtime.settings) return undefined;
  return {
    snapshots: runtime.snapshots,
    settings: runtime.settings,
    ...(runtime.hostVersion !== undefined ? { hostVersion: runtime.hostVersion } : {}),
    ...(runtime.source.analyticsState !== undefined
      ? { analyticsState: () => runtime.source.analyticsState?.() ?? "unknown" }
      : {}),
    ...(runtime.quotaNotifications ? { quotaNotifications: runtime.quotaNotifications } : {}),
    ...(runtime.usage ? { usage: runtime.usage } : {}),
  };
}

/**
 * Owner handoff: cached pages, notification baselines and queued usage captures
 * all belong to the old source identity and must not cross to the new owner.
 */
export function notifyRuntimeSourceChanged(runtime: {
  snapshots?: { sourceChanged(): void };
  quotaNotifications?: { sourceChanged(): void };
  usage?: { sourceChanged(): void };
}): void {
  runtime.snapshots?.sourceChanged();
  runtime.quotaNotifications?.sourceChanged();
  runtime.usage?.sourceChanged();
}

function makeDispose(
  host: DashboardHost,
  owner: DashboardOwner,
  handle: DashboardServerHandle | undefined,
): () => Promise<void> {
  let disposed = false;
  return async () => {
    if (disposed) return;
    disposed = true;
    host.refs = Math.max(0, host.refs - 1);
    const activeChanged = dropOwner(host, owner);
    const closing = disposeOwner(owner, host.logger);
    if (host.refs > 0) {
      // A live lease keeps the socket and the shared runtime. The surviving
      // owner serves the next request, so cached pages from the disposed owner
      // are invalidated before any client can see them as fresh.
      if (activeChanged) notifyRuntimeSourceChanged(host.runtime);
      await closing;
      return;
    }
    const hosts = hostRegistry().hosts;
    if (hosts.get(host.port) === host) hosts.delete(host.port);
    if (handle) {
      try {
        await handle.close();
      } catch (error) {
        host.logger.warn("dashboard stop failed", failureLabel(error));
      }
    }
    await host.runtime.close();
    await closing;
  };
}

async function attachLease(host: DashboardHost, owner: DashboardOwner): Promise<DashboardLease> {
  let handle: DashboardServerHandle | undefined;
  try {
    handle = await host.start;
  } catch (error) {
    // One controlled line per failed host, however many leases attach to it.
    // Structural classification keeps this correct when the rejecting promise
    // was created by another module graph with its own error classes.
    if (host.failure === undefined) {
      host.failure = unavailableReason(error);
      // A bind failure already logged its one line inside the transport.
      if (host.failure !== "port-unavailable") {
        host.logger.error("dashboard unavailable", host.failure);
      }
    }
    const runtime = transportRuntime(host.runtime);
    return {
      port: host.port,
      state: "unavailable",
      reason: host.failure,
      ...(runtime ? { runtime } : {}),
      dispose: makeDispose(host, owner, undefined),
    };
  }
  const runtime = transportRuntime(host.runtime);
  return {
    port: host.port,
    state: "running",
    ...(handle ? { url: handle.url } : {}),
    ...(runtime ? { runtime } : {}),
    dispose: makeDispose(host, owner, handle),
  };
}

/**
 * Starts (or attaches to) the dashboard host for this setup. Always resolves: a
 * failed host yields an `unavailable` lease, never an exception.
 */
export async function startDashboard(options: StartDashboardOptions): Promise<DashboardLease> {
  const logger = options.logger ?? createGuiLogger();
  const configDir = options.configDir ?? getOpencodeRuntimeDirs().configDir;
  const detectHostVersion = options.detectHostVersion ?? detectOpenCodeVersion;
  const { port, webEnabled, hostVersion, minIntervalMs } = await readDashboardConfig(
    options.workspaceRoot,
    configDir,
    logger,
    options.hostVersion,
    detectHostVersion,
  );

  const hosts = hostRegistry().hosts;
  const existing = hosts.get(port);
  if (existing) {
    const owner = createOwner(options, configDir, () => existing.runtime.usage);
    existing.refs += 1;
    existing.delegation.owners.push(owner);
    return attachLease(existing, owner);
  }

  let runtime: DashboardRuntime | undefined;
  const owner = createOwner(options, configDir, () => runtime?.usage);
  const delegation: OwnerDelegation = { owners: [owner], activeOwner: owner };
  const observation: QuotaObservationTarget = {};
  runtime = createRuntime(
    createDelegatingSource(delegation, logger, observation),
    logger,
    hostVersionLabel(hostVersion),
  );
  const startedRuntime = runtime;
  const host: DashboardHost = {
    port,
    logger,
    delegation,
    runtime: startedRuntime,
    refs: 1,
    start: startHost(
      options,
      { configDir, port, webEnabled, hostVersion, minIntervalMs, logger },
      delegation,
      startedRuntime,
      observation,
    ),
  };
  hosts.set(port, host);
  return attachLease(host, owner);
}
