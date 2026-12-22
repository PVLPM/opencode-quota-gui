import { describe, expect, it, vi } from "vitest";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import { type SessionEdge, startDataLifecycle } from "../src/psychoscript/data/lifecycle.js";
import { createDataTokens, DATA_READ_TOPICS } from "../src/psychoscript/data/tokens.js";
import { createSignalHarness } from "./helpers/psychoscript-signals.js";

/**
 * What a reconnection and a server switch do to the window's data.
 *
 * `Server.Connected` cannot be read synchronously, so the state machine starts
 * unknown: the first value is a baseline, and only a false-to-true transition
 * re-reads. The exception is a scope that already failed before that baseline —
 * the setup's acquisition lost while the server was starting — because no later
 * edge would recover it. The edges here are handed to the lifecycle the way the
 * pump hands them, one call at a time.
 *
 * A switch is read from the route, not from the event connection: the routed
 * session's `serverId` is re-read on `Sessions.RoutedChanged` and
 * `Sessions.Changed` (`opencode.d.ts:9826-9829`), and only a changed key acts.
 * The `Servers` service is never asked for — its `Changed` fires on the list or
 * a server's state (`opencode.d.ts:9907`), not on the route, and its capability
 * (`opencode.d.ts:316`) is not declared — so a test that handed the layer one
 * would be testing a detector the shipped window cannot install.
 */

