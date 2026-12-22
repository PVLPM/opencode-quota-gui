import Module from "node:module";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  INVALIDATED_EVENT_TYPE,
  PLUGIN_UPDATED_EVENT_TYPE,
  QUOTA_NOTIFICATION_EVENT_TYPE,
} from "../src/psychoscript/data/events.js";
import { createSignalHarness, serverEvent } from "./helpers/psychoscript-signals.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/**
 * The window entry, driven against the host's own contract.
 *
 * This is the one module that wires a window together: it reads six host
 * services, creates the data layer and the surface, registers the contributions
 * and disposes the layer with the window. It lived outside every test —
 * `psychoscript.data-boundary.test.ts` excludes it on purpose, because the entry
 * needs `require()` and the host's module table, and the bundle gate only reads
 * the built file's shape. That is exactly where the redraw wiring was missing:
 * a server event bumped the tokens, nothing asked for a frame, and the strip and
 * the panel kept the numbers they had at first paint with no test able to fail.
 *
 * So the entry is loaded the way the host loads it. `@opencode/plugin` is
 * installed through Node's loader for the length of the import, `defineWindow`
 * keeps the setup it was handed, and the tests below run that setup over a fake
 * `WindowContext` whose services are the members the entry reads. Nothing
 * renders: a contribution is registered here and, for the pill, asked to refresh
 * itself — which is the same `Contribution.Refresh` the host calls
 * (`opencode.d.ts:402-403`).
 */

const HOST_PLUGIN = "@opencode/plugin";
const HOST_UI = "@opencode/ui";

/** The setup `plugin.defineWindow` was given, as the host would call it. */
type WindowSetup = (ctx: unknown) => void;

/** Stands the host's two modules in for the import, and keeps the setup. */
function installHostModules() {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  const setups: WindowSetup[] = [];
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === HOST_PLUGIN) {
      return {
        defineWindow(setup: WindowSetup) {
          setups.push(setup);
          return { setup };
        },
      };
    }
    if (request === HOST_UI) return hostUi;
    return load.call(this, request, parent, isMain);
  };
  return {
    setups,
    restore() {
      loader._load = load;
    },
  };
}

let setups: WindowSetup[];

