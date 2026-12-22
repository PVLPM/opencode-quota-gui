/**
 * What a reconnection or a server switch means for the window's data.
 *
 * Server events are live-only: nothing is replayed, and an event raised while
 * the window was disconnected is gone. So a reconnection is not a hint to
 * refetch a few things — every read token is bumped, the notification memories
 * are cleared, and the scoped viewers are acquired again. A bumped token is
 * read only from inside a render, so the re-read also asks the window for one
 * frame at its end (`onRedraw`); without that the strip and the panel keep the
 * answers they held before the gap.
 *
 * A server switch is the other way the window ends up holding another server's
 * data, and the window is not told about it by `Server.Connected`: that signal
 * says whether the event connection is up, not which server it reached, so a
 * host that routes the window to a session on another server produces no edge
 * at all. The contract puts the answer on the route instead: `Server` "is the
 * server of the session or draft it shows" (`opencode.d.ts:9855`), and a
 * session's `serverId` is "the key of the server that owns it"
 * (`opencode.d.ts:6049`). So the layer reads the routed session's key
 * (`Sessions.Routed()`, `opencode.d.ts:9822-9823`) and re-evaluates it on both of the
 * host's session edges: `RoutedChanged` "fires as this window routes another
 * session, or none" (`opencode.d.ts:9828-9829`) and `Changed` "fires with a session
 * after it changes" (`opencode.d.ts:9826-9827`).
 *
 * The `Servers` service is read for one thing only: the connection's initial
 * value, combined with `Server.IsLive()`, because `Server.Connected` cannot be
 * read synchronously and a window that opens while it is already true would
 * otherwise hear nothing. That lookup is guarded: the manifest has a capability
 * for exactly that service, `servers` (`opencode.d.ts:316`), which this plugin
 * does not declare, so the host may refuse it and the seed must cost only the
 * initial value, never a function. It is no switch detector either: its
 * `Changed` "fires when the list or a server's state changes"
 * (`opencode.d.ts:9907`), not when the route moves.
 *
 * A different key does the work a reconnection does — every token is bumped, the
 * scoped viewers are acquired again and the toast policy is re-read — plus one
 * thing a reconnection does not need: the server epoch moves (§`epoch.ts`), so a
 * read started for the old server can never draw under the new one. The
 * notification memories are left alone there, because a switch is not a gap in
 * the stream: nothing was missed, the stream is simply another server's.
 *
 * The transition state starts unknown because the signal cannot be read
 * synchronously and the window may open while it is already true. Only a
 * false-to-true transition acts: a repeated `true` is not a recovery, and the
 * first value the window ever sees is a baseline, not a gap — the setup's own
 * acquisition is already in flight for it. The routed server is read the same
 * way: the first key that lands says which server the window opened on, and only
 * a change from it is a switch. A window with nothing routed has no key to
 * compare — `Routed()` answers `null` (`opencode.d.ts:9822-9823`) — so the reading is
 * skipped and the remembered key stands until a session is routed again.
 *
 * The baseline has one exception. A window that opened while the server was
 * still starting can lose its first acquisition, and then the first `true` is
 * both the baseline and the only edge there will be: taken as a no-op, the
 * scopes would stay failed for the window's whole life. So a baseline that
 * arrives while a scope is `failed` runs the retry path instead of doing
 * nothing.
 *
 * There is no timer and no polling here. A failure stays a failure until the
 * next transition, the next switch, or an explicit `retry`.
 */

import type { ServerEpoch } from "./epoch.js";
import type { DataEventPump } from "./events.js";
import type { DataTokens } from "./tokens.js";
import type { ScopedViewers } from "./watch.js";

/**
 * The server the window works with now, as the host reports it.
 *
 * `Current` is the routed session's `serverId` — the contract's own answer to
 * "the server of the session or draft it shows" (`opencode.d.ts:9855`) — or
 * nothing when no session is routed. There is no dedicated "the active server
 * moved" signal, so the two session signals are read together: the key when one
 * fires, compared with the one the layer remembers.
 */
export interface RoutedServerSource {
  /** The routed session's server key; `null | undefined` when nothing is routed. */
  Current(): string | null | undefined;
  /** Fires as this window routes another session, or none (`opencode.d.ts:9828-9829`). */
  readonly RoutedChanged: SessionEdge;
  /** Fires with a session after it changes (`opencode.d.ts:9826-9827`). */
  readonly Changed: SessionEdge;
}

