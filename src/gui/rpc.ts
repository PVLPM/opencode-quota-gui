/**
 * Typed dashboard RPC transport (Stage 3).
 *
 * This adapter attaches to the host-owned `SnapshotService` and settings store
 * from `lifecycle.ts`. It never constructs a source, snapshot service, worker or
 * poller, so native-only, web-only, both and neither all share one runtime.
 * Inputs are validated by the RPC definition; failures are mapped to the fixed
 * transport error vocabulary without raw messages or private paths. No method
 * accepts a filesystem path, credential, or workspace override: reads execute
 * through the host's active owner and its configured workspace.
 *
 * Authorization is the host's: OpenCode applies its server-wide
 * `Authorization` middleware to the RPC route (the normal CLI defaults to
 * loopback plus a generated password; embedded/passwordless hosts rely on their
 * embedder). No caller identity or per-method permission is exposed to a
 * handler (2.0.16 `RpcCallContext` has only `signal` and `error`), so this
 * transport does not invent a second permission model. Settings writes keep
 * their optimistic `expectedRevision` guard but rely on the host's server-level
 * access control.
 */

import { gzip } from "node:zlib";
import type {
  RpcCallContext,
  RpcDomain,
  RpcHandlers,
  RpcRegistration,
} from "@opencode/plugin/promise/rpc";
import type { Rpc } from "@opencode/plugin/rpc";

import { BUILD_IDENTITY } from "../contracts/build-identity.js";
import type {
  AnalyticsWorkerState,
  DashboardEvent,
  DashboardHealth,
  DashboardServerFacts,
  GuiSettingsStore,
  ImportedHistoryDeleter,
} from "../contracts/dashboard.js";
import {
  type EmbedReadMethod,
  type EmbedReadPackedOutput,
  isEmbedReadMethod,
} from "../contracts/embed-read.js";
import {
  DASHBOARD_HEALTH,
  DashboardRpc,
  type DashboardRpcErrorCode,
  type DashboardRpcErrorDetails,
  type DashboardRpcEventData,
  type DashboardRpcMethod,
  type DashboardRpcQuotaNotificationData,
  type DashboardRpcWatchInput,
  type DashboardRpcWatchOutput,
} from "../rpc.js";
import {
  type CacheObserverHistorySource,
  createCacheObserverHistoryReader,
} from "./cache-observer-history.js";
import { GuiSettingsError } from "./config.js";
import {
  DASHBOARD_ERROR_MESSAGES,
  type DashboardErrorCode,
  isDashboardSourceErrorCode,
  sanitizeDashboardErrorDetails,
} from "./dashboard-errors.js";
import { readEmbedDocument } from "./embed-document.js";
import { createGuiLogger, type GuiLogger } from "./log.js";
import type { QuotaNotificationObserver } from "./quota-notification-observer.js";
import {
  collectDashboardServerFacts,
  type ServerDiagnosticsUsageFacts,
} from "./server-diagnostics.js";
import type { SnapshotService } from "./snapshot-service.js";

/** The host-owned dependencies every transport attaches to. */
export interface DashboardRpcRuntime {
  readonly snapshots: SnapshotService;
  readonly settings: GuiSettingsStore;
  /** Optional host observer; its safe events use their own dashboard channel. */
  readonly quotaNotifications?: Pick<QuotaNotificationObserver, "subscribe">;
  /**
   * Optional usage recorder; the only path to the imported-history delete, and
   * the source of the two passive reads a diagnostics copy needs.
   */
  readonly usage?: ImportedHistoryDeleter & Partial<ServerDiagnosticsUsageFacts>;
  /** OpenCode host version the host resolved at startup; absent when unknown. */
  readonly hostVersion?: string;
  /** Closed analytics worker state; reading it never starts the worker. */
  readonly analyticsState?: () => AnalyticsWorkerState;
  /**
   * Host session reads. Absent on a host that does not expose the Session
   * domain, which makes the history read a controlled `internal` failure rather
   * than an empty answer.
   */
  readonly session?: CacheObserverHistorySource;
}

