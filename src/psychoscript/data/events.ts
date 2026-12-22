/**
 * The window's event pump.
 *
 * The host delivers server events through `Server.OnEvent`, which matches a
 * listener by `type` prefix, so every callback here narrows to its exact type
 * before it reads a payload. Delivery is ephemeral — nothing is replayed, an
 * event raised while no listener exists is gone, and backpressure drops rather
 * than queues — so the pump never treats an event as the only source of truth:
 * it invalidates, and the view re-reads through the seam.
 *
 * A burst of invalidations costs one drain, not one per event: the pending
 * topics are collected per topic and scope, and a single `task.defer` callback
 * drains them at the end of the event batch, emptying them before it bumps the
 * tokens. The `defer` call happens synchronously inside the signal callback,
 * and every callback here is wrapped, so a malformed payload or a throwing
 * listener cannot break the window's event stream.
 *
 * `invalidated` carries two kinds of event. A dashboard topic invalidates what
 * the window reads and is coalesced into the drain. The `cache.observer` topic
 * is not an invalidation: it carries the observation the model-mismatch rule
 * compares, and no read token stands for it, so it is read with its own guard
 * and handed on as it arrives — coalescing it would keep only the last
 * observation of a burst and hide the transitions between them.
 */

import {
  type DashboardRpcCacheObserverEvent,
  isDashboardRpcCacheObserverEventData,
} from "../../contracts/cache-observer.js";
import type { DashboardEvent } from "../../contracts/dashboard.js";
import { DASHBOARD_RPC_ID } from "../../contracts/dashboard.js";
import { isDashboardEvent } from "../../contracts/guards.js";
import {
  type QuotaNotificationPayload,
  readQuotaNotificationPayload,
} from "../../shared/quota-notification-presenter.js";
import type { DataTokens } from "./tokens.js";

/** The wire type of one invalidation. */
export const INVALIDATED_EVENT_TYPE = `rpc.${DASHBOARD_RPC_ID}.invalidated`;
/** The wire type of one quota notification. */
export const QUOTA_NOTIFICATION_EVENT_TYPE = `rpc.${DASHBOARD_RPC_ID}.quotaNotification`;
/**
 * The server's own plugin-state event, forwarded by the host.
 *
 * It is the one signal a plugin reload raises: the server disposes a plugin's
 * RPC registrations before it loads them again, so reads fail with
 * `rpc.unavailable` until it is over, and `Server.Connected` does not fire for a
 * reload (the event connection never dropped). A window that re-reads on it
 * recovers without the user pressing anything.
 *
 * The host does deliver it to the window VM: the server publishes it on its
 * event bus (`packages/schema/src/plugin.ts:73-76`), the desktop window hands
 * every ordinary event to the plugin host
 * (`packages/desktop/apps/desktop/src/session/events/react.rs:298-303`), and
 * `server_event` queues it for each running half whose `OnEvent` prefix matches
 * (`packages/desktop/apps/desktop/src/plugin_host/mod.rs:561-613`), which the
 * poll drains to the VM (`.../plugin_host/runtime/lifecycle/adapter.rs:445-448`
 * at v2.6.6).
 */
export const PLUGIN_UPDATED_EVENT_TYPE = "plugin.updated";

/** The host signals this pump connects to. */
export interface DataEventSource {
  OnEvent(prefix: string, options?: { readonly server?: string }): Signal<[ServerEvent]>;
  readonly Connected: Signal<[boolean]>;
}

/**
 * One cache observation, as the pump hands it on.
 *
 * The RPC contract owns the payload and its guard, and the guard is reachable
 * from here because it lives in the browser-safe contract layer rather than
 * beside the definition that pulls in the Node-side library. So the pump
 * admits exactly what that guard admits, and passes on the two facts a
 * consumer needs: the emit time the envelope carried, and the payload itself.
 */
export interface CacheObservation {
  /** The observation's own type, such as `"session.step.started"`. */
  readonly type: string;
  /** The envelope's `at`: when the server sent this observation. */
  readonly at: number;
  /** The validated payload. */
  readonly event: DashboardRpcCacheObserverEvent;
}

/**
 * Reads one `cache.observer` payload, or nothing.
 *
 * The envelope and its payload are guarded together, by the contract's own
 * strict guard: the two live in the same browser-safe module, so this pump can
 * load them without reaching the RPC definition. A topic this module does not
 * recognise, an envelope carrying a field its sender never sends, and a payload
 * the guard rejects are all dropped rather than repaired.
 */
function readCacheObservation(value: unknown): CacheObservation | undefined {
  if (!isDashboardRpcCacheObserverEventData(value)) return undefined;
  const event: DashboardRpcCacheObserverEvent = value.cacheObserverEvent;
  return { type: event.type, at: value.at, event };
}

export interface DataEventOptions {
  readonly source: DataEventSource;
  readonly tokens: DataTokens;
  /** Runs once per drained event, after the tokens moved. */
  readonly onInvalidated?: (event: DashboardEvent) => void;
  /** One presentation per delivered payload; the dedupe happens downstream. */
  readonly onQuotaNotification?: (payload: QuotaNotificationPayload) => void;
  /**
   * One live observation, as it arrives and never coalesced. The comparison it
   * feeds needs the session's selected model, so the window — not this pump —
   * turns it into a mismatch transition.
   */
  readonly onCacheObserver?: (event: CacheObservation) => void;
  /** Schedules the drain; defaults to `task.defer`. */
  readonly defer?: (drain: () => void) => unknown;
}