/**
 * The one member of a host signal this module uses.
 *
 * A host signal carries the session it fired with, and the layer never reads it:
 * the routed server comes from `Current()`, so the edge only says "ask again".
 * Narrowing the type to `Connect` is what lets `Sessions.RoutedChanged`, whose
 * `Wait` resolves a session, stand in for it.
 */
export interface SessionEdge {
  Connect(listener: () => void): Connection;
}

export interface DataLifecycleOptions {
  /** The pump's forwarded `Server.Connected` edges. */
  readonly connection: Pick<DataEventPump, "onConnected">;
  readonly tokens: Pick<DataTokens, "bumpAll">;
  /** The layer that remembers delivered notification identities. */
  readonly notifications: { reset(): void };
  readonly viewers: Pick<ScopedViewers, "reacquire" | "failed">;
  /** The server generation a read belongs to; only a switch bumps it. */
  readonly epoch: Pick<ServerEpoch, "bump">;
  /**
   * Runs after every re-read this module starts, for the reads that are not
   * tokens: the toast policy is one, so the server whose settings decide it is
   * the one that just went away or came back.
   */
  readonly onReread?: () => void;
  /**
   * Asks the window for a frame once a re-read is over. Every token moved, and
   * a token is read from inside a render, so without this the strip and the
   * panel would keep the answers they had before the reconnect until the user
   * pressed something.
   */
  readonly onRedraw?: () => void;
  /** The routed session's server; absent on a host that exposes no `Sessions`. */
  readonly server?: RoutedServerSource;
  /**
   * The connection as the host stands right now, read once at setup and again on
   * `serverChanged` until the event stream reports its first value.
   *
   * `Server.Connected` is a signal: it cannot be read synchronously, and a
   * window that opens while it is already true would otherwise hear nothing
   * until it dropped. The entry derives this from `Server.IsLive()` and the
   * current `Servers.List()` entry, and answers nothing when the host cannot say.
   * It is a reading only: it seeds `connected()` and never fires a listener, so
   * no gap is announced for a drop that never happened.
   */
  readonly currentConnection?: () => boolean | undefined;
  /**
   * The server list's edge (`Servers.Changed`), for the seed above to be read
   * again: a server finishing its start is a change no stream event reports.
   * It is only asked while the stream has not reported a value yet.
   */
  readonly serverChanged?: SessionEdge;
}

export interface DataLifecycle {
  /** Re-reads everything and re-acquires the viewers once, on the user's behalf. */
  retry(): void;
  /**
   * Reports each event-connection transition once: the first value the window
   * sees, then every change. A repeated value is not an edge, so a gap is
   * announced exactly once and a recovery exactly once per drop.
   */
  onConnection(listener: (connected: boolean) => void): () => void;
  /**
   * Reports a change of the connection reading that came from the host's
   * services rather than from the event stream (the setup seed, refreshed by
   * `Servers.Changed`), and nothing else.
   *
   * It exists for a consumer that draws the value elsewhere and would
   * otherwise stay on "Connecting…" when the server finishes starting before
   * the stream reports anything: the edge listeners above are deliberately
   * not fired for a reading.
   */
  onConnectionReading(listener: (connected: boolean) => void): () => void;
  /** Reports a false-to-true edge: one per drop that recovered. */
  onReconnect(listener: () => void): () => void;
  /**
   * Reports a switch to another server, once the server epoch has moved.
   *
   * It is not a connection edge: the event stream stays up across a switch, so
   * a consumer that keeps its own copy of the old server's answers is told
   * here and only here.
   */
  onServerSwitch(listener: () => void): () => void;
  /**
   * The last value the host reported, or nothing before the first one.
   *
   * It is the reading `onConnection` announces, kept for a caller that draws
   * the connection rather than acting on its edges: the panel's topbar names
   * the transport's own state while it is not live
   * (`74e8fcfd:src/native/panel.tsx:195-196`). v1.4.0's connection had four
   * names (`74e8fcfd:src/native/dashboard-client.ts:55`) and opened on
   * `"connecting"` (`:201`); the two that outlive a window's first frames are
   * the host's edges, and `"closed"` is only ever set as the half is disposed
   * (`:578-588`). So `undefined` is that `"connecting"` — no value has arrived
   * yet — `true` is `"live"`, and `false` is `"reconnecting"`.
   */
  connected(): boolean | undefined;
  /**
   * The reconnect generation: it starts at 0 and moves once per recovered drop,
   * the edge 1.4.0's `reconnectEpoch` counted (`74e8fcfd:src/native/panel-state.ts:235-240`).
   * A read that settles under an older generation leaves the payload marked
   * stale until a read started after the reconnect lands.
   */
  reconnectEpoch(): number;
  dispose(): void;
}