/** The complete OpenCode location whose event stream this transport serves. */
export interface DashboardRpcLocation {
  readonly directory: string;
  readonly workspaceID?: string;
}

export interface RegisterDashboardRpcOptions {
  logger?: GuiLogger;
  /** Enqueues a source-state snapshot through this registration's owner relay. */
  onWatchSnapshot?: (attemptNonce: string) => void;
  /**
   * The complete location this setup serves. OpenCode's event bus filters on
   * both `directory` and `workspaceID`, so sharing is keyed by both: setups at
   * the same directory but different workspaces keep independent
   * subscriptions. A missing location never shares with a present one.
   */
  location?: DashboardRpcLocation;
}

/**
 * Collision-safe transport key for the full location. JSON array encoding keeps
 * the two components distinct even when a directory or id contains separators,
 * and distinguishes an absent workspace from a present one.
 */
function locationKey(location: DashboardRpcLocation | undefined): string {
  return location === undefined
    ? "none"
    : JSON.stringify([location.directory, location.workspaceID ?? null]);
}

export type DashboardRpcRegister = Pick<RpcDomain, "register">;

/** One setup's SDK-scoped RPC registration plus the viewers its calls hold. */
interface SharedMember {
  readonly registration: RpcRegistration<typeof DashboardRpc>;
  readonly heldWatches: Set<() => void>;
  alive: boolean;
}

/**
 * One shared snapshot subscription per host snapshot owner and location.
 *
 * Registrations stay per setup: the host's SDK scope finalizer disposes the
 * registrations a setup created, regardless of any local reference count. In
 * OpenCode 2.0.16 (`packages/core/src/rpc.ts`) same-id registrations are kept
 * in order, calls route to the newest, and disposing one removes only its own
 * entry, so disposing a setup hands method routing to its surviving sibling.
 * One shared subscription still fans each change out exactly once.
 *
 * The SDK registration's `events.emit` publishes on the event bus even after
 * that registration is disposed (`packages/core/src/rpc.ts` v2.0.16), so
 * emitter choice must not depend on a disposed emitter rejecting. The normal
 * unload lifecycle calls the setup cleanup (which removes the member) before
 * the enclosing scope runs the registration finalizer, so the first live
 * member is the correct emitter. A scope that ends without our cleanup can
 * still publish through the disposed registration, but never twice.
 */
interface SharedEntry {
  readonly members: SharedMember[];
  unsubscribe: () => void;
  unsubscribeNotifications?: () => void;
}

const SHARED_REGISTRY_KEY = Symbol.for("opencode-quota-gui/dashboard-rpc-registry/v3");

/**
 * Process-wide (and module-graph-wide) sharing of the snapshot subscription per
 * host snapshot owner and location. The lifecycle already shares the source,
 * settings store and `SnapshotService`; each lease receives a fresh runtime
 * wrapper around those objects, so the snapshot service is the stable identity.
 */
function sharedRegistry(): WeakMap<object, Map<string, SharedEntry>> {
  const globalState = globalThis as unknown as Record<PropertyKey, unknown>;
  const existing = globalState[SHARED_REGISTRY_KEY] as
    | WeakMap<object, Map<string, SharedEntry>>
    | undefined;
  if (existing) return existing;

  const registry = new WeakMap<object, Map<string, SharedEntry>>();
  globalState[SHARED_REGISTRY_KEY] = registry;
  return registry;
}

interface MappedRpcError {
  code: DashboardRpcErrorCode;
  message: string;
  details: DashboardRpcErrorDetails;
}

/** One method of the dashboard definition, and the input its schema declares. */
type RpcMethodName = keyof typeof DashboardRpc.methods;
type MethodInput<M extends RpcMethodName> = Parameters<RpcHandlers<typeof DashboardRpc>[M]>[0];

const SETTINGS_ERROR_CODES: ReadonlySet<string> = new Set([
  "config-read-error",
  "config-changed",
  "config-target-error",
  "config-write-error",
  "unknown-setting",
  "invalid-setting",
]);

function controlledCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function errorDetails(error: unknown): { key?: string; reason?: string } | undefined {
  if (error === null || typeof error !== "object" || !("details" in error)) return undefined;
  const details = error.details;
  if (details === null || typeof details !== "object") return undefined;
  const result: { key?: string; reason?: string } = {};
  if ("key" in details && typeof details.key === "string") result.key = details.key;
  if ("reason" in details && typeof details.reason === "string") result.reason = details.reason;
  return result;
}

/** Maps a controlled or unexpected failure to the RPC error vocabulary. */
function mapRpcError(error: unknown): MappedRpcError {
  const code = error instanceof GuiSettingsError ? error.code : controlledCode(error);
  if (code !== undefined && (isDashboardSourceErrorCode(code) || SETTINGS_ERROR_CODES.has(code))) {
    // SAFETY: both membership checks above only admit codes from the shared
    // dashboard error vocabulary, all of which the RPC map declares.
    const safeCode = code as DashboardErrorCode;
    return {
      // SAFETY: every code admitted above is one of the dashboard RPC error keys.
      code: safeCode as DashboardRpcErrorCode,
      message: DASHBOARD_ERROR_MESSAGES[safeCode],
      details: sanitizeDashboardErrorDetails(safeCode, errorDetails(error)) ?? {},
    };
  }
  // The analytics worker's own `timeout`, `unavailable`, and `closed` codes land
  // here as `internal`: they are terminal for that worker read, not the host's
  // transport deadline, so a client must not re-join them as a timed-out RPC.
  return {
    code: "internal",
    message: DASHBOARD_ERROR_MESSAGES.internal,
    details: {},
  };
}

/**
 * The error factory is typed per method, but every dashboard method declares
 * the same controlled vocabulary. The safety assertion only narrows the
 * already-validated shared code to that method's error-name union.
 */
function failure<M extends DashboardRpcMethod>(
  context: RpcCallContext<M>,
  error: unknown,
): Rpc.HandlerError<M> {
  const mapped = mapRpcError(error);
  // SAFETY: every dashboard method declares the shared error map, so its
  // factory accepts exactly the controlled code/message/details triple below.
  const factory = context.error as unknown as (
    type: DashboardRpcErrorCode,
    message: string,
    details: DashboardRpcErrorDetails,
  ) => Rpc.HandlerError<M>;
  return factory(mapped.code, mapped.message, mapped.details);
}

async function guard<M extends DashboardRpcMethod, T>(
  context: RpcCallContext<M>,
  run: () => Promise<T>,
): Promise<T | Rpc.HandlerError<M>> {
  try {
    return await run();
  } catch (error: unknown) {
    return failure(context, error);
  }
}

function waitForAbort(signal: AbortSignal, onStop: (stop: () => void) => void): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", finish);
      resolve();
    };
    onStop(finish);
    if (signal.aborted) finish();
    else signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * How long a leased viewer lives before the server releases it.
 *
 * The window renews every 45 s, so this is twice the renewal period: one lost
 * renewal is a gap in nothing, and the lease still ends on its own if the
 * window half goes away without disposing.
 */
const LEASE_MS = 90_000;

