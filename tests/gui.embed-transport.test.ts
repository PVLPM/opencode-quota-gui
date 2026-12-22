import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QuotaSnapshot, SettingsSnapshot } from "../src/contracts/dashboard.js";
import { DASHBOARD_CONTRACT_VERSION } from "../src/contracts/dashboard.js";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";
import { DEFAULT_RANGE_KEY } from "../src/contracts/ranges.js";
import type { ConnectionState, DashboardClient } from "../src/ui/dashboard-client.js";
import { parseLocation } from "../src/ui/routing.js";
import { settingsSnapshot } from "./fixtures/gui-ui-fixtures";

/**
 * The page half of the bridge against a fake window half.
 *
 * The two halves are real: `createEmbedTransport` is the shipped page transport
 * and `createEmbedRelay` the shipped window relay, wired the way the host wires
 * them — `window.opencode.postMessage` one way, an `opencode:message` event the
 * other. What the fake replaces is the host itself, which is what makes the two
 * orderings testable at all: the API can exist before the page mounts (a fast
 * ready sync) or appear afterwards (the usual case, where the document is
 * written first).
 *
 * The bridge keeps its queue in module state, so each test loads a fresh copy of
 * the two modules — and reads its error class from that same copy, so
 * `instanceof` means what it says.
 *
 * No timer is involved anywhere: a queued message is released by the install
 * that drains it, and an answer is awaited as the promise the client's own code
 * returns.
 */

type BridgeModule = typeof import("../src/ui/embed-bridge.js");
type ClientModule = typeof import("../src/ui/dashboard-client.js");
type RelayModule = typeof import("../src/psychoscript/embed/relay.js");

interface Loaded {
  readonly bridge: BridgeModule;
  readonly client: ClientModule;
  readonly relay: RelayModule;
}

async function load(): Promise<Loaded> {
  // The bridge keeps its queue in module state, so every transport test starts
  // from a fresh copy of the two modules.
  vi.resetModules();
  const bridge = await import("../src/ui/embed-bridge.js");
  const client = await import("../src/ui/dashboard-client.js");
  const relay = await import("../src/psychoscript/embed/relay.js");
  return { bridge, client, relay };
}

/** The one API the host installs in the page: `BRIDGE_INSTALL_JS` (`bridge.rs:180`). */
interface HostApi {
  postMessage?: (payload: unknown) => unknown;
}

function windowWithApi(): { opencode?: HostApi } {
  return window as unknown as { opencode?: HostApi };
}

/** What the host does with a payload the page posted: hand it to the relay. */
function fakeWindowHalf(relay: RelayModule, answer: (method: string) => ServerResponse) {
  const posted: unknown[] = [];
  const delivered: unknown[] = [];
  const instance = relay.createEmbedRelay({
    request: async (_rpcId, method) => answer(method),
    // `Embeds.PostMessage`: the payload reaches the page as an
    // `opencode:message` event, and `true` is the host accepting it.
    post: (message) => {
      delivered.push(message);
      window.dispatchEvent(new CustomEvent("opencode:message", { detail: message }));
      return true;
    },
  });
  return {
    posted,
    delivered,
    /** `window.opencode.postMessage`: the host drains the queue into the relay. */
    post(payload: unknown): void {
      posted.push(payload);
      instance.receive(payload);
    },
  };
}

beforeEach(() => {
  delete windowWithApi().opencode;
});

