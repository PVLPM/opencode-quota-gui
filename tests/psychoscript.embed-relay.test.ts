import { describe, expect, it } from "vitest";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeRequest,
  type EmbedBridgeResponse,
} from "../src/contracts/embed-bridge-protocol.js";
import type { DashboardRpcRequest } from "../src/psychoscript/data/rpc.js";
import { createEmbedRelay, RELAY_METHODS } from "../src/psychoscript/embed/relay.js";
import { DashboardRpc } from "../src/rpc.js";

/**
 * The relay the embedded dashboard reads through.
 *
 * It is the one place a page can reach the server from, so what it refuses
 * matters as much as what it answers: only its own allowlist, only with the
 * options the method carries, and always with the id the page minted. The cases
 * below pin those three, plus the two failure shapes the page's decoders already
 * know — the RPC route's `RpcError` body, and a call that never reached a server.
 *
 * Nothing here waits on a clock: the collector's `next()` resolves when the
 * relay posts, which is the event under test.
 */

interface Collector {
  post(message: EmbedBridgeResponse): void;
  take(): Promise<EmbedBridgeResponse>;
  readonly posted: EmbedBridgeResponse[];
}

/** Collects what the relay posts, and hands back each answer when it arrives. */
function relayed(): Collector {
  const posted: EmbedBridgeResponse[] = [];
  let wake: (() => void) | undefined;
  return {
    posted,
    post(message: EmbedBridgeResponse): void {
      posted.push(message);
      const resume = wake;
      wake = undefined;
      resume?.();
    },
    async take(): Promise<EmbedBridgeResponse> {
      if (posted.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      const message = posted.shift();
      if (message === undefined) throw new Error("the relay posted nothing");
      return message;
    },
  };
}

function request(id: string, method: string, input?: unknown): EmbedBridgeRequest {
  return {
    protocol: EMBED_BRIDGE_PROTOCOL,
    kind: "request",
    id,
    method,
    ...(input === undefined ? {} : { input }),
  };
}

/** One recorded host call. */
interface Call {
  readonly rpcId: string;
  readonly method: string;
  readonly input: unknown;
  readonly options: { readonly directory?: string; readonly timeout?: number } | undefined;
}

function fakeRequest(answer: ServerResponse): { request: DashboardRpcRequest; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    request: async (rpcId, method, input, options) => {
      calls.push({ rpcId, method, input, options });
      return answer;
    },
  };
}

describe("the embedded dashboard's relay", () => {
  it("relays every method the dashboard client calls, and nothing else", () => {
    const declared = Object.keys(DashboardRpc.methods);
    for (const method of RELAY_METHODS) {
      // A method this plugin does not declare cannot be answered by the host at all.
      expect(declared).toContain(method);
    }
    // The three the relay withholds are window-level, not page-level.
    expect(RELAY_METHODS).not.toContain("watch");
    expect(RELAY_METHODS).not.toContain("diagnostics");
    expect(RELAY_METHODS).not.toContain("cacheObserverHistory");
  });

  it("answers each request under the id it carried, in the order the host answered", async () => {
    const pending: Array<(response: ServerResponse) => void> = [];
    const request_: DashboardRpcRequest = (_rpcId, _method, input) =>
      new Promise<ServerResponse>((resolve) => {
        pending.push(resolve);
        void input;
      });
    const sink = relayed();
    const relay = createEmbedRelay({ request: request_, post: sink.post });

    relay.receive(request("first", "health", {}));
    relay.receive(request("second", "quota", {}));

    // The second answer first: correlation is the id's, not the arrival order's.
    pending[1]?.({ ok: true, status: 200, json: { providers: "second" }, text: "" });
    pending[0]?.({ ok: true, status: 200, json: { app: "first" }, text: "" });

    const one = await sink.take();
    const two = await sink.take();
    expect([one.id, two.id]).toEqual(["second", "first"]);
    expect(one.body).toEqual({ providers: "second" });
    expect(two.body).toEqual({ app: "first" });
    expect(one).toMatchObject({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "response", status: 200 });
  });

  it("passes a heavy read the deadline its method carries and a light one none", async () => {
    const fake = fakeRequest({ ok: true, status: 200, json: {}, text: "" });
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("a", "usage", { range: "7d" }));
    await sink.take();
    relay.receive(request("b", "quota", {}));
    await sink.take();

    expect(fake.calls[0]).toMatchObject({
      rpcId: "opencode-quota-gui.dashboard",
      method: "usage",
      options: { timeout: 180 },
    });
    expect(fake.calls[1]?.options).toBeUndefined();
  });

  it("turns the RPC's typed failure into the envelope the page's decoder reads", async () => {
    const fake = fakeRequest({
      ok: false,
      status: 400,
      text: "",
      json: {
        type: "config-changed",
        message: "Config changed since the last revision",
        data: { key: "dashboard.range" },
      },
    });
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("write", "saveSettings", { patch: {}, expectedRevision: "r1" }));
    const answer = await sink.take();

    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({
      error: {
        code: "config-changed",
        message: "Config changed since the last revision",
        details: { key: "dashboard.range" },
      },
    });
  });

  it("reports a call that never reached a server as the status a failed fetch has", async () => {
    const sink = relayed();
    const relay = createEmbedRelay({
      request: () => Promise.reject(new Error("no transport")),
      post: sink.post,
    });

    relay.receive(request("dead", "health", {}));
    const answer = await sink.take();

    expect(answer.status).toBe(0);
    expect(answer.body).toMatchObject({
      error: { code: "internal", message: "no transport", unreachable: true },
    });
  });

  it("refuses a method outside its allowlist without calling the host", async () => {
    const fake = fakeRequest({ ok: true, status: 200, json: {}, text: "" });
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("probe", "watch", { scope: "quota" }));
    const answer = await sink.take();

    expect(fake.calls).toHaveLength(0);
    expect(answer.id).toBe("probe");
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({
      error: {
        code: "bad-request",
        message: "The embedded dashboard sent a request this plugin does not relay",
      },
    });
  });

  it("drops a payload that is not a request of this protocol, and answers none", () => {
    const fake = fakeRequest({ ok: true, status: 200, json: {}, text: "" });
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(undefined);
    relay.receive(null);
    relay.receive("health");
    relay.receive({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "event", event: {} });
    relay.receive({ protocol: 99, kind: "request", id: "old", method: "health" });
    // An answer with no id correlates with nothing.
    relay.receive({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "request", method: "health" });

    expect(sink.posted).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
  });
});