function createRig(
  anyFailed: () => boolean = () => false,
  options: {
    readonly currentConnection?: () => boolean | undefined;
    readonly serverChanged?: SessionEdge;
  } = {},
) {
  const tokens = createDataTokens();
  const epoch = createServerEpoch();
  const reset = vi.fn();
  const reacquire = vi.fn();
  const failed = vi.fn(anyFailed);
  const onReread = vi.fn();
  let emit: ((connected: boolean) => void) | undefined;

  const lifecycle = startDataLifecycle({
    connection: {
      onConnected: (listener) => {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
    },
    tokens,
    notifications: { reset },
    viewers: { reacquire, failed },
    epoch,
    onReread,
    ...(options.currentConnection === undefined
      ? {}
      : { currentConnection: options.currentConnection }),
    ...(options.serverChanged === undefined ? {} : { serverChanged: options.serverChanged }),
  });

  return {
    tokens,
    epoch,
    reset,
    reacquire,
    failed,
    onReread,
    lifecycle,
    connected: (value: boolean) => emit?.(value),
    listening: () => emit !== undefined,
    counts: () => DATA_READ_TOPICS.map((topic) => tokens.count(topic)),
  };
}

/** The routed session's server, as the host's session signals report it. */
function createRoute(start: string | null) {
  const changed = createSignalHarness<[]>();
  const routedChanged = createSignalHarness<[]>();
  let server: string | null = start;
  return {
    changed,
    routedChanged,
    source: {
      Current: () => server,
      RoutedChanged: routedChanged.signal,
      Changed: changed.signal,
    },
    /** The window now shows a session on another server. */
    moveTo(next: string | null) {
      server = next;
    },
    /** Nothing is routed any more: the reading carries no key to compare. */
    listeners: () => changed.listeners() + routedChanged.listeners(),
  };
}

describe("the data lifecycle", () => {
  it("takes the first connection value as a baseline instead of a recovery", () => {
    const rig = createRig();
    rig.connected(true);
    expect(rig.counts()).toEqual([0, 0, 0, 0, 0, 0]);
    expect(rig.reset).not.toHaveBeenCalled();
    expect(rig.reacquire).not.toHaveBeenCalled();
  });

  it("seeds the connection reading before the stream reports a value", () => {
    const rig = createRig(() => false, { currentConnection: () => true });
    const edges = vi.fn();
    rig.lifecycle.onConnection(edges);

    // The window opens while the server is live: the reading is already true,
    // so the panel does not draw "Connecting…" for a connection that exists.
    expect(rig.lifecycle.connected()).toBe(true);
    // A reading is not an edge: no gap, no re-read, no listener call.
    expect(edges).not.toHaveBeenCalled();
    expect(rig.counts()).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("reports a seed refresh as a reading, not as an edge", () => {
    let current: boolean | undefined = false;
    const serverChanged = createSignalHarness<[]>();
    const rig = createRig(() => false, {
      currentConnection: () => current,
      serverChanged: serverChanged.signal,
    });
    const edges: boolean[] = [];
    const readings: boolean[] = [];
    rig.lifecycle.onConnection((connected) => edges.push(connected));
    rig.lifecycle.onConnectionReading((connected) => readings.push(connected));

    // The server finishes starting before the event stream reports anything:
    // a page drawing the connection must be told, or it stays on
    // "Connecting…", but no gap or re-read follows from a reading.
    current = true;
    serverChanged.emit();

    expect(readings).toEqual([true]);
    expect(edges).toEqual([]);
    expect(rig.lifecycle.connected()).toBe(true);
    expect(rig.counts()).toEqual([0, 0, 0, 0, 0, 0]);

    rig.lifecycle.dispose();
    current = false;
    serverChanged.emit();
    expect(readings).toEqual([true]);
  });

  it("refreshes the seed on the server list's edge until the stream reports", () => {
    let current: boolean | undefined = false;
    const serverChanged = createSignalHarness<[]>();
    const rig = createRig(() => false, {
      currentConnection: () => current,
      serverChanged: serverChanged.signal,
    });
    const edges: boolean[] = [];
    rig.lifecycle.onConnection((connected) => edges.push(connected));

    // The server was still starting when the window opened.
    expect(rig.lifecycle.connected()).toBe(false);
    current = true;
    serverChanged.emit();
    expect(rig.lifecycle.connected()).toBe(true);
    // Still a reading: no edge is announced for it.
    expect(edges).toEqual([]);

    // Once the stream reports, it is the truth: the list cannot overwrite it.
    rig.connected(false);
    expect(edges).toEqual([false]);
    current = true;
    serverChanged.emit();
    expect(rig.lifecycle.connected()).toBe(false);
    expect(edges).toEqual([false]);
  });

  it("retries the viewers when a scope failed before the first connection value", () => {
    const rig = createRig(() => true);
    rig.connected(true);

    // The setup's own acquisition lost while the server was starting. This
    // first `true` is both the baseline and the only edge, so it re-reads
    // instead of leaving both scopes failed for the window's whole life.
    expect(rig.counts()).toEqual([1, 1, 1, 1, 1, 1]);
    expect(rig.reacquire).toHaveBeenCalledTimes(1);
    expect(rig.failed).toHaveBeenCalled();
    // The toast policy is re-read with it: it is the same server's, but the
    // window may have missed the settings event that changed it.
    expect(rig.onReread).toHaveBeenCalledTimes(1);

    // It is a retry, not a reconnection: delivered identities stay known.
    expect(rig.reset).not.toHaveBeenCalled();
  });

  it("acts on a false-to-true transition only", () => {
    const rig = createRig();
    rig.connected(false);
    expect(rig.counts()).toEqual([0, 0, 0, 0, 0, 0]);
    expect(rig.reacquire).not.toHaveBeenCalled();

    rig.connected(true);
    // Every token, once: events are live-only, so everything is re-read.
    expect(rig.counts()).toEqual([1, 1, 1, 1, 1, 1]);
    expect(rig.reset).toHaveBeenCalledTimes(1);
    expect(rig.reacquire).toHaveBeenCalledTimes(1);
    expect(rig.onReread).toHaveBeenCalledTimes(1);

    // A repeated true is not another recovery.
    rig.connected(true);
    expect(rig.counts()).toEqual([1, 1, 1, 1, 1, 1]);
    expect(rig.reset).toHaveBeenCalledTimes(1);

    // The next gap is.
    rig.connected(false);
    rig.connected(true);
    expect(rig.counts()).toEqual([2, 2, 2, 2, 2, 2]);
    expect(rig.reset).toHaveBeenCalledTimes(2);
    expect(rig.reacquire).toHaveBeenCalledTimes(2);
    expect(rig.onReread).toHaveBeenCalledTimes(2);
  });

  it("reports exactly one gap and one recovery per drop, and no edge for a repeat", () => {
    const rig = createRig();
    const edges: boolean[] = [];
    const reconnects = vi.fn();
    rig.lifecycle.onConnection((connected) => edges.push(connected));
    rig.lifecycle.onReconnect(reconnects);

    // The first value is the window's baseline: it is an edge like any other,
    // and not a reconnection.
    rig.connected(true);
    expect(edges).toEqual([true]);
    expect(reconnects).not.toHaveBeenCalled();
    // The reconnect generation is the reading the topbar's stale rule keeps:
    // a baseline does not move it.
    expect(rig.lifecycle.reconnectEpoch()).toBe(0);

    // A drop is one edge even when the host repeats the value, and the recovery
    // is one edge plus one reconnection.
    rig.connected(false);
    rig.connected(false);
    rig.connected(true);
    expect(edges).toEqual([true, false, true]);
    expect(reconnects).toHaveBeenCalledTimes(1);
    expect(rig.lifecycle.reconnectEpoch()).toBe(1);

    // A second drop recovers on its own: nothing is carried over.
    rig.connected(false);
    rig.connected(true);
    expect(edges).toEqual([true, false, true, false, true]);
    expect(reconnects).toHaveBeenCalledTimes(2);
    expect(rig.lifecycle.reconnectEpoch()).toBe(2);

    // A listener that joined late asks again; the layer never replays a value.
    const late = vi.fn();
    rig.lifecycle.onConnection(late);
    expect(late).not.toHaveBeenCalled();
  });

  it("stops reporting connection edges once it is disposed", () => {
    const rig = createRig();
    const edges = vi.fn();
    rig.lifecycle.onConnection(edges);
    rig.connected(false);
    expect(edges).toHaveBeenCalledTimes(1);

    rig.lifecycle.dispose();
    rig.connected(true);
    expect(edges).toHaveBeenCalledTimes(1);
  });

  it("bumps every token when the routed session moves to another server", () => {
    const tokens = createDataTokens();
    const epoch = createServerEpoch();
    const reacquire = vi.fn();
    const reset = vi.fn();
    const onReread = vi.fn();
    const route = createRoute("local");

    const lifecycle = startDataLifecycle({
      connection: { onConnected: () => () => undefined },
      tokens,
      notifications: { reset },
      viewers: { reacquire, failed: () => false },
      epoch,
      onReread,
      server: route.source,
    });

    // The window opened on a server: that reading is the baseline, not a move.
    expect(route.listeners()).toBe(2);
    expect(DATA_READ_TOPICS.map((topic) => tokens.count(topic))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(epoch.current()).toBe(0);

    // The route moves and the event connection never dropped, so no `Connected`
    // edge reports it: the routed session's own key is the only witness.
    route.moveTo("remote-a");
    route.routedChanged.emit();
    expect(DATA_READ_TOPICS.map((topic) => tokens.count(topic))).toEqual([1, 1, 1, 1, 1, 1]);
    expect(reacquire).toHaveBeenCalledTimes(1);
    // The previous server's answers stop being drawable: the epoch moved.
    expect(epoch.current()).toBe(1);
    // The toast policy is another server's setting now, so it is re-read.
    expect(onReread).toHaveBeenCalledTimes(1);
    // Nothing was missed in the stream; it is simply another server's stream.
    expect(reset).not.toHaveBeenCalled();

    // A record change that leaves the key alone is not a switch; the other
    // session edge is enough to ask.
    route.changed.emit();
    expect(reacquire).toHaveBeenCalledTimes(1);
    expect(epoch.current()).toBe(1);

    // Routing to no session at all says nothing about which server answers:
    // the remembered key stands, and the next routed key is compared with it.
    route.moveTo(null);
    route.routedChanged.emit();
    expect(reacquire).toHaveBeenCalledTimes(1);
    route.moveTo("remote-a");
    route.routedChanged.emit();
    expect(reacquire).toHaveBeenCalledTimes(1);

    // And the next real move is another switch.
    route.moveTo("local");
    route.changed.emit();
    expect(reacquire).toHaveBeenCalledTimes(2);
    expect(epoch.current()).toBe(2);
    expect(onReread).toHaveBeenCalledTimes(2);

    // Disposing disconnects the session edges with the connection's.
    lifecycle.dispose();
    expect(route.listeners()).toBe(0);
    route.moveTo("remote-b");
    route.routedChanged.emit();
    expect(reacquire).toHaveBeenCalledTimes(2);

    // A service the host withdrew answers nothing rather than a server: the
    // remembered key stands, and the next edge reads it again.
    const withdrawn = startDataLifecycle({
      connection: { onConnected: () => () => undefined },
      tokens,
      notifications: { reset },
      viewers: { reacquire, failed: () => false },
      epoch,
      server: {
        Current: () => {
          throw new Error("host withdrew the service");
        },
        RoutedChanged: route.routedChanged.signal,
        Changed: route.changed.signal,
      },
    });
    expect(route.listeners()).toBe(2);
    route.moveTo("remote-c");
    route.routedChanged.emit();
    expect(reacquire).toHaveBeenCalledTimes(2);
    withdrawn.dispose();
    expect(route.listeners()).toBe(0);
  });

  it("reports a server switch only after the epoch moved, and only for a new server", () => {
    const route = createRoute("local");
    const epoch = createServerEpoch();
    const lifecycle = startDataLifecycle({
      connection: { onConnected: () => () => undefined },
      tokens: createDataTokens(),
      notifications: { reset: () => undefined },
      viewers: { reacquire: () => undefined, failed: () => false },
      epoch,
      server: route.source,
    });
    const seen: number[] = [];
    lifecycle.onServerSwitch(() => {
      seen.push(epoch.current());
    });

    // The same server's record change is no switch.
    route.changed.emit();
    expect(seen).toEqual([]);

    route.moveTo("remote-a");
    route.routedChanged.emit();
    // The listener runs when the epoch has already moved: its re-reads are the
    // new server's.
    expect(seen).toEqual([1]);

    lifecycle.dispose();
  });

  it("re-reads on an explicit retry without forgetting notification identities", () => {
    const rig = createRig();
    rig.connected(true);
    rig.connected(false);
    rig.connected(true);
    expect(rig.reacquire).toHaveBeenCalledTimes(1);

    rig.lifecycle.retry();
    expect(rig.counts()).toEqual([2, 2, 2, 2, 2, 2]);
    expect(rig.reacquire).toHaveBeenCalledTimes(2);
    // A retry is the same server's re-read, not a switch.
    expect(rig.epoch.current()).toBe(0);
    // A retry is a read, not a new connection: the delivered ids stay known.
    expect(rig.reset).toHaveBeenCalledTimes(1);
  });

  it("stops listening once it is disposed", () => {
    const rig = createRig();
    rig.connected(true);
    rig.lifecycle.dispose();
    expect(rig.listening()).toBe(false);

    rig.connected(false);
    rig.connected(true);
    expect(rig.counts()).toEqual([0, 0, 0, 0, 0, 0]);

    // A late retry after disposal does nothing either.
    rig.lifecycle.retry();
    expect(rig.counts()).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("recovers even when a notification memory reset fails", () => {
    const tokens = createDataTokens();
    const reacquire = vi.fn();
    let emit: ((connected: boolean) => void) | undefined;
    startDataLifecycle({
      connection: {
        onConnected: (listener) => {
          emit = listener;
          return () => undefined;
        },
      },
      tokens,
      notifications: {
        reset: () => {
          throw new Error("host withdrew");
        },
      },
      viewers: { reacquire, failed: () => false },
      epoch: createServerEpoch(),
    });

    emit?.(false);
    emit?.(true);
    expect(DATA_READ_TOPICS.map((topic) => tokens.count(topic))).toEqual([1, 1, 1, 1, 1, 1]);
    expect(reacquire).toHaveBeenCalledTimes(1);
  });

  it("switches even when a step of the re-read fails", () => {
    const epoch = createServerEpoch();
    const onReread = vi.fn();
    const route = createRoute("local");
    startDataLifecycle({
      connection: { onConnected: () => () => undefined },
      tokens: {
        bumpAll: () => {
          throw new Error("the token store is gone");
        },
      },
      notifications: { reset: () => undefined },
      viewers: {
        reacquire: () => {
          throw new Error("the viewer layer is gone");
        },
        failed: () => false,
      },
      epoch,
      onReread,
      server: route.source,
    });

    route.moveTo("remote-a");
    route.routedChanged.emit();
    // The epoch and the policy still move: one failing step does not stop the
    // rest of the switch, and the answers of the old server stop drawing.
    expect(epoch.current()).toBe(1);
    expect(onReread).toHaveBeenCalledTimes(1);
  });
});