export interface DataEventPump {
  /**
   * Reports each host `Connected` value. What a value means — the false-to-true
   * transition, and what it re-reads — belongs to `lifecycle`.
   */
  onConnected(listener: (connected: boolean) => void): () => void;
  /**
   * Reports each `plugin.updated` event, which is the server saying a plugin
   * was reloaded: a held read may have failed with `rpc.unavailable` and the
   * connection never dropped. The listener re-reads; no payload is involved.
   */
  onPluginUpdated(listener: () => void): () => void;
  /** Disconnects every signal and drops a pending drain. */
  dispose(): void;
}

/** Opens the connections the window's data layer needs. */
export function startDataEvents(options: DataEventOptions): DataEventPump {
  const pending = new Map<string, DashboardEvent>();
  const connectedListeners = new Set<(connected: boolean) => void>();
  const pluginUpdatedListeners = new Set<() => void>();
  let drainScheduled = false;
  let disposed = false;

  const schedule =
    options.defer ??
    ((drain: () => void) => {
      task.defer(drain);
    });

  function drain(): void {
    drainScheduled = false;
    if (disposed) return;
    try {
      // Drain and clear first: an invalidation raised while the tokens move is
      // its own batch, not part of this one.
      const batch = [...pending.values()];
      pending.clear();
      for (const event of batch) {
        options.tokens.invalidate(event);
        try {
          options.onInvalidated?.(event);
        } catch {
          // One invalidation listener never drops the rest of the batch.
        }
      }
    } catch {
      // A burst that cannot be applied is dropped: events carry no data.
    }
  }

  function invalidation(event: ServerEvent): void {
    if (disposed) return;
    try {
      // `OnEvent` matches by prefix, so the exact type is asserted here.
      if (event.type !== INVALIDATED_EVENT_TYPE) return;
      const observation = readCacheObservation(event.data);
      if (observation !== undefined) {
        // No token stands for an observation, so this never enters the drain.
        try {
          options.onCacheObserver?.(observation);
        } catch {
          // One observation listener never breaks the stream.
        }
        return;
      }
      // Unknown topics and malformed payloads are dropped, not guessed at.
      if (!isDashboardEvent(event.data)) return;
      pending.set(`${event.data.topic}|${event.data.scope ?? ""}`, event.data);
      if (drainScheduled) return;
      drainScheduled = true;
      try {
        schedule(drain);
      } catch {
        // The host refused to schedule (the half is going away): the topics
        // stay pending for the next event rather than being lost silently.
        drainScheduled = false;
      }
    } catch {
      // A malformed event never breaks the stream.
    }
  }

  function quotaNotification(event: ServerEvent): void {
    if (disposed) return;
    try {
      if (event.type !== QUOTA_NOTIFICATION_EVENT_TYPE) return;
      const payload = readQuotaNotificationPayload(event.data);
      if (payload === undefined) return;
      options.onQuotaNotification?.(payload);
    } catch {
      // A malformed payload or a throwing listener never breaks the stream.
    }
  }

  function connected(connectedNow: boolean): void {
    if (disposed) return;
    for (const listener of [...connectedListeners]) {
      try {
        listener(connectedNow);
      } catch {
        // One listener never drops the others.
      }
    }
  }

  function pluginUpdated(event: ServerEvent): void {
    if (disposed) return;
    try {
      // `OnEvent` matches by prefix, so the exact type is asserted here.
      if (event.type !== PLUGIN_UPDATED_EVENT_TYPE) return;
      for (const listener of [...pluginUpdatedListeners]) {
        try {
          listener();
        } catch {
          // One listener never drops the others.
        }
      }
    } catch {
      // A malformed event never breaks the stream.
    }
  }

  const connections: Connection[] = [];
  try {
    connections.push(options.source.OnEvent(INVALIDATED_EVENT_TYPE).Connect(invalidation));
    connections.push(
      options.source.OnEvent(QUOTA_NOTIFICATION_EVENT_TYPE).Connect(quotaNotification),
    );
    connections.push(options.source.OnEvent(PLUGIN_UPDATED_EVENT_TYPE).Connect(pluginUpdated));
    connections.push(options.source.Connected.Connect(connected));
  } catch {
    // The host withdrew while the window was opening; nothing is connected.
  }

  return {
    onConnected(listener) {
      if (disposed) return () => undefined;
      connectedListeners.add(listener);
      return () => {
        connectedListeners.delete(listener);
      };
    },

    onPluginUpdated(listener) {
      if (disposed) return () => undefined;
      pluginUpdatedListeners.add(listener);
      return () => {
        pluginUpdatedListeners.delete(listener);
      };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      pending.clear();
      connectedListeners.clear();
      pluginUpdatedListeners.clear();
      for (const connection of connections) {
        try {
          connection.Disconnect();
        } catch {
          // Disconnecting a dead connection is not an error.
        }
      }
      connections.length = 0;
    },
  };
}
