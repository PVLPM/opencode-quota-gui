import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsSnapshot } from "../src/contracts/dashboard.js";
import {
  INVALIDATED_EVENT_TYPE,
  PLUGIN_UPDATED_EVENT_TYPE,
  QUOTA_NOTIFICATION_EVENT_TYPE,
} from "../src/psychoscript/data/events.js";
import { createGuiData } from "../src/psychoscript/data/index.js";
import type { SessionRecord, SessionSource } from "../src/psychoscript/data/session.js";
import { DATA_READ_TOPICS } from "../src/psychoscript/data/tokens.js";
import { createSignalHarness, serverEvent } from "./helpers/psychoscript-signals.js";

/**
 * The window's data layer against a fake host window.
 *
 * This is the one module that binds the layer to host services, so it is the
 * one place where the host's own field names matter: a toast is `Toast.Show`'s
 * `title`/`description`/`variant`, and a system notification is
 * `Notifications.Notify`'s `id`/`title`/`body`. The fake records both, so the
 * mapping and the focus choice are asserted through the real presenter rule
 * instead of a restated one.
 *
 * The host schedules the layer's holds and drains on `task`; the stub below runs
 * a hold at once and records its cancellation, which is what the window's
 * disposal has to reach.
 *
 * The fake host has no `Servers` service, and it records every lookup it was
 * asked for. That is the shipped window's own situation: `Servers` is behind the
 * `servers` capability (`opencode.d.ts:316`), which this manifest does not
 * declare, so a layer that needed it would detect nothing on the host it ships
 * on. A switch is the routed session's `serverId` changing
 * (`opencode.d.ts:6049-6050`), reported on `Sessions.RoutedChanged`
 * (`opencode.d.ts:9828-9829`).
 *
 * The layer takes one callback that production supplies elsewhere: the redraw it
 * asks for when a token moves. A view's `ensure` only runs inside a render, so
 * the layer has to ask for the frame; the surface supplies the callback in
 * `init.ts`, and this file passes a spy so the requests are counted.
 *
 * `WindowContext` belongs to the host's own contract, which this project's test
 * project does not load, so the fake is described by the members the layer
 * reads and asserted through the real entry point.
 */

type GuiContext = Parameters<typeof createGuiData>[0];

interface TaskHost {
  readonly spawned: number;
  readonly cancelled: number[];
}

/** Runs `task.spawn`ed work at once, so a cancellation is observable. */
function stubTaskHost(): TaskHost {
  let spawned = 0;
  const cancelled: number[] = [];
  vi.stubGlobal("task", {
    spawn(callback: () => Promise<void>) {
      spawned += 1;
      const id = spawned;
      void callback();
      return {
        id,
        cancel() {
          cancelled.push(id);
        },
      };
    },
    // The documented abort: `task.cancel(handle)` ends the pending request
    // (`opencode.d.ts:11645-11646`), which the handle's own `cancel` does not.
    cancel(handle: { readonly id: number }) {
      cancelled.push(handle.id);
    },
    defer(callback: () => void) {
      callback();
    },
  });
  return {
    get spawned() {
      return spawned;
    },
    cancelled,
  };
}

/**
 * The window's own host, with the services a mismatch verdict reads.
 *
 * `settings` answers the layer's settings read — as a function, because a
 * switch is tested by another server answering differently — `sessions` stands
 * in for the host's `Sessions` service, and a window built without it is one
 * whose host exposes none, which is the case both the verdict and the switch
 * detector have to survive.
 */
