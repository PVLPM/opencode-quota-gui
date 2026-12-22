/**
 * The window's data layer, bound to the host.
 *
 * This is the only module in `data/` that names a host service: everything else
 * takes a seam, which is what lets the layer be tested and re-read without a
 * running window. It opens the three signal connections, holds one scoped
 * viewer per view, and returns the read seam and the tokens the contributions
 * render from.
 *
 * The window's focus state is a signal, not a reading, so it is tracked here:
 * `FocusChanged` cannot be read synchronously, and the presenter asks for the
 * current value once per event. The tracked value starts `false`, which is also
 * what the host's notification service already assumes before the window
 * reports otherwise.
 *
 * Three host services are more than signals. `Sessions` is the routed session
 * the window shows, `System` is the clock the cache observer runs on, and
 * `Toast` and `Notifications` are the two surfaces a notification lands on. The
 * settings read is the layer's own, so the toast policy a notice obeys comes
 * from the same seam every other read uses.
 *
 * `Sessions` is looked up as "the host may not expose this one": the routed
 * session is unknown without it, and the surface asks for the same answer
 * rather than reaching for the service a second time, so the two cannot disagree
 * about whether the window has one. It also carries the only report of a server
 * switch — the routed session's `serverId` — so `lifecycle` reads it from here
 * rather than from `Servers`, whose capability this manifest does not declare
 * (see `lifecycle.ts`).
 *
 * `init.ts` calls it once per window, from the setup that also creates the
 * surface: the event stream, the viewers and the notification policy live for
 * as long as the window does, and stop when it disposes.
 *
 * Nothing here reads on its own. A view's read starts inside a render, so a
 * token that moved without the window drawing again leaves the strip and the
 * panel showing the numbers they had at first paint until something else asks
 * for a frame. So the layer takes one redraw seam — the surface's own `fire`,
 * which the setup hands it — and asks for a frame when a server event
 * invalidated what a view reads, and after `lifecycle` re-read everything
 * (reconnect, switch, retry). It is not a timer: the redraw is the invalidation's
 * own consequence, and a memo the tokens did not move costs no read.
 */
import type { DashboardEvent } from "../../contracts/dashboard.js";
import type { NotificationHost } from "../../shared/quota-notification-presenter.js";
import { createWindowCacheObserver, type WindowCacheObserver } from "./cache-observer.js";
import { createServerEpoch, type ServerEpoch } from "./epoch.js";
import { type CacheObservation, startDataEvents } from "./events.js";
import { type RoutedServerSource, startDataLifecycle } from "./lifecycle.js";
import { createNotificationLayer } from "./notifications.js";
import { createDashboardReads, type DashboardReads } from "./rpc.js";
import { createWindowSession } from "./session.js";
import { createDataTokens, type DataTokens } from "./tokens.js";
import { createScopedViewers, type ScopedViewers } from "./watch.js";

/**
 * Adapts the window's two notification services to the host shape the shared
 * presenter takes: a toast is `Toast.Show`, and the system notification is
 * `Notifications.Notify`, which the host itself holds back while the window is
 * in front.
 *
 * `Notify` returns nothing, so the adapter answers with an already settled
 * promise rather than wrapping the call in an `async` function: a synchronous
 * throw then reaches the presenter's own boundary instead of becoming a
 * rejected promise nothing is left to observe.
 */
function windowNotificationHost(
  toast: ToastService,
  notifications: NotificationsService,
): NotificationHost {
  return {
    toast: {
      show(spec) {
        toast.Show({ title: spec.title, description: spec.description, variant: spec.variant });
      },
    },
    attention: {
      notify(spec) {
        notifications.Notify({
          id: spec.id,
          title: spec.title,
          body: spec.message,
          variant: spec.variant,
        });
        return Promise.resolve();
      },
    },
  };
}