export function startDataLifecycle(options: DataLifecycleOptions): DataLifecycle {
  let previous: boolean | undefined;
  /** Whether the event stream itself has reported a value: after that it is the truth. */
  let reported = false;
  /** The remembered routed server; `undefined` until a reading has landed. */
  let routedServer: string | undefined;
  /** Recovered drops so far; only a false-to-true edge moves it. */
  let reconnects = 0;
  const connectionListeners = new Set<(connected: boolean) => void>();
  const readingListeners = new Set<(connected: boolean) => void>();
  const reconnectListeners = new Set<() => void>();
  const serverSwitchListeners = new Set<() => void>();
  const seedConnections: Connection[] = [];
  let disposed = false;

  function reread(): void {
    try {
      options.tokens.bumpAll();
    } catch {
      // A failing bump leaves the other recovery steps to run.
    }
    try {
      options.viewers.reacquire();
    } catch {
      // A failed re-acquisition stays visible through the viewer's own state.
    }
    try {
      options.onReread?.();
    } catch {
      // A policy that cannot be re-read keeps the value it has.
    }
    // Last, because a frame reads the tokens this re-read just moved: asking
    // for it before the bumps would draw the previous server's answers.
    try {
      options.onRedraw?.();
    } catch {
      // A redraw the window has gone away from is not a failed recovery.
    }
  }

  /**
   * Another server answers from now on.
   *
   * The epoch moves before the tokens do, because every read that is already in
   * flight is the old server's: bumped first, its settle finds a different
   * epoch and draws nothing.
   *
   * The switch is also the one change no connection edge reports: the event
   * stream never dropped, so a consumer that holds its own copy of the old
   * server's data (the embedded page) hears about it only here, after the bump.
   */
  function switchServer(): void {
    try {
      options.epoch.bump();
    } catch {
      // A bump that cannot run leaves the tokens as the only invalidation.
    }
    reread();
    for (const listener of [...serverSwitchListeners]) {
      try {
        listener();
      } catch {
        // One consumer never stops the others.
      }
    }
  }

  /** Reads the routed server, and re-reads everything when it is another one. */
  function noteServer(): void {
    const server = options.server;
    if (server === undefined) return;
    let current: string | null | undefined;
    try {
      current = server.Current();
    } catch {
      // A withdrawn service answers nothing; the next edge reads it again.
      return;
    }
    // Nothing routed: no key to compare, so the remembered one stands.
    if (current === null || current === undefined) return;
    const before = routedServer;
    routedServer = current;
    if (before === undefined || before === current) return;
    switchServer();
  }

  /** Whether a scope already lost its hold: the baseline is then a retry. */
  function hasFailure(): boolean {
    try {
      return options.viewers.failed();
    } catch {
      return false;
    }
  }

  // The routed server's key is read once as the baseline, and again on every
  // session edge: a switch the event connection never reported is the one case
  // no other observer would catch.
  const serverConnections: Connection[] = [];
  if (options.server !== undefined) {
    const server = options.server;
    noteServer();
    for (const signal of [server.RoutedChanged, server.Changed]) {
      try {
        serverConnections.push(
          signal.Connect(() => {
            if (disposed) return;
            noteServer();
          }),
        );
      } catch {
        // A signal the host withdrew leaves the baseline in place: the window
        // reads the server it opened on and stays on it until the next retry.
      }
    }
  }

  /**
   * The connection the host stands in right now, as a reading.
   *
   * It fills `connected()` before the stream's first value, and never fires a
   * listener: the value is a baseline, and a `false` baseline would otherwise
   * announce a gap that never happened (the cache observer would mark every
   * watched session as gapped at startup). Once the stream reports, it is the
   * truth and this is not read again.
   */
  function seedConnection(): void {
    if (disposed || reported) return;
    let current: boolean | undefined;
    try {
      current = options.currentConnection?.();
    } catch {
      current = undefined;
    }
    if (current === undefined || current === previous) return;
    previous = current;
    // Only the consumers that draw the value are told: the edge listeners
    // above must keep their once-per-change contract, and a reading is not an
    // edge (a `false` one would announce a gap that never happened).
    for (const listener of [...readingListeners]) {
      try {
        listener(current);
      } catch {
        // A consumer that cannot draw the reading does not stop the others.
      }
    }
  }

  seedConnection();
  if (options.serverChanged !== undefined) {
    try {
      seedConnections.push(options.serverChanged.Connect(seedConnection));
    } catch {
      // A signal the host withdrew leaves the seed it read.
    }
  }

  const release = options.connection.onConnected((connected) => {
    if (disposed) return;
    reported = true;
    const before = previous;
    previous = connected;
    // One notification per edge, for every consumer that follows the connection
    // itself. A host that repeats a value is not a new gap, and the first value
    // is a baseline the window reports like any other edge — the consumers that
    // cannot act on a baseline say so themselves (`cache-observer.ts` only acts
    // on a `live` after a drop, exactly like the re-read below).
    if (before === undefined || before !== connected) {
      for (const listener of [...connectionListeners]) {
        try {
          listener(connected);
        } catch {
          // A connection consumer cannot stop the recovery steps.
        }
      }
      if (connected && before === false) {
        // The reconnect generation moves before the re-read, so a read that
        // settles under it is the first one that can clear the stale mark
        // (`74e8fcfd:src/native/panel-state.ts:235-240`).
        reconnects += 1;
        for (const listener of [...reconnectListeners]) {
          try {
            listener();
          } catch {
            // A reconnection consumer cannot stop the re-read below.
          }
        }
      }
    }
    if (connected !== true) return;
    if (before === undefined) {
      // A baseline, unless the setup's own acquisition already lost while the
      // server was starting: no other edge follows to recover it.
      if (hasFailure()) reread();
      return;
    }
    if (before !== false) return;
    reread();
    try {
      options.notifications.reset();
    } catch {
      // A failure mode that keeps a delivered id is better than a dead window.
    }
  });

  return {
    retry() {
      if (disposed) return;
      reread();
    },

    onConnection(listener) {
      if (disposed) return () => undefined;
      connectionListeners.add(listener);
      // Not replayed: the first value the host sends is the window's baseline,
      // and a consumer that joins before it asks again for the same reason.
      return () => {
        connectionListeners.delete(listener);
      };
    },

    onReconnect(listener) {
      if (disposed) return () => undefined;
      reconnectListeners.add(listener);
      return () => {
        reconnectListeners.delete(listener);
      };
    },

    onConnectionReading(listener) {
      if (disposed) return () => undefined;
      readingListeners.add(listener);
      return () => {
        readingListeners.delete(listener);
      };
    },

    onServerSwitch(listener) {
      if (disposed) return () => undefined;
      serverSwitchListeners.add(listener);
      return () => {
        serverSwitchListeners.delete(listener);
      };
    },

    // The same value the listeners above are told, read back: a render that
    // draws the connection asks once per frame instead of keeping a listener
    // of its own, which is what keeps a render free of side effects.
    connected: () => previous,

    reconnectEpoch: () => reconnects,

    dispose() {
      if (disposed) return;
      disposed = true;
      connectionListeners.clear();
      readingListeners.clear();
      reconnectListeners.clear();
      serverSwitchListeners.clear();
      try {
        release();
      } catch {
        // The pump may already be disposed.
      }
      for (const connection of serverConnections) {
        try {
          connection.Disconnect();
        } catch {
          // The host may already have dropped the signal.
        }
      }
      serverConnections.length = 0;
      for (const connection of seedConnections) {
        try {
          connection.Disconnect();
        } catch {
          // As above: a withdrawn signal disconnects nothing.
        }
      }
      seedConnections.length = 0;
    },
  };
}