function createWindow(
  options: {
    readonly settings?: () => SettingsSnapshot;
    readonly sessions?: SessionSource;
    readonly servers?: ServersService;
    readonly live?: boolean;
  } = {},
) {
  const invalidated = createSignalHarness<[ServerEvent]>();
  const quota = createSignalHarness<[ServerEvent]>();
  const pluginUpdated = createSignalHarness<[ServerEvent]>();
  const connected = createSignalHarness<[boolean]>();
  const focus = createSignalHarness<[boolean]>();
  const toast = { Show: vi.fn(() => ({ Dismiss: () => undefined })) };
  const notifications = { Notify: vi.fn() };
  const readMethods: string[] = [];
  const lookups: string[] = [];

  const server = {
    // A held viewer answers only when the request ends, so this one stays
    // pending until the window disposes of it.
    RpcAsync: vi.fn((rpcId: string, method: string) => {
      readMethods.push(`${rpcId}/${method}`);
      if (method === "watch") return new Promise(() => undefined);
      if (method === "settings" && options.settings !== undefined) {
        // The route wraps the DTO in `{ output }` (packages/server/src/handlers/rpc.ts:10-18).
        return Promise.resolve({ ok: true, status: 200, json: { output: options.settings() } });
      }
      return Promise.resolve({ ok: false, status: 0, error: "this test reads nothing" });
    }),
    OnEvent: (prefix: string) => {
      if (prefix === QUOTA_NOTIFICATION_EVENT_TYPE) return quota.signal;
      if (prefix === PLUGIN_UPDATED_EVENT_TYPE) return pluginUpdated.signal;
      return invalidated.signal;
    },
    Connected: connected.signal,
    IsLive: () => options.live ?? true,
  };

  const sessions = options.sessions;
  const servers = options.servers;
  // The host's clock: `System.Now` is the cache observer runtime's only clock,
  // and a fixed value keeps an estimate's deadlines out of the test's way.
  const system = { Now: () => 1_700_000_000_000 };
  const ctx = {
    FocusChanged: focus.signal,
    GetService(name: string): unknown {
      lookups.push(name);
      if (name === "Server") return server;
      if (name === "Toast") return toast;
      if (name === "Notifications") return notifications;
      if (name === "Sessions" && sessions !== undefined) return sessions;
      if (name === "Servers" && servers !== undefined) return servers;
      if (name === "System") return system;
      throw new Error(`this window has no ${name} service`);
    },
  } as unknown as GuiContext;

  return {
    ctx,
    invalidated,
    quota,
    pluginUpdated,
    connected,
    focus,
    toast,
    notifications,
    readMethods,
    lookups,
    server,
  };
}

function quotaEvent(id: string, kind: string, title: string, description?: string) {
  return serverEvent(QUOTA_NOTIFICATION_EVENT_TYPE, { id, kind, title, description });
}

function observation(at: number) {
  return serverEvent(INVALIDATED_EVENT_TYPE, {
    topic: "cache.observer",
    at,
    cacheObserverEvent: {
      type: "session.status",
      created: at,
      data: { sessionID: "s1", state: "busy" },
    },
  });
}

/** Its completion: the route a comparison reads is the retained invocation's. */
function endedObservation(sessionId: string, at: number) {
  return serverEvent(INVALIDATED_EVENT_TYPE, {
    topic: "cache.observer",
    at,
    cacheObserverEvent: {
      type: "session.step.ended",
      created: at + 100,
      // The projected DTO carries no finish: the server gates on it before it
      // publishes, so the contract's shape is exactly these three fields.
      data: {
        sessionID: sessionId,
        assistantMessageID: `msg-${at}`,
        tokens: { input: 10, cache: { read: 30, write: 0 } },
      },
    },
  });
}

/** A live model-selection change, as the relay forwards it. */
function selectionObservation(sessionId: string, providerID: string, id: string, at: number) {
  return serverEvent(INVALIDATED_EVENT_TYPE, {
    topic: "cache.observer",
    at,
    cacheObserverEvent: {
      type: "session.metadata",
      created: at,
      data: { sessionID: sessionId, model: { providerID, id } },
    },
  });
}

/** A started step: the route the server observed for that session. */
function routeObservation(sessionId: string, providerID: string, id: string, at: number) {
  return serverEvent(INVALIDATED_EVENT_TYPE, {
    topic: "cache.observer",
    at,
    cacheObserverEvent: {
      type: "session.step.started",
      created: at,
      data: {
        sessionID: sessionId,
        assistantMessageID: `msg-${at}`,
        model: { providerID, id },
        started: at,
      },
    },
  });
}