beforeAll(async () => {
  const host = installHostModules();
  // Side effect only: the entry registers its one setup at module scope.
  await import("../src/psychoscript/init.js");
  host.restore();
  setups = host.setups;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface TaskHost {
  readonly cancelled: number[];
}

/**
 * The host's `task`: a hold starts at once and a drain runs where it was
 * scheduled, so the test's ordering is the code's own and no frame is waited on.
 */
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
  return { cancelled };
}

/**
 * One fake window: the signals, the six services the entry reads, and the six
 * contribution registrations.
 *
 * The redraw signal counts its fires, which is what "the window draws again"
 * means to the host: `Fire` "adds 1 to its version and asks the window to
 * redraw" (`opencode.d.ts:384-385`). The pill records its `Refresh` calls, so a
 * redraw that only moved the signal without re-calling a contribution the host
 * re-calls on request would be visible here.
 */
function createWindow() {
  const invalidated = createSignalHarness<[ServerEvent]>();
  const quota = createSignalHarness<[ServerEvent]>();
  const pluginUpdated = createSignalHarness<[ServerEvent]>();
  const connected = createSignalHarness<[boolean]>();
  const focus = createSignalHarness<[boolean]>();
  const disposing = createSignalHarness<[]>();
  const sessionsChanged = createSignalHarness<[]>();
  const sessionsRoutedChanged = createSignalHarness<[]>();
  const toast = { Show: vi.fn(() => ({ Dismiss: () => undefined })) };
  const notifications = { Notify: vi.fn() };
  const registrations: string[] = [];
  const reads: string[] = [];

  let fired = 0;
  const signal = {
    Connect: () => ({ Connected: false, Disconnect: () => undefined }),
    Once: () => ({ Connected: false, Disconnect: () => undefined }),
    Wait: () => new Promise<void>(() => undefined),
    Fire: () => {
      fired += 1;
    },
    Version: () => fired,
  };

  const pill = { Refresh: vi.fn(), Withdraw: vi.fn() };
  const withdraw = { Withdraw: vi.fn() };
  const session = { id: "s1", serverId: "local" };

  const server = {
    // A held viewer answers only when its request ends, so this one stays
    // pending until the window disposes of it. Every other read answers a
    // failure, which is a settled window: nothing new is drawn by them.
    RpcAsync: vi.fn((_rpcId: string, method: string) => {
      reads.push(method);
      if (method === "watch") return new Promise(() => undefined);
      return Promise.resolve({ ok: false, status: 0, error: "this test reads nothing" });
    }),
    OnEvent: (prefix: string) => {
      if (prefix === QUOTA_NOTIFICATION_EVENT_TYPE) return quota.signal;
      if (prefix === PLUGIN_UPDATED_EVENT_TYPE) return pluginUpdated.signal;
      return invalidated.signal;
    },
    Connected: connected.signal,
  };

  const sessions = {
    Routed: () => session,
    Open: () => [session],
    List: () => [session],
    Changed: sessionsChanged.signal,
    RoutedChanged: sessionsRoutedChanged.signal,
  };

  const ctx = {
    CreateSignal: () => signal,
    FocusChanged: focus.signal,
    Disposing: disposing.signal,
    GetService(name: string): unknown {
      if (name === "Server") return server;
      if (name === "Sessions") return sessions;
      if (name === "Toast") return toast;
      if (name === "Notifications") return notifications;
      if (name === "Layout") return { OpenPanel: vi.fn(), OpenSettings: vi.fn() };
      if (name === "Tabs") return { Open: vi.fn() };
      if (name === "System") return { UtcOffset: () => 3600 };
      if (name === "Console") return { Warn: vi.fn() };
      // The pill's reduced-motion preference, which it reads from the app rather
      // than from a `View` (`opencode.d.ts:10191-10194`, `opencode.d.ts:11034-11035`).
      // This window never asks for less motion.
      if (name === "App") return { ReducedMotion: () => false };
      throw new Error(`this window has no ${name} service`);
    },
    AddComposerPill: () => {
      registrations.push("pill");
      return pill;
    },
    AddSlot: () => {
      registrations.push("slot");
      return withdraw;
    },
    AddPanel: () => {
      registrations.push("panel");
      return withdraw;
    },
    AddSettingsPage: () => {
      registrations.push("settings-page");
      return withdraw;
    },
    AddCommand: () => {
      registrations.push("command");
      return withdraw;
    },
    AddMenuItem: () => {
      registrations.push("menu-item");
      return withdraw;
    },
  };

  return {
    ctx,
    invalidated,
    quota,
    pluginUpdated,
    connected,
    focus,
    disposing,
    sessionsChanged,
    sessionsRoutedChanged,
    toast,
    notifications,
    registrations,
    reads,
    signal,
    pill,
    setup(): void {
      const setup = setups[0];
      if (setup === undefined) throw new Error("the entry registered no window setup");
      setup(ctx);
    },
  };
}

function quotaEvent(id: string) {
  return serverEvent(QUOTA_NOTIFICATION_EVENT_TYPE, { id, kind: "low", title: `Quota ${id}` });
}

describe("the Psychoscript window entry", () => {
  it("registers the window's contributions over the surface it created", () => {
    stubTaskHost();
    const window = createWindow();

    window.setup();

    // The six placements, each registered once, over the one surface the entry
    // owns: the strip, the panel, the settings page, the command, its panel-menu
    // row and the composer pill.
    expect(window.registrations).toEqual([
      "pill",
      "slot",
      "panel",
      "settings-page",
      "command",
      "menu-item",
    ]);
    // The data layer's own connections, opened by the setup and not before.
    expect(window.invalidated.listeners()).toBe(1);
    expect(window.pluginUpdated.listeners()).toBe(1);
    expect(window.connected.listeners()).toBe(1);
    expect(window.focus.listeners()).toBe(1);
    expect(window.sessionsChanged.listeners()).toBeGreaterThan(0);
    expect(window.sessionsRoutedChanged.listeners()).toBeGreaterThan(0);
  });

  it("asks the surface to redraw when a data-layer invalidation moves a token", () => {
    stubTaskHost();
    const window = createWindow();
    window.setup();

    // A settled window: the setup acquired its viewers and asked for no frame.
    expect(window.signal.Version()).toBe(0);

    // `quota.changed` bumps the token the strip and the panel read from inside a
    // render. Nothing else would ask for that frame, so the invalidation asks:
    // one request, carried by the surface's own fire, which also re-calls the
    // pill the host re-calls only on request.
    window.invalidated.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: 11 }),
    );
    expect(window.signal.Version()).toBe(1);
    expect(window.pill.Refresh).toHaveBeenCalledTimes(1);

    // A first `Connected` value is a baseline, not a recovery: nothing is
    // re-read. But the topbar's own name for the transport changes from
    // "Connecting…", so the surface is asked once for the frame that draws it.
    window.connected.emit(true);
    expect(window.signal.Version()).toBe(2);

    // A drop draws "Reconnecting…", a recovery clears it, and that recovery
    // re-reads every token and asks for the frame that draws them.
    window.connected.emit(false);
    window.connected.emit(true);
    expect(window.signal.Version()).toBe(5);
  });

  it("re-reads when the server reports a plugin reload", () => {
    stubTaskHost();
    const window = createWindow();
    window.setup();
    expect(window.signal.Version()).toBe(0);

    // `plugin.updated` is the one report of a reload: the event connection
    // never dropped, so no `Connected` edge follows, and a held read that got
    // `rpc.unavailable` would stay failed without this re-read.
    window.pluginUpdated.emit(serverEvent(PLUGIN_UPDATED_EVENT_TYPE, {}));
    expect(window.signal.Version()).toBe(1);
  });

  it("disposes the data layer with the window and leaves nothing listening", () => {
    const task = stubTaskHost();
    const window = createWindow();
    window.setup();

    // Two held viewers, one per scope: the setup's own acquisition.
    expect(window.reads.filter((method) => method === "watch")).toHaveLength(2);

    window.disposing.emit();

    // Every connection the entry opened is released, and both holds were ended
    // through `task.cancel`: the server stops polling for a window that is going
    // away instead of holding its viewers to their deadline.
    expect(window.invalidated.listeners()).toBe(0);
    expect(window.quota.listeners()).toBe(0);
    expect(window.pluginUpdated.listeners()).toBe(0);
    expect(window.connected.listeners()).toBe(0);
    expect(window.focus.listeners()).toBe(0);
    expect(window.sessionsChanged.listeners()).toBe(0);
    expect(window.sessionsRoutedChanged.listeners()).toBe(0);
    expect(task.cancelled).toHaveLength(2);

    // A late event reaches nothing: no frame, no toast, no notification.
    window.invalidated.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: 12 }),
    );
    window.quota.emit(quotaEvent("e1"));
    expect(window.signal.Version()).toBe(0);
    expect(window.toast.Show).not.toHaveBeenCalled();
    expect(window.notifications.Notify).not.toHaveBeenCalled();

    // The host may report the teardown more than once.
    window.disposing.emit();
  });
});