function createHandlers(
  runtime: DashboardRpcRuntime,
  heldWatches: Set<() => void>,
  onWatchSnapshot?: (attemptNonce: string) => void,
): RpcHandlers<typeof DashboardRpc> {
  async function watch(
    input: DashboardRpcWatchInput,
    context: RpcCallContext<typeof DashboardRpc.methods.watch>,
  ): Promise<DashboardRpcWatchOutput | Rpc.HandlerError<typeof DashboardRpc.methods.watch>> {
    return guard(context, async () => {
      const viewer = runtime.snapshots.addScopedViewer(input.scope);
      if (!context.signal.aborted && input.attemptNonce !== undefined) {
        try {
          onWatchSnapshot?.(input.attemptNonce);
        } catch {
          // Snapshot relay failure cannot interrupt this held viewer's lifecycle.
        }
      }
      let stopped = false;
      let finish = () => {};
      const stop = () => {
        if (stopped) return;
        stopped = true;
        heldWatches.delete(stop);
        finish();
        viewer.release();
      };
      heldWatches.add(stop);
      if (input.lease === true) {
        // A leased viewer answers at once and is released by its timer or by
        // dispose: the calling window never blocks a host thread waiting for
        // an abort that only it could send.
        const timer = setTimeout(stop, LEASE_MS);
        // A lease must not keep the process alive on its own.
        if (typeof timer.unref === "function") timer.unref();
        finish = () => clearTimeout(timer);
        return { active: true };
      }
      await waitForAbort(context.signal, (resolve) => {
        finish = resolve;
      });
      stop();
      return { active: false };
    });
  }

  // One in-flight history read per session for this registration: concurrent
  // calls for the same session join it instead of loading the host's context
  // twice, and the entry clears as the read settles.
  const history =
    runtime.session === undefined ? undefined : createCacheObserverHistoryReader(runtime.session);

  /**
   * Every allowlisted read, unguarded.
   *
   * The typed handler and `embedRead` both call these, so one read runs through
   * one implementation and its failure is mapped by whichever single `guard`
   * surrounds that path.
   */
  const rawReads = {
    health: async (): Promise<DashboardHealth> => ({
      ...DASHBOARD_HEALTH,
      version: BUILD_IDENTITY.version,
      build: BUILD_IDENTITY.build,
    }),
    // A separate method, not part of `health`: this read touches the usage
    // store, and liveness must never wait on it.
    diagnostics: (): Promise<DashboardServerFacts> =>
      collectDashboardServerFacts({
        ...(runtime.hostVersion !== undefined ? { hostVersion: runtime.hostVersion } : {}),
        ...(runtime.usage !== undefined ? { usage: runtime.usage } : {}),
        ...(runtime.analyticsState !== undefined ? { analyticsState: runtime.analyticsState } : {}),
      }),
    quota: (input) => runtime.snapshots.quota(input),
    usage: (input) => runtime.snapshots.usage(input),
    usageActivity: (input) => runtime.snapshots.usageActivity(input),
    home: (input) => runtime.snapshots.home(input),
    groups: (input) => runtime.snapshots.groups(input),
    project: (input) => runtime.snapshots.project(input),
    session: (input) => runtime.snapshots.session(input),
    analyticsRefresh: (input) => runtime.snapshots.analyticsRefresh(input),
    settings: () => runtime.settings.settings(),
    saveSettings: async (input) => {
      const result = await runtime.settings.saveSettings(input);
      runtime.snapshots.notifySettingsChanged();
      return result;
    },
    saveVisibility: async (input) => {
      const result = await runtime.settings.saveVisibility(input);
      runtime.snapshots.notifySettingsChanged({ scope: "visibility" });
      return result;
    },
    importPreview: () => runtime.settings.importPreview(),
    importApply: async (input) => {
      const result = await runtime.settings.importApply(input);
      runtime.snapshots.notifySettingsChanged();
      return result;
    },
    openSettingsFile: async () => {
      const open = runtime.settings.openSettingsFile;
      if (!open) {
        throw new GuiSettingsError(
          "config-target-error",
          "Opening the settings file is not available",
        );
      }
      await open();
      return { opened: true as const };
    },
    deleteImportedHistory: async (input) => {
      const usage = runtime.usage;
      if (!usage) {
        throw new GuiSettingsError(
          "config-target-error",
          "Deleting imported history is not available",
        );
      }
      const result = await usage.deleteImportedHistory(input.harness);
      // The deleted rows feed the Usage read; settings are untouched.
      runtime.snapshots.notifyUsageChanged();
      return result;
    },
  } satisfies { [M in EmbedReadMethod]: (input: MethodInput<M>) => Promise<unknown> };

  const handlers = {
    health: (_input, context) => guard(context, () => rawReads.health()),
    diagnostics: (_input, context) => guard(context, () => rawReads.diagnostics()),
    // The built embed page: a fixed file from this package, read at the moment a
    // window asks for it, and never cached here so a rebuilt package is served
    // as it is now (`./embed-document.ts`).
    embedDocument: (_input, context) => guard(context, () => readEmbedDocument()),
    quota: (input, context) => guard(context, () => rawReads.quota(input)),
    usage: (input, context) => guard(context, () => rawReads.usage(input)),
    usageActivity: (input, context) => guard(context, () => rawReads.usageActivity(input)),
    home: (input, context) => guard(context, () => rawReads.home(input)),
    groups: (input, context) => guard(context, () => rawReads.groups(input)),
    project: (input, context) => guard(context, () => rawReads.project(input)),
    session: (input, context) => guard(context, () => rawReads.session(input)),
    analyticsRefresh: (input, context) => guard(context, () => rawReads.analyticsRefresh(input)),
    cacheObserverHistory: (input, context) =>
      guard(context, async () => {
        if (history === undefined) throw new Error("Cache observer history is unavailable");
        return await history(input.sessionId);
      }),
    settings: (_input, context) => guard(context, () => rawReads.settings()),
    saveSettings: (input, context) => guard(context, () => rawReads.saveSettings(input)),
    saveVisibility: (input, context) => guard(context, () => rawReads.saveVisibility(input)),
    importPreview: (_input, context) => guard(context, () => rawReads.importPreview()),
    importApply: (input, context) => guard(context, () => rawReads.importApply(input)),
    openSettingsFile: (_input, context) => guard(context, () => rawReads.openSettingsFile()),
    deleteImportedHistory: (input, context) =>
      guard(context, () => rawReads.deleteImportedHistory(input)),
    watch,
    /**
     * The embedded page's one read: an allowlisted method, validated by its own
     * schema, answered as packed text.
     *
     * The outer schema only fixes the envelope; the method list and the inner
     * input are checked here, against the same definition the typed call uses,
     * so a refusal is the page's usual bad-request. The read itself is the
     * unguarded function above: this guard is the only one on the path, so an
     * error is returned once and never packed as data.
     */
    embedRead: async (input, context) => {
      const method = input.method;
      if (!isEmbedReadMethod(method)) {
        return context.error("bad-request", DASHBOARD_ERROR_MESSAGES["bad-request"], {});
      }
      const checked = DashboardRpc.methods[method].input["~standard"].validate(input.input);
      if (!("value" in checked)) {
        return context.error("bad-request", DASHBOARD_ERROR_MESSAGES["bad-request"], {});
      }
      return guard(context, async () => {
        // SAFETY: `checked.value` is exactly what this method's own input schema
        // accepted a moment ago.
        const value = await rawReads[method](checked.value as never);
        // An undefined return is not data: the relay reads `{}` as it always
        // has, and the page turns that into its failure.
        if (value === undefined) return undefined;
        // The host checks a typed method's output against its schema; here it
        // sees only the envelope, so the same check runs before packing.
        const output = DashboardRpc.methods[method].output["~standard"].validate(value);
        if (!("value" in output)) throw new Error("Output does not match the dashboard contract");
        const text = JSON.stringify(value);
        if (text === undefined) return undefined;
        const zipped = await gzipBytes(Buffer.from(text, "utf8"));
        const packed: EmbedReadPackedOutput = {
          encoding: "gzip-base64",
          data: zipped.toString("base64"),
        };
        return packed;
      });
    },
  } satisfies RpcHandlers<typeof DashboardRpc>;
  return handlers;
}