export interface GuiData {
  readonly tokens: DataTokens;
  /**
   * The server generation every read belongs to. It moves only when the window
   * starts answering from another server, and a read from an older generation
   * never draws (see `epoch.ts`).
   */
  readonly epoch: ServerEpoch;
  readonly reads: DashboardReads;
  /**
   * The scoped viewers, kept on the surface: it is the seam a view that wants to
   * say "the server stopped polling for this window" reads `state` and
   * `failure` from.
   */
  readonly viewers: ScopedViewers;
  /**
   * The host's sessions, when it exposes the service.
   *
   * The routed-session module reads it, and so does the surface: one guarded
   * lookup answers both, so a window whose host has no `Sessions` cannot end up
   * with a layer that expects one.
   */
  readonly sessions: SessionsService | undefined;
  /**
   * The cache observer the window runs: the shared 1.4.0 runtime, bound to the
   * host's events, sessions, clock, timers and history read.
   *
   * It is the layer's one answer to "what does the window know about this
   * session's cache": the estimate, the execution status, the identity and the
   * model-mismatch transitions all come from here, so a consumer subscribes to
   * one runtime rather than joining the sources itself.
   */
  readonly cacheObserver: WindowCacheObserver;
  /**
   * Subscribes to the cache observations the server sends, one per event: the
   * seam for a view that wants the observation itself rather than the estimate
   * the runtime derives from it.
   */
  onCacheObserver(listener: (event: CacheObservation) => void): () => void;
  /**
   * Subscribes to every invalidation the pump drained, one per topic and scope.
   *
   * The window's own readers re-read on the tokens this moved; this seam is for
   * a consumer that is not drawn by the window and cannot read those tokens — the
   * embedded page, which is told to re-read over the bridge
   * (`../embed/host.ts`).
   */
  onInvalidated(listener: (event: DashboardEvent) => void): () => void;
  /**
   * Subscribes to the host's event-connection values, one per edge.
   *
   * `connected()` reports the last value; a page that draws its own connection
   * state needs the edges instead, since the value it already read is not a
   * change it can notice.
   */
  onConnected(listener: (connected: boolean) => void): () => void;
  /**
   * Subscribes to the connection reading the host services give outside the
   * event stream (the setup seed, refreshed by `Servers.Changed`).
   *
   * The page draws the connection from values, not edges: a server that
   * finished starting before the stream reported anything changes this reading
   * alone, and without it the page would stay on "Connecting…".
   */
  onConnectionReading(listener: (connected: boolean) => void): () => void;
  /**
   * Subscribes to a switch to another server, after the epoch moved.
   *
   * The connection never drops for it, so this is the only report the embedded
   * dashboards get: each one asks its page to run the refetch it does after a
   * reconnect, or it would keep the old server's data.
   */
  onServerSwitch(listener: () => void): () => void;
  /**
   * Subscribes to the server's `plugin.updated` events.
   *
   * A plugin reload raises no connection edge, so this is the only signal that
   * says the plugin's RPC may answer again: the embedded dashboard retries on
   * it, and the data layer re-reads.
   */
  onPluginUpdated(listener: () => void): () => void;
  /**
   * The event connection as the host last reported it, or nothing before the
   * first value: the panel's topbar names the transport in those two states
   * (`74e8fcfd:src/native/panel.tsx:195-196`), and this is the same reading
   * `lifecycle` keeps for its own edges (see `lifecycle.ts`).
   */
  connected(): boolean | undefined;
  /**
   * The reconnect generation (`./lifecycle.ts`): the panel's reconnect-epoch
   * stale rule reads it, as 1.4.0's shell did
   * (`74e8fcfd:src/native/panel-state.ts:235-240`, `:260-261`).
   */
  reconnectEpoch(): number;
  /** Re-reads everything once, on the user's behalf; no timer is involved. */
  retry(): void;
  dispose(): void;
}

export interface GuiDataOptions {
  /**
   * Asks the window to draw again. The setup passes the surface's `fire`, so a
   * token that moved reaches the memos that version on it: an invalidation and
   * a completed re-read are the two moments nothing else would draw.
   *
   * Absent in a test that drives the layer alone; then nothing is asked for.
   */
  readonly redraw?: () => void;
}