describe("the embedded page's transport", () => {
  it("waits for the host's API, then posts ready and releases what it queued", async () => {
    const { bridge, relay } = await load();
    const host = fakeWindowHalf(relay, () => ({
      ok: true,
      status: 200,
      json: { output: { contractVersion: 22 } },
      text: "",
    }));
    const transport = bridge.createEmbedTransport();
    const answer = transport.fetchImpl("/api/v1/health");

    // No API yet: nothing left the page, and the bridge says so.
    expect(host.posted).toHaveLength(0);
    expect(bridge.hasEmbedBridge()).toBe(false);

    // The host's ready sync installs its own function, as
    // `Object.assign(window.opencode || {}, { postMessage: post })` does.
    Object.assign(windowWithApi().opencode ?? {}, { postMessage: host.post });

    expect(bridge.hasEmbedBridge()).toBe(true);
    // The handshake first, so the host can answer with the state it holds, then
    // the request that was waiting.
    expect(host.posted[0]).toMatchObject({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });
    expect(host.posted[1]).toMatchObject({ kind: "request", method: "health", id: "embed-1" });

    const body = (await (await answer).json()) as { contractVersion: number };
    expect(body.contractVersion).toBe(22);
  });

  it("posts ready at once when the host was installed before the page mounted", async () => {
    const { bridge, relay } = await load();
    const host = fakeWindowHalf(relay, () => ({
      ok: true,
      status: 200,
      json: { output: { contractVersion: 22 } },
      text: "",
    }));
    windowWithApi().opencode = { postMessage: (payload) => host.post(payload) };

    const transport = bridge.createEmbedTransport();

    expect(bridge.hasEmbedBridge()).toBe(true);
    expect(host.posted).toEqual([{ protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" }]);

    const body = (await (await transport.fetchImpl("/api/v1/health")).json()) as unknown;
    expect(body).toEqual({ contractVersion: 22 });
    expect(host.posted[1]).toMatchObject({ kind: "request", method: "health" });
  });

  it("decodes a real RPC answer through the dashboard's own client", async () => {
    const { bridge, client, relay } = await load();
    const health = { contractVersion: 22, version: "1.4.0", build: "abc1234" };
    const host = fakeWindowHalf(relay, () => ({
      ok: true,
      status: 200,
      json: { output: health },
      text: "",
    }));
    windowWithApi().opencode = { postMessage: (payload) => host.post(payload) };
    const transport = bridge.createEmbedTransport();
    const dashboard = client.createHttpDashboardClient({
      fetchImpl: transport.fetchImpl,
      eventSourceFactory: transport.eventSourceFactory,
    });

    // The RPC route wraps the DTO in `{ output }`; the relay unwraps it and this
    // is the browser client's own decoder reading the result.
    expect(await dashboard.health()).toEqual({
      app: "opencode-quota-gui",
      contractVersion: 22,
      version: "1.4.0",
      build: "abc1234",
    });
  });

  it("hands a declared RPC failure to the client as the dashboard's own error", async () => {
    const { bridge, client, relay } = await load();
    const host = fakeWindowHalf(relay, () => ({
      ok: false,
      status: 400,
      text: "",
      json: { type: "config-changed", message: "config file /home/someone: EACCES" },
    }));
    windowWithApi().opencode = { postMessage: (payload) => host.post(payload) };
    const transport = bridge.createEmbedTransport();
    const dashboard = client.createHttpDashboardClient({
      fetchImpl: transport.fetchImpl,
      eventSourceFactory: transport.eventSourceFactory,
    });

    const error: unknown = await dashboard.settings().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(client.DashboardError);
    // The dashboard's status for the code, not the RPC route's 400, and the
    // dashboard's fixed sentence rather than the host's.
    expect(error).toMatchObject({
      code: "config-changed",
      status: 409,
      message: "Config changed since the last revision",
    });
  });

  it("joins an answer the window half had to split", async () => {
    const { bridge, client, relay } = await load();
    const big = "x".repeat(300 * 1024);
    const host = fakeWindowHalf(relay, () => ({
      ok: true,
      status: 200,
      json: { output: { contractVersion: 22, padding: big } },
      text: "",
    }));
    windowWithApi().opencode = { postMessage: (payload) => host.post(payload) };
    const transport = bridge.createEmbedTransport();
    const dashboard = client.createHttpDashboardClient({
      fetchImpl: transport.fetchImpl,
      eventSourceFactory: transport.eventSourceFactory,
    });

    // The relay had to split the body into several host messages; the page
    // rejoins them before the client's own decoder reads the result.
    expect(await dashboard.health()).toEqual({ app: "opencode-quota-gui", contractVersion: 22 });
    const messages = host.delivered as Array<{ kind: string }>;
    expect(messages.some((message) => message.kind === "chunk")).toBe(true);
    for (const message of host.delivered) {
      // Every message the page received was inside the host's own cap.
      expect(JSON.stringify(message).length).toBeLessThanOrEqual(1024 * 1024);
    }
  });

  it("keeps a burst well under the host's 64-slot queue", async () => {
    const { bridge, relay } = await load();
    const host = fakeWindowHalf(relay, () => ({
      ok: true,
      status: 200,
      json: { output: { contractVersion: 22 } },
      text: "",
    }));
    const outstanding = new Set<string>();
    let peak = 0;
    // An answer frees its request's slot, as the page's own listener sees it.
    const onAnswer = (event: Event): void => {
      const message = (event as CustomEvent).detail as { kind?: string; id?: string };
      if (message?.kind === "response" && message.id !== undefined) outstanding.delete(message.id);
    };
    window.addEventListener("opencode:message", onAnswer);
    windowWithApi().opencode = {
      postMessage: (payload) => {
        const message = payload as { kind?: string; id?: string };
        if (message.kind === "request" && message.id !== undefined) {
          outstanding.add(message.id);
          peak = Math.max(peak, outstanding.size);
        }
        return host.post(payload);
      },
    };
    const transport = bridge.createEmbedTransport();
    // The relay answers asynchronously, so this only tracks arrivals.
    const answers = Array.from({ length: 100 }, (_, index) => {
      const answer = transport.fetchImpl(index % 2 === 0 ? "/api/v1/health" : "/api/v1/quota");
      // Answers free their slot; the delivered responses arrive as events.
      return answer;
    });
    // Right after the burst: requests are queued, not all posted.
    const postedNow = host.posted.filter(
      (payload) => (payload as { kind?: string }).kind === "request",
    ).length;
    expect(postedNow).toBeGreaterThan(1);
    expect(postedNow).toBeLessThan(64);

    await Promise.all(answers);
    // Every request went out in the end, and the peak never neared the queue.
    expect(
      host.posted.filter((payload) => (payload as { kind?: string }).kind === "request"),
    ).toHaveLength(100);
    expect(peak).toBeLessThan(64);
    window.removeEventListener("opencode:message", onAnswer);
  });

  it("measures an outbound request in UTF-8 bytes, as the host's drain does", async () => {
    const { bridge, client, relay } = await load();
    const host = fakeWindowHalf(relay, () => ({
      ok: true,
      status: 200,
      json: { output: {} },
      text: "",
    }));
    windowWithApi().opencode = { postMessage: (payload) => host.post(payload) };
    const transport = bridge.createEmbedTransport();

    // 600k characters, 1.2 MB of UTF-8: under the cap by `.length`, over it by
    // the host's own measure (`embeds/bridge.rs:285-289`).
    const wide = "é".repeat(600 * 1024);
    const refused: unknown = await transport
      .fetchImpl("/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ patch: { pad: wide } }),
      })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(refused).toBeInstanceOf(client.DashboardError);
    expect(refused).toMatchObject({ code: "bad-request" });

    // The same character count of ASCII is well inside the cap and goes out.
    const narrow = "x".repeat(600 * 1024);
    await transport.fetchImpl("/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ patch: { pad: narrow } }),
    });
  });

  it("never lets a burst evict its ready handshake from the host's queue", async () => {
    const { bridge } = await load();
    // The host's queue, as `BRIDGE_INSTALL_JS` keeps it (`embeds/bridge.rs:180`):
    // 64 messages and 1 MiB, evicting the oldest on overflow.
    const queue: string[] = [];
    const evicted: string[] = [];
    let bytes = 0;
    const maxTotal = 1024 * 1024;
    windowWithApi().opencode = {
      postMessage: (payload) => {
        const text = JSON.stringify(payload);
        if (typeof text !== "string" || text.length > maxTotal) return;
        while ((queue.length >= 64 || bytes + text.length > maxTotal) && queue.length > 0) {
          const oldest = queue.shift();
          if (oldest !== undefined) {
            bytes -= oldest.length;
            evicted.push(oldest);
          }
        }
        queue.push(text);
        bytes += text.length;
      },
    };
    const transport = bridge.createEmbedTransport();
    const body = JSON.stringify({ patch: { pad: "x".repeat(200 * 1024) } });
    const requests = Array.from({ length: 100 }, () =>
      transport.fetchImpl("/api/v1/settings", { method: "PUT", body }).catch(() => undefined),
    );

    // The handshake is the first message and nothing pushed it out, even
    // though 100 large requests were queued behind the flow control.
    expect(queue[0]).toContain('"kind":"ready"');
    expect(evicted.some((message) => message.includes('"kind":"ready"'))).toBe(false);
    expect(evicted).toEqual([]);

    transport.dispose();
    await Promise.all(requests);
  });

  it("ignores a theme message: the page is fixed dark", async () => {
    const { bridge } = await load();
    const transport = bridge.createEmbedTransport();
    const root = document.documentElement;
    root.dataset.colorScheme = "dark";

    window.dispatchEvent(
      new CustomEvent("opencode:message", {
        detail: { protocol: EMBED_BRIDGE_PROTOCOL, kind: "theme", dark: false },
      }),
    );
    // 1.4.0's panel was dark-only, so a light app theme does not repaint it.
    expect(root.dataset.colorScheme).toBe("dark");

    transport.dispose();
    delete root.dataset.colorScheme;
  });

  it("drops a message that speaks another protocol version", async () => {
    const { bridge } = await load();
    const navigation = await import("../src/ui/embed/navigation.js");
    const transport = bridge.createEmbedTransport();

    window.dispatchEvent(
      new CustomEvent("opencode:message", {
        detail: {
          protocol: EMBED_BRIDGE_PROTOCOL + 1,
          kind: "navigate",
          path: "/settings",
        },
      }),
    );

    // Both halves must agree on the version before anything is acted on.
    expect(navigation.takePendingNavigate()).toBeUndefined();
    transport.dispose();
  });

  it("drops a kind it does not know instead of reading it as a connection", async () => {
    const { bridge } = await load();
    const transport = bridge.createEmbedTransport();
    const stream = transport.eventSourceFactory("/api/v1/events");
    let opened = 0;
    stream.onopen = () => {
      opened += 1;
    };

    window.dispatchEvent(
      new CustomEvent("opencode:message", {
        detail: { protocol: EMBED_BRIDGE_PROTOCOL, kind: "a-newer-kind", connected: true },
      }),
    );

    // A newer window half's message must never open the page's stream: only a
    // real `connection` kind says anything about it.
    expect(opened).toBe(0);
    transport.dispose();
  });

  it("keeps a navigate message for the app, before and after it listens", async () => {
    const { bridge } = await load();
    const navigation = await import("../src/ui/embed/navigation.js");
    const transport = bridge.createEmbedTransport();
    const navigate = (path: string): void => {
      window.dispatchEvent(
        new CustomEvent("opencode:message", {
          detail: { protocol: EMBED_BRIDGE_PROTOCOL, kind: "navigate", path },
        }),
      );
    };

    // Before the app exists: the latest route waits for it.
    navigate("/settings");
    navigate("/usage");
    expect(navigation.takePendingNavigate()).toBe("/usage");
    expect(navigation.takePendingNavigate()).toBeUndefined();

    const seen: string[] = [];
    const stop = navigation.onNavigate((path) => seen.push(path));
    navigate("/quota");
    expect(seen).toEqual(["/quota"]);
    stop();
    transport.dispose();
  });

  it("posts copy for the clipboard the host refuses the page", async () => {
    const { bridge } = await load();
    // Before the host installs its API there is nowhere to carry the text, and
    // the caller must be told rather than promised a copy.
    expect(bridge.postEmbedCopy("too early")).toBe(false);

    const posted: unknown[] = [];
    windowWithApi().opencode = {
      postMessage: (payload) => {
        posted.push(payload);
        return true;
      },
    };
    const transport = bridge.createEmbedTransport();

    expect(bridge.postEmbedCopy("quota diagnostics")).toBe(true);
    expect(posted.at(-1)).toEqual({
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "copy",
      text: "quota diagnostics",
    });

    transport.dispose();
  });

  it("replaces the page's clipboard write with the bridge", async () => {
    const clipboard = await import("../src/ui/embed/clipboard.js");
    const written: string[] = [];
    clipboard.installEmbedClipboard((text) => {
      written.push(text);
      return true;
    });

    await navigator.clipboard.writeText("copied through the window");
    expect(written).toEqual(["copied through the window"]);

    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it("rejects a clipboard write the host's API cannot carry", async () => {
    const clipboard = await import("../src/ui/embed/clipboard.js");
    clipboard.installEmbedClipboard(() => false);

    // No host API: nothing would carry the text, so the copy-failed path runs
    // instead of reporting a copy that never happened.
    await expect(navigator.clipboard.writeText("lost")).rejects.toThrow("clipboard");

    delete (navigator as { clipboard?: unknown }).clipboard;
  });

  describe("reassembling a split answer", () => {
    type Page = Awaited<ReturnType<typeof load>> & {
      transport: ReturnType<BridgeModule["createEmbedTransport"]>;
    };

    async function page(): Promise<Page> {
      const loaded = await load();
      windowWithApi().opencode = { postMessage: () => true };
      return { ...loaded, transport: loaded.bridge.createEmbedTransport() };
    }

    function deliver(kind: "chunk" | "response", id: string, fields: object): void {
      window.dispatchEvent(
        new CustomEvent("opencode:message", {
          detail: { protocol: EMBED_BRIDGE_PROTOCOL, kind, id, ...fields },
        }),
      );
    }

    it("refuses a body with a missing part", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-1", { index: 0, total: 2, part: '{"a":' });
      deliver("response", "embed-1", { status: 200, chunks: 2 });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });

    it("refuses a part sent twice", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-1", { index: 0, total: 2, part: '{"a":' });
      deliver("chunk", "embed-1", { index: 0, total: 2, part: '{"a":' });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });

    it("refuses an index outside the promised count", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-1", { index: 2, total: 2, part: "x" });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });

    it("refuses a body whose total changes between parts", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-1", { index: 0, total: 2, part: '{"a":' });
      deliver("chunk", "embed-1", { index: 1, total: 3, part: "1}" });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });

    it("refuses a body that is never terminated", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-1", { index: 0, total: 2, part: '{"a":' });
      deliver("response", "embed-1", { status: 200 });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });

    it("ignores parts for an id it never minted", async () => {
      const { transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-99", { index: 0, total: 1, part: "{}" });
      deliver("response", "embed-99", { status: 200, chunks: 1 });
      deliver("chunk", "embed-1", { index: 0, total: 1, part: '{"a":1}' });
      deliver("response", "embed-1", { status: 200, chunks: 1 });
      const body = (await (await answer).json()) as unknown;
      expect(body).toEqual({ a: 1 });
    });

    it("keeps two interleaved bodies apart", async () => {
      const { transport } = await page();
      const first = transport.fetchImpl("/api/v1/health");
      const second = transport.fetchImpl("/api/v1/quota");
      deliver("chunk", "embed-1", { index: 0, total: 2, part: '{"who":' });
      deliver("chunk", "embed-2", { index: 0, total: 2, part: '{"who":' });
      deliver("chunk", "embed-2", { index: 1, total: 2, part: '"two"}' });
      deliver("chunk", "embed-1", { index: 1, total: 2, part: '"one"}' });
      deliver("response", "embed-2", { status: 200, chunks: 2 });
      deliver("response", "embed-1", { status: 200, chunks: 2 });
      expect(await (await first).json()).toEqual({ who: "one" });
      expect(await (await second).json()).toEqual({ who: "two" });
    });
  });

  it("refuses a request the page's own bridge would drop", async () => {
    const { bridge, client, relay } = await load();
    const host = fakeWindowHalf(relay, () => ({
      ok: true,
      status: 200,
      json: { output: {} },
      text: "",
    }));
    windowWithApi().opencode = { postMessage: (payload) => host.post(payload) };
    const transport = bridge.createEmbedTransport();

    // Over 1 MiB of JSON: `BRIDGE_INSTALL_JS` would drop it silently, so the page
    // refuses it instead of waiting for an answer that cannot come.
    const error: unknown = await transport
      .fetchImpl("/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ patch: { pad: "x".repeat(1024 * 1024) } }),
      })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );
    expect(error).toBeInstanceOf(client.DashboardError);
    expect(error).toMatchObject({ code: "bad-request", status: 400, message: "Malformed request" });
    // Only the handshake was ever posted.
    expect(host.posted).toEqual([{ protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" }]);
  });
});

/**
 * The embedded app itself: the same `App` the browser mounts, with the one
 * `embedded` prop set.
 *
 * Everything a test uses is imported after the file-level `vi.resetModules()`
 * in the same generation, so the renderer, the reactive core and the app share
 * one Solid instance; a statically imported `render` would be a second copy.
 * The client is a fake: these tests are about what the app decides to read and
 * where it goes, not about the transport, which the suite above covers against
 * the real bridge.
 */
describe("the embedded app", () => {
  interface AppModules {
    render: typeof import("solid-js/web").render;
    createComponent: typeof import("solid-js").createComponent;
    App: typeof import("../src/ui/app.js").App;
    navigation: typeof import("../src/ui/embed/navigation.js");
  }

  async function loadApp(): Promise<AppModules> {
    // Sequential, not parallel: solid-js/web imports solid-js itself, and two
    // concurrent loads of the same specifier can settle as two instances.
    const web = await import("solid-js/web");
    const solid = await import("solid-js");
    const app = await import("../src/ui/app.js");
    const navigation = await import("../src/ui/embed/navigation.js");
    return {
      render: web.render,
      createComponent: solid.createComponent,
      App: app.App,
      navigation,
    };
  }

  function quotaSnapshot(): QuotaSnapshot {
    return {
      generatedAtMs: 0,
      stale: false,
      timeZone: "UTC",
      providers: { cards: [], enabledProviders: "auto", polledAtMs: 0 },
    };
  }

  function fakeClient(overrides: Record<string, unknown> = {}): DashboardClient {
    return {
      connection: () => "live",
      onConnectionChange: () => () => {},
      subscribe: () => () => {},
      setActiveView: async () => {},
      health: vi.fn(async () => ({
        app: "opencode-quota-gui",
        contractVersion: DASHBOARD_CONTRACT_VERSION,
        version: "1.5.0",
        build: "abc1234",
      })),
      settings: vi.fn(async () => settingsSnapshot()),
      quota: vi.fn(async () => quotaSnapshot()),
      home: vi.fn(async () => quotaSnapshot()),
      ...overrides,
    } as unknown as DashboardClient;
  }

  /** How many times a mocked method was called. */
  function calls(fn: unknown): number {
    return (fn as { mock?: { calls: unknown[][] } }).mock?.calls.length ?? 0;
  }

  function mount(
    modules: AppModules,
    client: DashboardClient,
    options: { embedded?: boolean; path?: string } = {},
  ): { target: HTMLElement; dispose: () => void } {
    const target = document.createElement("div");
    document.body.append(target);
    const dispose = modules.render(
      () =>
        modules.createComponent(modules.App, {
          client,
          location: parseLocation(options.path ?? "/quota", DEFAULT_RANGE_KEY),
          embedded: options.embedded ?? true,
        }),
      target,
    );
    return { target, dispose };
  }

  /** The settings gear marks the route in the top bar. */
  function settingsOpen(target: HTMLElement): boolean {
    return target.querySelector('a[aria-label="Settings"][aria-current="page"]') !== null;
  }

  it("opens the route the window sent before the app mounted", async () => {
    const modules = await loadApp();
    modules.navigation.deliverNavigate("/settings");

    const { target, dispose } = mount(modules, fakeClient());

    expect(settingsOpen(target)).toBe(true);
    dispose();
  });

  it("follows a route the window sends after mount", async () => {
    const modules = await loadApp();
    const { target, dispose } = mount(modules, fakeClient());
    expect(settingsOpen(target)).toBe(false);

    modules.navigation.deliverNavigate("/settings");

    expect(settingsOpen(target)).toBe(true);
    dispose();
  });

  it("waits for the first settings read before mounting Quota", async () => {
    const modules = await loadApp();
    let answerSettings: (value: SettingsSnapshot) => void = () => {};
    const settings = new Promise<SettingsSnapshot>((resolve) => {
      answerSettings = resolve;
    });
    const client = fakeClient({ settings: vi.fn(() => settings) });

    const { target, dispose } = mount(modules, client);
    // The loader is drawn, and no card read starts from synthesized defaults.
    expect(target.querySelector('[aria-label="Loading providers"]')).not.toBeNull();
    expect(calls(client.quota)).toBe(0);

    answerSettings(settingsSnapshot());
    // The Quota route replaces the loader only once a real payload exists...
    await vi.waitFor(() =>
      expect(target.querySelector('[aria-label="Loading providers"]')).toBeNull(),
    );
    // ...and then performs its own read.
    await vi.waitFor(() => expect(calls(client.quota)).toBeGreaterThan(0));
    dispose();
  });

  it("re-runs settings, health and the active route from Retry", async () => {
    const modules = await loadApp();
    const health = vi.fn(async () => {
      throw new Error("no answer");
    });
    const client = fakeClient({ health });
    const { target, dispose } = mount(modules, client);

    // A failed health read is a stale panel with a keyboard-reachable retry.
    await vi.waitFor(() => expect(target.querySelector(".qg-stale__retry")).not.toBeNull());
    const before = {
      settings: calls(client.settings),
      quota: calls(client.quota),
      health: calls(health),
    };

    target.querySelector<HTMLButtonElement>(".qg-stale__retry")?.click();

    await vi.waitFor(() => {
      expect(calls(client.settings)).toBe(before.settings + 1);
      expect(calls(health)).toBe(before.health + 1);
      expect(calls(client.quota)).toBeGreaterThan(before.quota);
    });
    // 1.4.0's Retry forced a quota refresh, not just a plain re-read.
    expect(client.quota).toHaveBeenCalledWith({ refresh: true });
    dispose();
  });

  it("clears the display-settings label when Retry's settings read applies", async () => {
    const modules = await loadApp();
    let pushConnection: (state: ConnectionState) => void = () => {};
    const settings = vi
      .fn()
      .mockResolvedValueOnce(settingsSnapshot())
      .mockRejectedValueOnce(new Error("settings read failed"))
      .mockResolvedValue(settingsSnapshot());
    const client = fakeClient({
      settings,
      onConnectionChange: (listener: (state: ConnectionState) => void) => {
        pushConnection = listener;
        return () => {};
      },
    });
    const { target, dispose } = mount(modules, client);
    await vi.waitFor(() => expect(calls(settings)).toBe(1));

    // A reconnect re-reads settings and that read fails: the payload is
    // last-known, so the panel says it may be stale.
    pushConnection("reconnecting");
    pushConnection("live");
    await vi.waitFor(() => expect(calls(settings)).toBe(2));
    await vi.waitFor(() =>
      expect(target.querySelector(".qg-stale")?.textContent).toBe("Display settings may be stale"),
    );

    target.querySelector<HTMLButtonElement>(".qg-stale__retry")?.click();

    // The applied retry is fresh for this reconnect epoch, so the label goes;
    // without anchoring it the epoch comparison would keep it up forever.
    await vi.waitFor(() => expect(target.querySelector(".qg-stale")).toBeNull());
    dispose();
  });

  it("keeps the browser's own stale order when not embedded", async () => {
    const modules = await loadApp();
    const settings = vi.fn(async () => {
      throw new Error("settings read failed");
    });
    const client = fakeClient({ settings });
    // The browser page, on Settings: it never names the display settings; that
    // wording is the 1.4.0 panel's, selected by `embedded`.
    const { target, dispose } = mount(modules, client, { embedded: false, path: "/settings" });

    await vi.waitFor(() => expect(target.querySelector(".qg-stale")).not.toBeNull());
    expect(target.querySelector(".qg-stale")?.textContent).toBe("Data may be stale");
    dispose();
  });
});