/**
 * Asynchronous gzip: the synchronous call would block the server's event loop
 * for the whole of a large answer.
 */
function gzipBytes(bytes: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    gzip(bytes, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

/** Adds a setup's registration to the shared entry, creating its subscription once. */
function joinSharedEntry(
  snapshots: SnapshotService,
  key: string,
  member: SharedMember,
  notifications?: Pick<QuotaNotificationObserver, "subscribe">,
): SharedEntry {
  const registry = sharedRegistry();
  let byKey = registry.get(snapshots);
  if (!byKey) {
    byKey = new Map<string, SharedEntry>();
    registry.set(snapshots, byKey);
  }

  const existing = byKey.get(key);
  if (existing) {
    existing.members.push(member);
    attachNotificationSubscription(existing, notifications);
    return existing;
  }

  let entry: SharedEntry | undefined;
  const unsubscribe = snapshots.subscribe((event: DashboardEvent) => {
    if (entry) emitInvalidation(entry, event);
  });
  entry = { members: [member], unsubscribe };
  byKey.set(key, entry);
  attachNotificationSubscription(entry, notifications);
  return entry;
}

function attachNotificationSubscription(
  entry: SharedEntry,
  notifications?: Pick<QuotaNotificationObserver, "subscribe">,
): void {
  if (!notifications || entry.unsubscribeNotifications) return;
  entry.unsubscribeNotifications = notifications.subscribe((data) => {
    emitQuotaNotification(entry, data);
  });
}

/** Delivers one invalidation through the first registration this setup owns. */
function emitInvalidation(entry: SharedEntry, event: DashboardEvent): void {
  const member = entry.members.find((candidate) => candidate.alive);
  if (member === undefined) return;
  const data: DashboardRpcEventData = { topic: event.topic, at: event.at };
  if (event.scope !== undefined) data.scope = event.scope;
  // Events are live-only; a disconnected client re-subscribes and refetches.
  // A disposed SDK emitter still publishes, so this does not branch on failure.
  void member.registration.events.emit("invalidated", data).catch(() => undefined);
}

/**
 * Delivers one safe quota notification on its own event. One emission is enough:
 * the host event bus fans it out to every app window, each with the same id.
 */
function emitQuotaNotification(entry: SharedEntry, data: DashboardRpcQuotaNotificationData): void {
  const member = entry.members.find((candidate) => candidate.alive);
  if (member === undefined) return;
  void member.registration.events.emit("quotaNotification", data).catch(() => undefined);
}

/** Releases one setup's held viewers and, on the last member, the subscription. */
function leaveSharedEntry(
  snapshots: SnapshotService,
  key: string,
  entry: SharedEntry,
  member: SharedMember,
): void {
  if (!member.alive) return;
  member.alive = false;
  const index = entry.members.indexOf(member);
  if (index >= 0) entry.members.splice(index, 1);
  for (const stop of Array.from(member.heldWatches)) stop();
  member.heldWatches.clear();
  if (entry.members.length > 0) return;
  entry.unsubscribe();
  entry.unsubscribeNotifications?.();
  entry.unsubscribeNotifications = undefined;
  const byKey = sharedRegistry().get(snapshots);
  if (byKey?.get(key) === entry) byKey.delete(key);
}

/**
 * Registers one setup's dashboard contract in that setup's SDK scope and joins
 * the shared snapshot subscription for its location. Duplicate setups with the
 * same host runtime and location still produce one invalidation per snapshot
 * change, but each owns its registration, so an SDK scope finalizer can dispose
 * one setup without affecting the others. The returned lease releases its own
 * viewers and registration; the final lease releases the shared subscription.
 */
export async function registerDashboardRpc(
  rpc: DashboardRpcRegister,
  runtime: DashboardRpcRuntime,
  options: RegisterDashboardRpcOptions = {},
): Promise<RpcRegistration<typeof DashboardRpc>> {
  const logger = options.logger ?? createGuiLogger();
  const key = locationKey(options.location);
  const heldWatches = new Set<() => void>();
  const registration = await rpc.register(
    DashboardRpc,
    createHandlers(runtime, heldWatches, options.onWatchSnapshot),
  );
  const member: SharedMember = { registration, heldWatches, alive: true };
  const entry = joinSharedEntry(runtime.snapshots, key, member, runtime.quotaNotifications);

  let disposed = false;
  return {
    events: registration.events,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      leaveSharedEntry(runtime.snapshots, key, entry, member);
      try {
        await registration.dispose();
      } catch (error: unknown) {
        logger.warn("dashboard RPC registration dispose failed", "failed");
        throw error;
      }
    },
  };
}
