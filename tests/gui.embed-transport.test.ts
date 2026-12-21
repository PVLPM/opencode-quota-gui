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
  vi.resetModules();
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