function settingsSnapshot(modelChangeToastEnabled: boolean): SettingsSnapshot {
  return {
    revision: "r1",
    pathLabel: "/workspace/quota-gui.json",
    values: { nativeQuotaNotifications: { modelChangeToastEnabled } },
    sources: {},
    writable: [],
    dashboard: { port: 0, url: "" },
    visibility: { hiddenCards: [], hiddenRows: [] },
  } as unknown as SettingsSnapshot;
}

/**
 * The host's `Sessions` service, routed at one session.
 *
 * `moveTo` is a route move the way the host makes it: the window now shows a
 * session another server owns, and the route signal fires. Nothing about the
 * event connection changes, which is the case a `Server.Connected` observer
 * cannot see.
 */
function routedSessions(session: {
  readonly id: string;
  readonly providerId?: string;
  readonly modelId?: string;
}) {
  let record: SessionRecord | null = { serverId: "local", ...session };
  const changed = createSignalHarness<[SessionRecord]>();
  const routedChanged = createSignalHarness<[SessionRecord | undefined]>();
  return {
    source: {
      Routed: () => record,
      Open: () => (record === null ? [] : [record]),
      Get: (sessionId: string) => (record?.id === sessionId ? record : null),
      Changed: changed.signal,
      RoutedChanged: routedChanged.signal,
    } as SessionSource,
    /** The routed session now belongs to another server; the route fires. */
    moveTo(serverId: string) {
      // The same session, owned by another server: its own model selection
      // travels with it, or the verdict would compare against nothing.
      record = { ...session, serverId };
      routedChanged.emit(record);
    },
    /** Nothing is routed any more: the window is on a draft. */
    routeAway() {
      record = null;
      routedChanged.emit(undefined);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the window's data layer", () => {
  it("presents a quota event on the surface the window's focus state chooses", () => {
    stubTaskHost();
    const window = createWindow();
    const data = createGuiData(window.ctx);

    // No focus edge yet, so the window counts as background and the host's own
    // notification takes the event under the host's field names.
    window.quota.emit(quotaEvent("e1", "provider-error", "Quota e1", "Remaining 4%"));
    expect(window.notifications.Notify).toHaveBeenCalledExactlyOnceWith({
      id: "e1",
      title: "Quota e1",
      body: "Remaining 4%",
      variant: "error",
    });
    expect(window.toast.Show).not.toHaveBeenCalled();

    // The window comes to the front: the same rule picks the toast instead.
    window.focus.emit(true);
    window.quota.emit(quotaEvent("e2", "low", "Quota e2", "Remaining 40%"));
    expect(window.toast.Show).toHaveBeenCalledExactlyOnceWith({
      title: "Quota e2",
      description: "Remaining 40%",
      variant: "default",
    });
    expect(window.notifications.Notify).toHaveBeenCalledTimes(1);

    // One presentation per id, whichever surface it landed on.
    window.quota.emit(quotaEvent("e2", "low", "Quota e2", "Remaining 40%"));
    expect(window.toast.Show).toHaveBeenCalledTimes(1);

    // Back in the background, the next id is a notification again.
    window.focus.emit(false);
    window.quota.emit(quotaEvent("e3", "reset", "Quota e3"));
    expect(window.notifications.Notify).toHaveBeenCalledTimes(2);
    expect(window.notifications.Notify).toHaveBeenLastCalledWith({
      id: "e3",
      title: "Quota e3",
      body: undefined,
      variant: "default",
    });

    data.dispose();
  });

  it("ends the signals and the focus source on dispose, keeping one lease", () => {
    const task = stubTaskHost();
    const window = createWindow();
    const data = createGuiData(window.ctx);

    // One leased viewer for the window, never a held request: the analytics
    // lease answers at once, and no host task is spawned for it.
    expect(data.viewers.failed()).toBe(false);
    expect(task.spawned).toBe(0);
    expect(window.readMethods.filter((method) => method.endsWith("/watch"))).toHaveLength(1);

    data.dispose();

    // Nothing is cancelled because nothing is held: the lease ends on the
    // server by itself, and the window only stops renewing it.
    expect(task.cancelled).toHaveLength(0);
    expect(window.invalidated.listeners()).toBe(0);
    expect(window.quota.listeners()).toBe(0);
    expect(window.connected.listeners()).toBe(0);
    expect(window.focus.listeners()).toBe(0);

    // A half that fires into a disposed layer presents nothing.
    window.quota.emit(quotaEvent("e9", "low", "Quota e9"));
    expect(window.toast.Show).not.toHaveBeenCalled();
    expect(window.notifications.Notify).not.toHaveBeenCalled();

    // Disposing twice is not an error.
    data.dispose();
  });

  it("bumps every token when the routed session moves to another server", () => {
    stubTaskHost();
    const sessions = routedSessions({ id: "s1" });
    const window = createWindow({ sessions: sessions.source });
    const data = createGuiData(window.ctx);
    expect(DATA_READ_TOPICS.map((topic) => data.tokens.count(topic))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(data.epoch.current()).toBe(0);

    // The event connection never dropped, so no `Connected` edge reports this:
    // the routed session's own server is what says the window now answers from
    // another server, and without it every read would stay the previous
    // server's indefinitely.
    sessions.moveTo("remote-1");
    expect(DATA_READ_TOPICS.map((topic) => data.tokens.count(topic))).toEqual([1, 1, 1, 1, 1, 1]);
    // The previous server's answers stop being drawable from here on.
    expect(data.epoch.current()).toBe(1);
    // The lease in flight is not replaced beside itself: one call, one host
    // thread, until it answers. The switch's fresh attempt starts then.
    expect(window.readMethods.filter((method) => method.endsWith("/watch"))).toHaveLength(1);

    // The route is what was read. `Servers` is asked once, for the connection's
    // initial value, and the list's absence there costs only that value; the
    // switch detection itself is the routed session's, as before.
    expect(window.lookups).toContain("Sessions");
    expect(window.lookups.filter((name) => name === "Servers")).toHaveLength(1);

    data.dispose();
  });

  it("reports the connection it opens on, from the live server and its list entry", () => {
    stubTaskHost();
    let state: ServerState = "ready";
    const changed = createSignalHarness<[]>();
    const servers = {
      List: () => [{ key: "local", name: "Local", state, isLocal: true, current: true }],
      Current: () => "local",
      Health: () => null,
      Connect: () => undefined,
      Endpoint: () => null,
      Changed: changed.signal,
    } as unknown as ServersService;
    const window = createWindow({ servers });
    const data = createGuiData(window.ctx);

    // The window opens on a ready server: the page is told so at its first
    // handshake instead of drawing "Connecting…" until something drops.
    expect(data.connected()).toBe(true);

    const readings: boolean[] = [];
    data.onConnectionReading((connected) => readings.push(connected));
    state = "starting";
    changed.emit();
    expect(data.connected()).toBe(false);
    // The page draws a value, not an edge: the new reading is reported to it.
    expect(readings).toEqual([false]);

    // The list's signal is the layer's to release with the rest.
    expect(changed.listeners()).toBe(1);
    data.dispose();
    expect(changed.listeners()).toBe(0);
  });

  it("never reports a connection for an offline fixture", () => {
    stubTaskHost();
    const changed = createSignalHarness<[]>();
    const servers = {
      List: () => [{ key: "local", name: "Local", state: "ready", isLocal: true, current: true }],
      Current: () => "local",
      Health: () => null,
      Connect: () => undefined,
      Endpoint: () => null,
      Changed: changed.signal,
    } as unknown as ServersService;
    const window = createWindow({ servers, live: false });
    const data = createGuiData(window.ctx);

    // `IsLive()` says this window works with an offline fixture: a ready list
    // entry does not make that a connection.
    expect(data.connected()).toBe(false);

    data.dispose();
  });

  it("has the cache observer live in a window that opens on a running server", () => {
    stubTaskHost();
    const changed = createSignalHarness<[]>();
    const servers = {
      List: () => [{ key: "local", name: "Local", state: "ready", isLocal: true, current: true }],
      Current: () => "local",
      Health: () => null,
      Connect: () => undefined,
      Endpoint: () => null,
      Changed: changed.signal,
    } as unknown as ServersService;
    const window = createWindow({ servers });
    const data = createGuiData(window.ctx);

    // Before it is live the observer reads no history, and the stream's first
    // report only repeats the reading: it is no edge that could correct it.
    expect(data.cacheObserver.runtime.transport().rpc).toBe("live");
    window.connected.emit(true);
    expect(data.cacheObserver.runtime.transport().rpc).toBe("live");

    data.dispose();
  });

  it("re-reads every token and tells its listeners when the server reloads a plugin", () => {
    stubTaskHost();
    const window = createWindow();
    const redraw = vi.fn();
    const data = createGuiData(window.ctx, { redraw });
    const listener = vi.fn();
    data.onPluginUpdated(listener);

    // A plugin reload leaves `Server.Connected` alone, so the server's own
    // event is the only report: the layer re-reads everything on it.
    window.pluginUpdated.emit(serverEvent(PLUGIN_UPDATED_EVENT_TYPE, {}));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(DATA_READ_TOPICS.map((topic) => data.tokens.count(topic))).toEqual([1, 1, 1, 1, 1, 1]);
    expect(redraw).toHaveBeenCalledTimes(1);

    data.dispose();
  });

  it("asks for one frame when an event invalidates a read, and one after a reconnect", () => {
    stubTaskHost();
    const window = createWindow();
    const redraw = vi.fn();
    const data = createGuiData(window.ctx, { redraw });

    // A settled window: the setup acquired its viewers and asked for no frame.
    expect(redraw).not.toHaveBeenCalled();

    // `quota.changed` bumps the tokens a view reads them from, and a token is
    // read from inside a render. Without this request the strip and the panel
    // keep the numbers they had at first paint until something else draws.
    window.invalidated.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: 7 }));
    expect(redraw).toHaveBeenCalledTimes(1);

    // A first `Connected` value is a baseline, not a recovery: nothing is
    // re-read. But the topbar names the transport, and this value is what turns
    // "Connecting…" into the state it landed on, so the frame that draws it is
    // asked for exactly once.
    window.connected.emit(true);
    expect(redraw).toHaveBeenCalledTimes(2);

    // A drop draws "Reconnecting…", a recovery clears it, and that recovery
    // re-reads every token and asks for the frame that draws them: three frames
    // for the pair — the drop, the recovery, and the answers.
    window.connected.emit(false);
    window.connected.emit(true);
    expect(redraw).toHaveBeenCalledTimes(5);

    data.dispose();
  });

  it("reports one gap and one reconnect to the cache observer per server drop", () => {
    stubTaskHost();
    // A routed session, because a gap is per watched session: the observer's
    // interest is what a drop invalidates, and the layer keeps that interest on
    // the session the window shows.
    const window = createWindow({
      sessions: routedSessions({ id: "s1", providerId: "openai", modelId: "gpt-5" }).source,
    });
    const data = createGuiData(window.ctx);
    const gaps: string[] = [];
    const releaseGaps = data.cacheObserver.runtime.subscribeGaps((sessionId) => {
      gaps.push(sessionId);
    });
    // The runtime takes its reconnect seam as an option and exposes no
    // subscription for it, so the report is counted where the layer makes it:
    // `lifecycle.onReconnect` calls the adapter's `reconnected`, which is the
    // one call that reaches the runtime's reconnect listeners. `spyOn` calls
    // through, so the runtime still receives every report.
    const reconnected = vi.spyOn(data.cacheObserver, "reconnected");

    // A first `Connected` value is a baseline, not a gap.
    window.connected.emit(true);
    expect(gaps).toEqual([]);
    expect(reconnected).not.toHaveBeenCalled();

    // The drop: exactly one gap for the watched session, reported once.
    window.connected.emit(false);
    expect(gaps).toEqual(["s1"]);
    expect(reconnected).not.toHaveBeenCalled();

    // The host repeating the value is not another edge, so not another gap.
    window.connected.emit(false);
    expect(gaps).toEqual(["s1"]);

    // Recovery is one reconnect for the one drop, and no further gap.
    window.connected.emit(true);
    expect(gaps).toEqual(["s1"]);
    expect(reconnected).toHaveBeenCalledOnce();

    // A second drop is its own gap and its own reconnect: the seam is per drop,
    // not once per window.
    window.connected.emit(false);
    expect(gaps).toEqual(["s1", "s1"]);
    window.connected.emit(true);
    expect(reconnected).toHaveBeenCalledTimes(2);

    releaseGaps();
    data.dispose();
  });

  it("starts nothing on a route the same server answers, and follows it to another one", () => {
    stubTaskHost();
    const sessions = routedSessions({ id: "s1" });
    const window = createWindow({ sessions: sessions.source });
    const data = createGuiData(window.ctx);

    // A route that lands on the server the window already answers from is not
    // a switch.
    sessions.moveTo("local");
    expect(DATA_READ_TOPICS.map((topic) => data.tokens.count(topic))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(data.epoch.current()).toBe(0);

    // Routing away says nothing about which server answers, so the remembered
    // one stands; coming back to it is not a switch either.
    sessions.routeAway();
    expect(data.epoch.current()).toBe(0);
    sessions.moveTo("local");
    expect(DATA_READ_TOPICS.map((topic) => data.tokens.count(topic))).toEqual([0, 0, 0, 0, 0, 0]);

    // Routing away and then to another server is: the keys still differ.
    sessions.routeAway();
    sessions.moveTo("remote-1");
    expect(DATA_READ_TOPICS.map((topic) => data.tokens.count(topic))).toEqual([1, 1, 1, 1, 1, 1]);
    expect(data.epoch.current()).toBe(1);

    data.dispose();
  });

  it("hands a cache observation to the window and drops the ones the contract rejects", () => {
    stubTaskHost();
    const window = createWindow();
    const data = createGuiData(window.ctx);
    const received: string[] = [];
    const release = data.onCacheObserver((event) => {
      received.push(event.type);
    });

    window.invalidated.emit(observation(1));
    // No payload, and a payload the RPC guard rejects: neither is guessed at.
    window.invalidated.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, { topic: "cache.observer", at: 2 }),
    );
    expect(received).toEqual(["session.status"]);

    release();
    window.invalidated.emit(observation(3));
    expect(received).toEqual(["session.status"]);

    data.dispose();
  });

  it("raises one notice for a model change in the routed session, and none while the policy is off", async () => {
    stubTaskHost();
    const window = createWindow({
      settings: () => settingsSnapshot(true),
      sessions: routedSessions({ id: "s1", providerId: "openai", modelId: "gpt-5" }).source,
    });
    const data = createGuiData(window.ctx);
    // The routed session is watched by the layer's observer, and its baseline
    // read lands before anything is compared.
    await vi.waitFor(() =>
      expect(data.cacheObserver.runtime.metadata("s1")?.model?.id).toBe("gpt-5"),
    );
    // The window's own settings read answers the toast policy; waiting on the
    // same seam is what orders this test after it, not a tick count.
    await data.reads.read("settings");

    window.focus.emit(true);
    // The route the server observed, and its completion: the comparison reads
    // the retained invocation's route.
    window.invalidated.emit(routeObservation("s1", "anthropic", "claude-cache", 5));
    window.invalidated.emit(endedObservation("s1", 5));
    // A route observation alone is not a change — only the session's own model
    // selection is, which is the 1.4.0 rule.
    expect(window.toast.Show).not.toHaveBeenCalled();

    window.invalidated.emit(selectionObservation("s1", "openai", "gpt-5-mini", 6));
    expect(window.toast.Show).toHaveBeenCalledTimes(1);

    // The same selection again is not another change.
    window.invalidated.emit(selectionObservation("s1", "openai", "gpt-5-mini", 7));
    expect(window.toast.Show).toHaveBeenCalledTimes(1);

    data.dispose();

    // The same change in a window whose policy is off raises no toast.
    const quiet = createWindow({
      settings: () => settingsSnapshot(false),
      sessions: routedSessions({ id: "s1", providerId: "openai", modelId: "gpt-5" }).source,
    });
    const quietData = createGuiData(quiet.ctx);
    await vi.waitFor(() =>
      expect(quietData.cacheObserver.runtime.metadata("s1")?.model?.id).toBe("gpt-5"),
    );
    await quietData.reads.read("settings");
    quiet.focus.emit(true);
    quiet.invalidated.emit(routeObservation("s1", "anthropic", "claude-cache", 5));
    quiet.invalidated.emit(endedObservation("s1", 5));
    quiet.invalidated.emit(selectionObservation("s1", "openai", "gpt-5-mini", 6));
    expect(quiet.toast.Show).not.toHaveBeenCalled();
    // A focused window with the preference off stays quiet; the host's
    // notification service is for a window that is not in front.
    expect(quiet.notifications.Notify).not.toHaveBeenCalled();

    quietData.dispose();
  });

  it("re-reads the toast policy of the server that answers after a switch", async () => {
    stubTaskHost();
    // The window opens routed at a session another server owns, whose settings
    // have the model-change toast off.
    let policy = false;
    const sessions = routedSessions({ id: "s1", providerId: "openai", modelId: "gpt-5" });
    sessions.moveTo("remote-0");
    const window = createWindow({
      settings: () => settingsSnapshot(policy),
      sessions: sessions.source,
    });
    const data = createGuiData(window.ctx);
    await vi.waitFor(() =>
      expect(data.cacheObserver.runtime.metadata("s1")?.model?.id).toBe("gpt-5"),
    );
    await data.reads.read("settings");
    const settingsReads = () =>
      window.readMethods.filter((method) => method.endsWith("/settings")).length;
    const before = settingsReads();

    window.focus.emit(true);
    window.invalidated.emit(routeObservation("s1", "anthropic", "claude-cache", 5));
    window.invalidated.emit(endedObservation("s1", 5));
    window.invalidated.emit(selectionObservation("s1", "openai", "gpt-5-mini", 6));
    expect(window.toast.Show).not.toHaveBeenCalled();

    // The user routes back to the app's own server, where the policy is on.
    // Only the switch tells the layer to read it again: the value the other
    // server's settings gave would otherwise silence this session's toast.
    policy = true;
    sessions.moveTo("local");
    expect(settingsReads()).toBe(before + 1);
    // Waiting on the same seam orders this test after the policy the switch
    // applied, rather than guessing at a tick count.
    await data.reads.read("settings");

    window.invalidated.emit(selectionObservation("s1", "openai", "gpt-5-nano", 8));
    expect(window.toast.Show).toHaveBeenCalledTimes(1);

    data.dispose();
  });

  it("raises no notice from a window whose host has no sessions", () => {
    stubTaskHost();
    const window = createWindow();
    const data = createGuiData(window.ctx);

    window.focus.emit(true);
    // Nothing is routed, so nothing is watched: a selection change for any
    // session is not this window's.
    window.invalidated.emit(selectionObservation("s1", "openai", "gpt-5-mini", 6));

    expect(window.toast.Show).not.toHaveBeenCalled();
    expect(window.notifications.Notify).not.toHaveBeenCalled();

    data.dispose();
  });
});