export function createGuiData(ctx: WindowContext, options: GuiDataOptions = {}): GuiData {
  const server = ctx.GetService("Server");
  const tokens = createDataTokens();
  const epoch = createServerEpoch();

  // The routed session, for the window and for the observer. A host that does
  // not expose `Sessions` leaves the window with no routed session; nothing is
  // inferred in its place.
  let sessions: SessionsService | undefined;
  try {
    sessions = ctx.GetService("Sessions");
  } catch {
    sessions = undefined;
  }

  // The server list, for one reading only: whether the server the window works
  // with is ready. It is guarded like `Sessions` because a host may not expose
  // it, and its absence costs the connection's initial value, never a function.
  let servers: ServersService | undefined;
  try {
    servers = ctx.GetService("Servers");
  } catch {
    servers = undefined;
  }

  // The window's active server, from the one service the contract ties it to.
  // `Server` "is the server of the session or draft it shows"
  // (`opencode.d.ts:9855`) and a session's `serverId` is "the key of the server
  // that owns it" (`opencode.d.ts:6049`), so the routed session's key is the
  // contract's own answer. `Servers` is read above for the connection's initial
  // value, but its `Changed` "fires when the list or a server's state changes"
  // (`opencode.d.ts:9907`) — not when the route moves — so it is no switch
  // detector.
  const routedServer: RoutedServerSource | undefined =
    sessions === undefined
      ? undefined
      : {
          Current() {
            const routed = sessions === undefined ? null : sessions.Routed();
            return routed === null || routed === undefined ? undefined : routed.serverId;
          },
          RoutedChanged: sessions.RoutedChanged,
          Changed: sessions.Changed,
        };

  // The presenter chooses a surface per event from this one value.
  let focused = false;
  let focusConnection: Connection | undefined;
  try {
    focusConnection = ctx.FocusChanged.Connect((inFront: boolean) => {
      focused = inFront;
    });
  } catch {
    // A host that withdraws the signal leaves the window counted as background,
    // which is what the host's own notification service assumes.
  }

  const reads = createDashboardReads((rpcId, method, input, options) =>
    server.RpcAsync(rpcId, method, input, options),
  );
  // The window's cache observer. Its clock is the host's (`System.Now`), its
  // timers are the host's, and its history read goes through the one read seam
  // above, so nothing in the runtime reaches a global.
  const cacheObserver = createWindowCacheObserver({
    get: (path) => server.RequestAsync("GET", path),
    reads,
    sessions,
    system: ctx.GetService("System"),
  });
  // The routed session, and the interest that keeps the observer watching it:
  // the window must raise a mismatch while every panel and page is closed.
  const session = createWindowSession({ sessions, reads, observer: cacheObserver.runtime });
  // The layer presents what the runtime raises, and asks the session module
  // which session and which toast policy apply. Neither answers by comparing
  // anything: the runtime is the only place a mismatch is decided.
  const notifications = createNotificationLayer({
    host: windowNotificationHost(ctx.GetService("Toast"), ctx.GetService("Notifications")),
    focused: () => focused,
    currentSession: () => session.currentSession(),
    modelChangeToastEnabled: () => session.toastEnabled(),
    source: cacheObserver.runtime,
  });
  const viewers = createScopedViewers({ read: reads });
  const observations = new Set<(event: CacheObservation) => void>();
  const invalidations = new Set<(event: DashboardEvent) => void>();
  const pump = startDataEvents({
    source: server,
    tokens,
    onInvalidated: (event) => {
      // A successful write raises this topic; the policy a toast obeys may
      // have changed with it.
      if (event.topic === "settings.changed") void session.refreshSetting();
      // The token this event bumped is read from inside a render, so nothing
      // would ask for one: the invalidation asks for its own frame.
      options.redraw?.();
      for (const listener of [...invalidations]) {
        try {
          listener(event);
        } catch {
          // One invalidation listener never drops the others, or this drain.
        }
      }
    },
    onQuotaNotification: (payload) => {
      notifications.quota(payload);
    },
    onCacheObserver: (event) => {
      // One delivery into the runtime, then to whoever else asked for the raw
      // observation: the runtime is the pump's only cache-event consumer.
      cacheObserver.deliver(event.event);
      for (const listener of [...observations]) {
        try {
          listener(event);
        } catch {
          // One observation listener never drops the others.
        }
      }
    },
  });
  /**
   * The connection as the host stands right now, for the embed's first frame.
   *
   * `Server.Connected` cannot be read synchronously, so a window that opens
   * while it is already true would report nothing until it dropped. The two
   * readings the contract offers are combined: `Server.IsLive()` says the
   * window works with a live server rather than an offline fixture, and the
   * current entry of `Servers.List()` says whether that server is ready. A host
   * that cannot answer either leaves it to the stream's first edge.
   */
  function currentConnection(): boolean | undefined {
    // Both readings are needed to claim a connection: a live server may still
    // be starting, and a ready entry says nothing on an offline fixture. A host
    // that exposes no list keeps the stream's first edge as its only answer.
    if (servers === undefined) return undefined;
    try {
      const live = server.IsLive();
      const current = servers.List().find((entry) => entry.current);
      if (current === undefined) return undefined;
      return live && current.state === "ready";
    } catch {
      return undefined;
    }
  }

  const lifecycle = startDataLifecycle({
    connection: pump,
    tokens,
    notifications,
    viewers,
    epoch,
    // A reconnect or a switch may have missed the settings event that carried a
    // new policy, and after a switch it is another server's setting anyway.
    onReread: () => {
      void session.refreshSetting();
    },
    // Every token moved, so the frame that reads them has to be asked for once
    // the re-read is over.
    onRedraw: () => options.redraw?.(),
    server: routedServer,
    currentConnection,
    serverChanged: servers?.Changed,
  });
  // The runtime follows the same connection edges `lifecycle` acts on: one gap
  // per drop, one recovery, and a reconnect that re-seeds its model baselines.
  lifecycle.onConnection((connected) => {
    cacheObserver.connectionChanged(connected);
    // The connection is read from inside a render — the panel's topbar names
    // the two states it can be in before it is live
    // (`74e8fcfd:src/native/panel.tsx:195-196`) — so the edge is the only thing
    // that asks for the frame drawing it. A baseline asks once too: the first
    // value replaces `"Connecting…"` with whatever it landed on.
    options.redraw?.();
  });
  // A window that opens on a running server already has its connection, so the
  // stream's first report repeats the setup reading and is no edge. The runtime
  // reads no history, no child list and no model baseline before it is live, so
  // the reading has to reach it too. Only a live one: a `false` reading would
  // mark a gap for a drop that never happened.
  const followReading = (connected: boolean | undefined): void => {
    if (connected === true) cacheObserver.connectionChanged(true);
  };
  followReading(lifecycle.connected());
  lifecycle.onConnectionReading(followReading);
  lifecycle.onReconnect(() => cacheObserver.reconnected());
  // A plugin reload disposes the plugin's RPC registrations before loading them
  // again, so reads fail with `rpc.unavailable` while the event connection
  // stays up: `Server.Connected` reports no edge at all. The server's own
  // `plugin.updated` is the one signal it raises, and a re-read after it is
  // what recovers the window without a click.
  pump.onPluginUpdated(() => {
    lifecycle.retry();
  });

  // One acquisition for the window: the viewers are window-level state, never
  // acquired per mount or per event.
  viewers.acquire();

  return {
    tokens,
    epoch,
    reads,
    viewers,
    sessions,
    cacheObserver,
    onCacheObserver(listener) {
      observations.add(listener);
      return () => {
        observations.delete(listener);
      };
    },
    onInvalidated(listener) {
      invalidations.add(listener);
      return () => {
        invalidations.delete(listener);
      };
    },
    onConnected(listener) {
      return pump.onConnected(listener);
    },
    onConnectionReading(listener) {
      return lifecycle.onConnectionReading(listener);
    },
    onServerSwitch(listener) {
      return lifecycle.onServerSwitch(listener);
    },
    onPluginUpdated(listener) {
      return pump.onPluginUpdated(listener);
    },
    retry: () => {
      lifecycle.retry();
    },
    connected: () => lifecycle.connected(),
    reconnectEpoch: () => lifecycle.reconnectEpoch(),
    dispose: () => {
      lifecycle.dispose();
      cacheObserver.dispose();
      pump.dispose();
      viewers.stop();
      notifications.stop();
      session.dispose();
      observations.clear();
      invalidations.clear();
      const connection = focusConnection;
      focusConnection = undefined;
      try {
        connection?.Disconnect();
      } catch {
        // Disconnecting a dead connection is not an error.
      }
    },
  };
}
