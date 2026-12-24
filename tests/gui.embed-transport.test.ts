import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";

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

/** The window half's success answer: one method's output as packed text. */
function packedAnswer(value: unknown): ServerResponse {
  const text = JSON.stringify(value) ?? "null";
  return {
    ok: true,
    status: 200,
    json: {
      output: {
        encoding: "gzip-base64",
        data: gzipSync(Buffer.from(text, "utf8")).toString("base64"),
      },
    },
    text: "",
  };
}

/** What the host does with a payload the page posted: hand it to the relay. */
function fakeWindowHalf(relay: RelayModule, answer: (method: string) => ServerResponse) {
  const posted: unknown[] = [];
  const delivered: unknown[] = [];
  const instance = relay.createEmbedRelay({
    // The relay wraps every page request in one `embedRead`; the test's answer
    // is still chosen by the inner method the page asked for.
    request: async (_rpcId, _method, input) =>
      answer((input as { method?: string } | undefined)?.method ?? ""),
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
    const host = fakeWindowHalf(relay, () => packedAnswer({ contractVersion: 22 }));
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
    const host = fakeWindowHalf(relay, () => packedAnswer({ contractVersion: 22 }));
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
    const host = fakeWindowHalf(relay, () => packedAnswer(health));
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
    const host = fakeWindowHalf(relay, () => packedAnswer({ contractVersion: 22, padding: big }));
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
    const host = fakeWindowHalf(relay, () => packedAnswer({ contractVersion: 22 }));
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
    const host = fakeWindowHalf(relay, () => packedAnswer({}));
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

    /** One packed body, split into `count` slices as the window half sends it. */
    function packedParts(value: unknown, count = 1): string[] {
      const data = gzipSync(Buffer.from(JSON.stringify(value), "utf8")).toString("base64");
      const size = Math.ceil(data.length / count);
      return Array.from({ length: count }, (_, index) =>
        data.slice(index * size, (index + 1) * size),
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
      deliver("chunk", "embed-99", { index: 0, total: 1, part: packedParts({})[0] });
      deliver("response", "embed-99", { status: 200, chunks: 1 });
      deliver("chunk", "embed-1", { index: 0, total: 1, part: packedParts({ a: 1 })[0] });
      deliver("response", "embed-1", { status: 200, chunks: 1 });
      const body = (await (await answer).json()) as unknown;
      expect(body).toEqual({ a: 1 });
    });

    it("keeps two interleaved bodies apart", async () => {
      const { transport } = await page();
      const first = transport.fetchImpl("/api/v1/health");
      const second = transport.fetchImpl("/api/v1/quota");
      const one = packedParts({ who: "one" }, 2);
      const two = packedParts({ who: "two" }, 2);
      deliver("chunk", "embed-1", { index: 0, total: 2, part: one[0] });
      deliver("chunk", "embed-2", { index: 0, total: 2, part: two[0] });
      deliver("chunk", "embed-2", { index: 1, total: 2, part: two[1] });
      deliver("chunk", "embed-1", { index: 1, total: 2, part: one[1] });
      deliver("response", "embed-2", { status: 200, chunks: 2 });
      deliver("response", "embed-1", { status: 200, chunks: 2 });
      expect(await (await first).json()).toEqual({ who: "one" });
      expect(await (await second).json()).toEqual({ who: "two" });
    });

    it("refuses a body that is not gzip", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      const notGzip = Buffer.from("this is not gzip", "utf8").toString("base64");
      deliver("chunk", "embed-1", { index: 0, total: 1, part: notGzip });
      deliver("response", "embed-1", { status: 200, chunks: 1 });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });

    it("refuses a part that is not base64", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-1", { index: 0, total: 1, part: "!!!!not base64!!!!" });
      deliver("response", "embed-1", { status: 200, chunks: 1 });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });

    it("rejects an answer still inflating when the page closes", async () => {
      const { transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      deliver("chunk", "embed-1", { index: 0, total: 1, part: packedParts({ a: 1 })[0] });
      deliver("response", "embed-1", { status: 200, chunks: 1 });
      // The body is decoded off the message event, so the close lands first.
      transport.dispose();
      await expect(answer).rejects.toThrow("closed");
    });

    it("refuses a short gzip stream", async () => {
      const { client, transport } = await page();
      const answer = transport.fetchImpl("/api/v1/health");
      const complete = packedParts({ a: 1 })[0] ?? "";
      // Cut the gzip trailer: the stream ends before it says it did.
      const short = Buffer.from(complete, "base64").subarray(0, -8).toString("base64");
      deliver("chunk", "embed-1", { index: 0, total: 1, part: short });
      deliver("response", "embed-1", { status: 200, chunks: 1 });
      await expect(answer).rejects.toBeInstanceOf(client.DashboardError);
    });
  });

  it("refuses a request the page's own bridge would drop", async () => {
    const { bridge, client, relay } = await load();
    const host = fakeWindowHalf(relay, () => packedAnswer({}));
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

describe("the page's deadlines and reset", () => {
  /** A host that takes every post and never answers. */
  async function silentHost() {
    const { bridge, client } = await load();
    const posted: Array<{ kind: string; id?: string; method?: string }> = [];
    windowWithApi().opencode = {
      // SAFETY: the transport posts only bridge messages, which all have a kind.
      postMessage: (payload) => posted.push(payload as { kind: string }),
    };
    const transport = bridge.createEmbedTransport();
    const outcome = (promise: Promise<unknown>) => {
      // SAFETY: undefined until the request is rejected.
      const result = { error: undefined as Error | undefined, settled: false };
      promise.then(
        () => {
          result.settled = true;
        },
        (error: Error) => {
          result.settled = true;
          result.error = error;
        },
      );
      return result;
    };
    return { bridge, client, transport, posted, outcome };
  }

  it("expires an unanswered request, frees its slot and ignores a late answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { client, transport, posted, outcome } = await silentHost();
      const settings = outcome(transport.fetchImpl("/api/v1/settings"));
      const quota = outcome(transport.fetchImpl("/api/v1/quota"));
      const usage = outcome(transport.fetchImpl("/api/v1/usage?range=1d"));
      const rest = Array.from({ length: 30 }, () => outcome(transport.fetchImpl("/api/v1/health")));

      await vi.advanceTimersByTimeAsync(19_999);
      expect(settings.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settings.error).toBeInstanceOf(client.DashboardError);
      expect(settings.error).toMatchObject({
        status: 500,
        message: "OpenCode did not answer in time. Retry.",
      });
      expect(rest.every((entry) => entry.settled)).toBe(true);
      expect(quota.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(quota.settled).toBe(true);
      expect(usage.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(315_000);
      expect(usage.settled).toBe(true);

      window.dispatchEvent(
        new CustomEvent("opencode:message", {
          detail: {
            protocol: EMBED_BRIDGE_PROTOCOL,
            kind: "response",
            id: "embed-1",
            status: 200,
          },
        }),
      );
      // Every slot came back: a new request goes straight out.
      const before = posted.length;
      outcome(transport.fetchImpl("/api/v1/health"));
      expect(posted).toHaveLength(before + 1);
      transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits past the host's 180 s for a delete, which a reset keeps", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { transport, outcome } = await silentHost();
      const deletion = outcome(
        transport.fetchImpl("/api/v1/imported-history/delete", { method: "POST", body: "{}" }),
      );
      transport.reset();
      await vi.advanceTimersByTimeAsync(199_999);
      expect(deletion.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(deletion.settled).toBe(true);
      transport.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects pending and queued reads on reset, keeps writes and tells the window", async () => {
    const { transport, posted, outcome } = await silentHost();
    const write = outcome(transport.fetchImpl("/api/v1/settings", { method: "PUT", body: "{}" }));
    // 31 reads fill the 32 slots with the write; the rest queue in the page.
    const reads = Array.from({ length: 40 }, () =>
      outcome(transport.fetchImpl("/api/v1/settings")),
    );

    transport.reset();
    await Promise.resolve();
    await Promise.resolve();

    expect(reads.every((entry) => entry.settled && entry.error !== undefined)).toBe(true);
    expect(write.settled).toBe(false);
    expect(posted.filter((message) => message.kind === "reset")).toHaveLength(1);
    // Nothing queued goes out after the reset, and the slots are free again.
    const before = posted.length;
    outcome(transport.fetchImpl("/api/v1/health"));
    expect(posted).toHaveLength(before + 1);
    transport.dispose();
  });
});
