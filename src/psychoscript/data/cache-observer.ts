/**
 * The window's cache-observer runtime, bound to the host.
 *
 * 1.4.0 ran this runtime in the native GUI, where a dashboard client owned the
 * event stream, the session records and the clock. The window half has the same
 * sources as services instead, so this module is only the adapter between them
 * and `src/shared/cache-observer-runtime.ts`: the runtime itself is unchanged,
 * and every seam it reads is handed to it here.
 *
 * The mapping, one line per source:
 * - events: the pump's `cache.observer` delivery, which is already guarded by
 *   the contract's own payload guard (`data/events.ts`). One listener, so the
 *   runtime installs exactly one subscription however many sessions it watches.
 * - connection and reconnect: the event-connection edges `lifecycle` tracks
 *   from `Server.Connected` ("fires as its event connection goes up or down",
 *   `api.md:184`) and its false-to-true recovery. No other source describes
 *   them, and the runtime only needs the edges — never a level — so a repeated
 *   value is not reported twice.
 * - children, active sessions and session identity: `Sessions.List` and
 *   `Sessions.Get` (`api.md:149-150`). A record's `parentId` is "the parent
 *   session of a subagent's session" and `busy` is "a turn is running"
 *   (`opencode.d.ts:6059,6075`); `providerId`/`modelId`/`variant` are "the
 *   provider of the model the session runs with" and its variant
 *   (`opencode.d.ts:6082-6089`). Nothing here reads messages, display text for
 *   a decision, or a model catalog.
 * - clock: `System.Now` (`api.md:403`), the host's wall clock.
 * - timers: the host's own `setTimeout`/`clearTimeout`, passed as functions
 *   rather than reached for, so the runtime holds no global.
 * - deferral: `task.defer`, which "runs a function at the end of the current
 *   handler or event batch, before the frame commits" (`api.md:52`).
 * - history: the `cacheObserverHistory` RPC method (`src/rpc.ts`), which
 *   applies 1.4.0's message walk on the server. Any failure — an older server
 *   that does not know the method, an internal error, a malformed answer — is
 *   "no history", never an error the window shows: a missing history read can
 *   only cost an estimate, and `bootstrapHistory` keeps it retryable.
 *
 * There is no stream-retire seam. 1.4.0's was the native client replacing its
 * event subscription underneath the GUI; the window's equivalent — the half
 * going away — is `Disposing`, and the runtime is disposed with the layer, so
 * there is nothing to retire it toward.
 */
import {
  type DashboardRpcCacheObserverEvent,
  isDashboardRpcCacheObserverHistoryOutput,
} from "../../contracts/cache-observer.js";
import {
  type CacheObserverChildModel,
  type CacheObserverRuntime,
  createCacheObserverRuntime,
} from "../../shared/cache-observer-runtime.js";
import type { DashboardConnection } from "../../shared/connection-state.js";
import type { DashboardReads } from "./rpc.js";

/** One watched session's identity, as the runtime's metadata source takes it. */
interface SessionRecord {
  readonly title?: string;
  readonly agent?: string;
  readonly model?: CacheObserverChildModel;
  readonly timeCreatedMs?: number;
  readonly timeUpdatedMs?: number;
  readonly parentID?: string;
}

/**
 * The model a session is set to, or nothing when the host has not resolved one.
 *
 * `variant` is passed through as the host reports it: the runtime normalizes
 * `default` itself, so the adapter must not decide what "no variant" means.
 */
function modelOf(session: Session): CacheObserverChildModel | undefined {
  const providerID = session.providerId;
  const id = session.modelId;
  if (providerID === undefined || id === undefined) return undefined;
  return { providerID, id, ...(session.variant === undefined ? {} : { variant: session.variant }) };
}

/** One `Session` as the identity fields the runtime reads. */
function recordOf(session: Session): SessionRecord {
  const model = modelOf(session);
  return {
    title: session.title,
    agent: session.agent,
    ...(model === undefined ? {} : { model }),
    timeCreatedMs: session.created,
    timeUpdatedMs: session.updated,
  };
}

export interface WindowCacheObserverOptions {
  /** The layer's one read seam: the history method goes through it. */
  readonly reads: Pick<DashboardReads, "read">;
  /** The host's sessions, or nothing on a host that exposes none. */
  readonly sessions: SessionsService | undefined;
  /** The host's clock and zoned-time source. */
  readonly system: SystemService;
}

export interface WindowCacheObserver {
  /** The runtime itself; a view subscribes to it and reads the same estimate. */
  readonly runtime: CacheObserverRuntime;
  /** One validated observation, as the pump delivered it. */
  deliver(event: DashboardRpcCacheObserverEvent): void;
  /** One event-connection edge, already deduplicated by `lifecycle`. */
  connectionChanged(connected: boolean): void;
  /** The recovered edge of a drop, as `lifecycle` reports it. */
  reconnected(): void;
  dispose(): void;
}

export function createWindowCacheObserver(
  options: WindowCacheObserverOptions,
): WindowCacheObserver {
  const eventListeners = new Set<(event: DashboardRpcCacheObserverEvent) => void>();
  const connectionListeners = new Set<(state: DashboardConnection) => void>();
  const reconnectListeners = new Set<() => void>();
  /** Unknown until the host reports its first edge; never assumed live. */
  let connection: DashboardConnection = "connecting";

  const sessions = options.sessions;

  /**
   * One session's newest eligible invocation, or nothing.
   *
   * The read seam never throws: it resolves an `ok: false` outcome for a
   * refused connection, a deadline and a non-2xx answer alike. What is left is
   * a server that answered something — and an answer this build does not
   * recognize is still no history, not a failure to surface.
   */
  async function readHistory(sessionId: string) {
    const outcome = await options.reads.read<unknown>("cacheObserverHistory", { sessionId });
    if (outcome.ok === false) return undefined;
    return isDashboardRpcCacheObserverHistoryOutput(outcome.data)
      ? outcome.data.invocation
      : undefined;
  }

  const runtime = createCacheObserverRuntime({
    subscribeEvents(listener) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    rpcConnection: () => connection,
    subscribeRpcConnection(listener) {
      connectionListeners.add(listener);
      return () => {
        connectionListeners.delete(listener);
      };
    },
    subscribeReconnect(listener) {
      reconnectListeners.add(listener);
      return () => {
        reconnectListeners.delete(listener);
      };
    },
    // `List()` answers every session the host knows; a session's own `parentId`
    // is what makes it a direct child of one parent, and the runtime re-checks
    // that filter, so no tree is derived here.
    listChildren: async (parentSessionId) => {
      if (sessions === undefined) return [];
      return sessions
        .List()
        .filter((session) => session.parentId === parentSessionId)
        .map((session) => ({ id: session.id, ...recordOf(session), parentID: session.parentId }));
    },
    listActiveSessions: async () => {
      if (sessions === undefined) return [];
      return sessions
        .List()
        .filter((session) => session.busy)
        .map((session) => session.id);
    },
    getSessionMetadata: async (sessionId) => {
      if (sessions === undefined) throw new Error("This window has no Sessions service");
      const session = sessions.Get(sessionId);
      if (session === null || session === undefined) {
        throw new Error("This window does not hold that session");
      }
      return recordOf(session);
    },
    readHistory,
    now: () => options.system.Now(),
    setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimer: (handle) => clearTimeout(handle),
    // A task, not a microtask: the runtime's `queueReconcile` explains why.
    defer: (callback) => task.defer(callback),
  });

  return {
    runtime,

    deliver(event) {
      for (const listener of [...eventListeners]) {
        try {
          listener(event);
        } catch {
          // One ingestion failure never breaks the window's event stream.
        }
      }
    },

    connectionChanged(connected) {
      const next: DashboardConnection = connected ? "live" : "reconnecting";
      if (connection === next) return;
      connection = next;
      for (const listener of [...connectionListeners]) {
        try {
          listener(next);
        } catch {
          // A consumer cannot interrupt the connection report.
        }
      }
    },

    reconnected() {
      for (const listener of [...reconnectListeners]) {
        try {
          listener();
        } catch {
          // A consumer cannot interrupt the reconnection.
        }
      }
    },

    dispose() {
      eventListeners.clear();
      connectionListeners.clear();
      reconnectListeners.clear();
      runtime.dispose();
    },
  };
}
