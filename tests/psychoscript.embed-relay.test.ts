import { describe, expect, it, vi } from "vitest";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeMessage,
  type EmbedBridgeRequest,
  type EmbedBridgeResponse,
} from "../src/contracts/embed-bridge-protocol.js";
import { EMBED_READ_METHODS } from "../src/contracts/embed-read.js";
import type { DashboardRpcRequest } from "../src/psychoscript/data/rpc.js";
import { createEmbedRelay } from "../src/psychoscript/embed/relay.js";
import { DashboardRpc } from "../src/rpc.js";

/**
 * The relay the embedded dashboard reads through.
 *
 * It is the one place a page can reach the server from, so what it refuses
 * matters as much as what it answers: only its own allowlist, only with the
 * options the method carries, and always with the id the page minted. The cases
 * below pin those three, plus the answer shapes the page's decoders already
 * know — the RPC route's `{ output }` envelope unwrapped into the DTO, the
 * dashboard's own error vocabulary (never the host's wording), and a call that
 * never reached a server.
 *
 * Nothing here waits on a clock: the collector's `next()` resolves when the
 * relay posts, which is the event under test.
 */

/** The host cap one `Embeds.PostMessage` payload may use (bridge.rs:39-40). */
const HOST_MESSAGE_BYTES = 1024 * 1024;
/** The relay's own per-message budget: a quarter of the host's cap. */
const POST_LIMIT_BYTES = HOST_MESSAGE_BYTES / 4;

interface Collector {
  post(message: EmbedBridgeMessage): boolean;
  take(): Promise<EmbedBridgeMessage>;
  readonly posted: EmbedBridgeMessage[];
}

/** Collects what the relay posts, and hands back each answer when it arrives. */
function relayed(): Collector {
  const posted: EmbedBridgeMessage[] = [];
  let wake: (() => void) | undefined;
  return {
    posted,
    post(message: EmbedBridgeMessage): boolean {
      posted.push(message);
      const resume = wake;
      wake = undefined;
      resume?.();
      return true;
    },
    async take(): Promise<EmbedBridgeMessage> {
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

/** The collector's next message, known to be an answer. */
async function takeResponse(sink: Collector): Promise<EmbedBridgeResponse> {
  const message = await sink.take();
  if (message.kind !== "response") throw new Error(`expected a response, got ${message.kind}`);
  return message;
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

/** The RPC route's success envelope: `output === undefined ? {} : { output }`. */
function output(json: unknown): ServerResponse {
  return { ok: true, status: 200, json: { output: json }, text: "" };
}

/** One answer as the server packs it: opaque text, never a JSON tree. */
function packed(data: string): { encoding: "gzip-base64"; data: string } {
  return { encoding: "gzip-base64", data };
}

/**
 * The relay's posts for one packed answer, joined back.
 *
 * The relay only slices, so the joined parts must be the exact text the server
 * sent, and the closing answer must promise exactly the count that arrived.
 */
async function takePacked(
  sink: Collector,
): Promise<{ status: number; data: string; posted: EmbedBridgeMessage[] }> {
  const parts: string[] = [];
  const posted: EmbedBridgeMessage[] = [];
  let total = -1;
  for (;;) {
    const message = await sink.take();
    posted.push(message);
    if (message.kind === "chunk") {
      expect(message.index).toBe(parts.length);
      total = message.total;
      parts.push(message.part);
      continue;
    }
    if (message.kind !== "response") throw new Error(`expected an answer, got ${message.kind}`);
    expect(message.chunks).toBe(total);
    return { status: message.status, data: parts.join(""), posted };
  }
}

describe("the embedded dashboard's relay", () => {
  it("relays every method the dashboard client calls, and nothing else", () => {
    const declared = Object.keys(DashboardRpc.methods);
    for (const method of EMBED_READ_METHODS) {
      // A method this plugin does not declare cannot be answered by the host at all.
      expect(declared).toContain(method);
    }
    // The settings page's diagnostics read is page-level now.
    expect(EMBED_READ_METHODS).toContain("diagnostics");
    // What the relay withholds is window-level, native-only or the relay
    // itself: the page never asks for its own document, the window holds the
    // watch, the cache observer history is the native panel's, and embedRead
    // is what the relay calls instead of relaying.
    expect(EMBED_READ_METHODS).not.toContain("watch");
    expect(EMBED_READ_METHODS).not.toContain("cacheObserverHistory");
    expect(EMBED_READ_METHODS).not.toContain("embedDocument");
    expect(EMBED_READ_METHODS).not.toContain("embedRead");
  });

  it("relays the settings page's diagnostics read under its own method", async () => {
    const facts = JSON.stringify({ app: "opencode-quota-gui", contractVersion: 2 });
    const fake = fakeRequest(output(packed(facts)));
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("facts", "diagnostics", {}));
    const answer = await takePacked(sink);

    expect(fake.calls[0]).toMatchObject({
      method: "embedRead",
      input: { method: "diagnostics", input: {} },
    });
    expect(answer.data).toBe(facts);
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
    // Both answers interleave (each pauses between posts), so every message is
    // collected and then grouped by the id it carries.
    pending[1]?.(output(packed("second")));
    pending[0]?.(output(packed("first")));
    const messages: EmbedBridgeMessage[] = [];
    while (messages.filter((message) => message.kind === "response").length < 2) {
      messages.push(await sink.take());
    }

    const packedFor = (id: string): string => {
      const own = messages.filter((message) => message.id === id);
      const chunks = own.filter((message) => message.kind === "chunk");
      for (const [index, chunk] of chunks.entries()) expect(chunk.index).toBe(index);
      expect(own.find((message) => message.kind === "response")).toMatchObject({
        protocol: EMBED_BRIDGE_PROTOCOL,
        status: 200,
        chunks: chunks.length,
      });
      return chunks.map((chunk) => chunk.part).join("");
    };
    expect(packedFor("second")).toBe("second");
    expect(packedFor("first")).toBe("first");
  });

  it("unwraps the RPC's envelope and forwards only the packed text", async () => {
    const fake = fakeRequest(output(packed('{"contractVersion":22}')));
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("health", "health", {}));
    const answer = await takePacked(sink);

    expect(answer.status).toBe(200);
    expect(answer.data).toBe('{"contractVersion":22}');
    // The envelope's key never reaches the page, which would decode it as a DTO.
    expect(answer.data).not.toContain("output");
  });

  it("passes a heavy read the deadline its method carries and a light one none", async () => {
    const fake = fakeRequest(output(packed("x")));
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("a", "usage", { range: "7d" }));
    await takePacked(sink);
    relay.receive(request("b", "quota", {}));
    await takePacked(sink);

    expect(fake.calls[0]).toMatchObject({
      rpcId: "opencode-quota-gui.dashboard",
      method: "embedRead",
      input: { method: "usage", input: { range: "7d" } },
      options: { timeout: 180 },
    });
    expect(fake.calls[1]).toMatchObject({
      method: "embedRead",
      input: { method: "quota", input: {} },
    });
    expect(fake.calls[1]?.options).toBeUndefined();
  });

  it("turns a declared RPC failure into the dashboard's code, status and fixed message", async () => {
    const fake = fakeRequest({
      ok: false,
      status: 400,
      text: "",
      json: {
        type: "config-changed",
        message: "config file /home/someone not writable: EACCES",
        data: { key: "dashboard.range", secret: "never forwarded" },
      },
    });
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("write", "saveSettings", { patch: {}, expectedRevision: "r1" }));
    const answer = await takeResponse(sink);

    // The dashboard answers a revision conflict with 409, not the RPC route's 400.
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({
      error: {
        code: "config-changed",
        message: "Config changed since the last revision",
        details: { key: "dashboard.range" },
      },
    });
  });

  it("translates the RPC service's own types into the dashboard's vocabulary", async () => {
    const cases: Array<{
      readonly type: string;
      readonly status: number;
      readonly code: string;
      readonly dashboardStatus: number;
    }> = [
      // The RPC service was closed: a retry can succeed, so it is `internal`.
      { type: "rpc.unavailable", status: 400, code: "internal", dashboardStatus: 500 },
      { type: "rpc.invalid_input", status: 400, code: "bad-request", dashboardStatus: 400 },
      { type: "rpc.method_not_found", status: 400, code: "bad-request", dashboardStatus: 400 },
      { type: "rpc.internal", status: 500, code: "internal", dashboardStatus: 500 },
      { type: "rpc.invalid_output", status: 500, code: "internal", dashboardStatus: 500 },
    ];
    for (const entry of cases) {
      const fake = fakeRequest({
        ok: false,
        status: entry.status,
        text: "",
        json: { type: entry.type, message: "host wording that must not surface" },
      });
      const sink = relayed();
      const relay = createEmbedRelay({ request: fake.request, post: sink.post });

      relay.receive(request("one", "health", {}));
      const answer = await takeResponse(sink);
      expect(answer.status).toBe(entry.dashboardStatus);
      expect(answer.body).toMatchObject({ error: { code: entry.code } });
      expect(JSON.stringify(answer.body)).not.toContain("host wording");
    }
  });

  it("never puts the host's sentence in the message", async () => {
    const fake = fakeRequest({
      ok: false,
      status: 500,
      text: "connect to 127.0.0.1:4096 failed: ECONNREFUSED",
      json: { type: "internal", message: "database corrupt at /home/someone/.local" },
    });
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("x", "health", {}));
    const answer = await takeResponse(sink);

    expect(answer.body).toEqual({
      error: { code: "internal", message: "Internal dashboard error" },
    });
  });

  it("refuses a 2xx answer that is not the RPC's envelope", async () => {
    const cases = [
      // The route's undefined output.
      {},
      // A DTO body, which is what treating `json` as data used to answer with.
      { contractVersion: 22 },
    ];
    for (const json of cases) {
      const fake = fakeRequest({ ok: true, status: 200, json, text: "" });
      const sink = relayed();
      const relay = createEmbedRelay({ request: fake.request, post: sink.post });

      relay.receive(request("bad", "health", {}));
      const answer = await takeResponse(sink);
      expect(answer.status).toBe(500);
      expect(answer.body).toEqual({
        error: { code: "internal", message: "Internal dashboard error" },
      });
    }
  });

  it("reports a call that never reached a server as the status a failed fetch has", async () => {
    const sink = relayed();
    const relay = createEmbedRelay({
      request: () => Promise.reject(new Error("no transport to /home/someone")),
      post: sink.post,
    });

    relay.receive(request("dead", "health", {}));
    const answer = await takeResponse(sink);

    expect(answer.status).toBe(0);
    expect(answer.body).toEqual({
      error: { code: "internal", message: "Internal dashboard error", unreachable: true },
    });
  });

  it("refuses a method outside its allowlist without calling the host", async () => {
    const fake = fakeRequest(output({}));
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("probe", "watch", { scope: "quota" }));
    const answer = await takeResponse(sink);

    expect(fake.calls).toHaveLength(0);
    expect(answer.id).toBe("probe");
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({
      error: { code: "bad-request", message: "Malformed request" },
    });
  });

  it("drops a payload that is not a request of this protocol, and answers none", () => {
    const fake = fakeRequest(output({}));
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

  it("bounds the id it echoes and refuses one that is already in flight", async () => {
    const pending: Array<(response: ServerResponse) => void> = [];
    const calls: string[] = [];
    const request_: DashboardRpcRequest = (_rpcId, _method, input) => {
      calls.push((input as { method: string }).method);
      return new Promise<ServerResponse>((resolve) => {
        pending.push(resolve);
      });
    };
    const sink = relayed();
    const relay = createEmbedRelay({ request: request_, post: sink.post });

    // An id longer than any request this page mints is dropped, not reflected.
    relay.receive(request("x".repeat(65), "health", {}));
    relay.receive(request("id with spaces", "health", {}));
    expect(sink.posted).toHaveLength(0);

    // A second request under an id still in flight is refused before the host is
    // asked twice.
    relay.receive(request("dup", "health", {}));
    relay.receive(request("dup", "quota", {}));
    expect(calls).toEqual(["health"]);
    const refusal = await takeResponse(sink);
    expect(refusal).toMatchObject({ id: "dup", status: 400 });

    // The first request's own answer still arrives, and its id is free again.
    pending[0]?.(output(packed("first")));
    expect((await takePacked(sink)).posted[0]?.id).toBe("dup");

    relay.receive(request("dup", "quota", {}));
    expect(calls).toEqual(["health", "quota"]);
    pending[1]?.(output(packed("second")));
    expect((await takePacked(sink)).posted[0]?.id).toBe("dup");
  });

  it("answers ids that name objects without treating them as keys", async () => {
    const fake = fakeRequest(output(packed('{"contractVersion":22}')));
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    for (const id of ["__proto__", "constructor", "prototype"]) {
      relay.receive(request(id, "health", {}));
      const answer = await takePacked(sink);
      expect(answer.posted[0]?.id).toBe(id);
      expect(answer.data).toBe('{"contractVersion":22}');
    }
    expect(fake.calls).toHaveLength(3);
  });

  it("forwards a multi-MB payload without parsing or stringifying it", async () => {
    const marker = "PAYLOADMARK";
    // Several MB of opaque text: what a large usage answer compresses to.
    const data = `${marker}${"QUJD".repeat(1_200_000)}`;
    const fake = fakeRequest(output(packed(data)));
    const sink = relayed();
    const relay = createEmbedRelay({
      request: fake.request,
      post: sink.post,
      pause: async () => undefined,
    });

    const parse = vi.spyOn(JSON, "parse");
    const stringify = vi.spyOn(JSON, "stringify");
    const parts: string[] = [];
    const messages: EmbedBridgeMessage[] = [];
    try {
      relay.receive(request("big", "usage", { range: "7d" }));
      for (;;) {
        const message = await sink.take();
        messages.push(message);
        if (message.kind === "chunk") {
          parts.push(message.part);
          continue;
        }
        expect(message).toMatchObject({ kind: "response", id: "big", status: 200 });
        break;
      }
    } finally {
      const originalStringify = JSON.stringify;
      const touchedPayload = (calls: unknown[][]): boolean =>
        calls.some((callArgs) => {
          try {
            return originalStringify(callArgs)?.includes(marker) === true;
          } catch {
            return false;
          }
        });
      const parseCalls = [...parse.mock.calls] as unknown[][];
      const stringifyCalls = [...stringify.mock.calls] as unknown[][];
      parse.mockRestore();
      stringify.mockRestore();
      // The text crossed the relay as text: no JSON codec ever saw it.
      expect(touchedPayload(parseCalls)).toBe(false);
      expect(touchedPayload(stringifyCalls)).toBe(false);
    }

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(data);
    // Every message the host receives is inside the cap it enforces.
    for (const message of messages) {
      expect(JSON.stringify(message).length).toBeLessThanOrEqual(POST_LIMIT_BYTES);
    }
    expect(sink.posted).toHaveLength(0);
  });

  it("awaits exactly one pause between consecutive posts", async () => {
    const fake = fakeRequest(output(packed("A".repeat(POST_LIMIT_BYTES * 2))));
    const sink = relayed();
    const log: string[] = [];
    const relay = createEmbedRelay({
      request: fake.request,
      post: (message) => {
        log.push("post");
        return sink.post(message);
      },
      pause: async () => {
        log.push("pause");
      },
    });

    relay.receive(request("large", "usageActivity", { range: "30d" }));
    for (;;) {
      if ((await sink.take()).kind === "response") break;
    }

    const posts = log.filter((entry) => entry === "post").length;
    expect(posts).toBeGreaterThan(2);
    // Exactly one pause between consecutive posts, never two and never none.
    expect(log.join(" ")).toBe(Array.from({ length: posts }, () => "post").join(" pause "));
  });

  it("stops posting when the page dies midway", async () => {
    let alive = true;
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const pauseEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const posted: EmbedBridgeMessage[] = [];
    const relay = createEmbedRelay({
      request: fakeRequest(output(packed("A".repeat(POST_LIMIT_BYTES * 2)))).request,
      post: (message) => {
        posted.push(message);
        return true;
      },
      alive: () => alive,
      // Not async: the relay awaits this promise itself, so its continuation is
      // queued before the test's when it resolves.
      pause: () => {
        entered();
        return paused;
      },
    });

    relay.receive(request("big", "health", {}));
    await pauseEntered;
    alive = false;
    release();
    await paused;

    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ kind: "chunk", index: 0 });
  });

  it("sends even a small answer as one chunk and its closing answer", async () => {
    const fake = fakeRequest(output(packed('{"contractVersion":22}')));
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("small", "health", {}));
    const answer = await takePacked(sink);

    expect(answer.posted).toHaveLength(2);
    expect(answer.data).toBe('{"contractVersion":22}');
  });

  it("reports a resolved answer with status 0 as unreachable, as a rejected call is", async () => {
    // `Server.RpcAsync` resolves for every outcome: when nothing answered it
    // is `{ ok: false, status: 0 }` (`opencode.d.ts:8202-8212`), not a rejection.
    const fake = fakeRequest({ ok: false, status: 0, json: undefined, text: "" });
    const sink = relayed();
    const relay = createEmbedRelay({ request: fake.request, post: sink.post });

    relay.receive(request("gone", "health", {}));
    const answer = await takeResponse(sink);

    expect(answer.status).toBe(0);
    expect(answer.body).toEqual({
      error: { code: "internal", message: "Internal dashboard error", unreachable: true },
    });
  });

  describe("when the embed stops accepting messages", () => {
    interface FailingSink {
      readonly post: (message: EmbedBridgeMessage) => boolean;
      readonly abort: () => void;
      readonly posted: EmbedBridgeMessage[];
      readonly aborts: () => number;
      readonly settled: Promise<void>;
    }

    function failingSink(
      fail: (message: EmbedBridgeMessage, call: number) => boolean,
    ): FailingSink {
      const posted: EmbedBridgeMessage[] = [];
      let calls = 0;
      let aborts = 0;
      let settle: () => void = () => undefined;
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      return {
        posted,
        aborts: () => aborts,
        settled,
        post: (message) => {
          calls += 1;
          if (fail(message, calls)) return false;
          posted.push(message);
          if (message.kind === "response" && message.status >= 500) settle();
          return true;
        },
        abort: () => {
          aborts += 1;
          settle();
        },
      };
    }

    const big = "A".repeat(POST_LIMIT_BYTES + 1024);

    async function runFailing(
      fail: (message: EmbedBridgeMessage, call: number) => boolean,
    ): Promise<FailingSink> {
      const fake = fakeRequest(output(packed(big)));
      const sink = failingSink(fail);
      const relay = createEmbedRelay({
        request: fake.request,
        post: sink.post,
        abort: sink.abort,
      });
      relay.receive(request("large", "usageActivity", { range: "30d" }));
      await sink.settled;
      return sink;
    }

    it("tells the page with a terminal error when the first chunk is refused", async () => {
      const sink = await runFailing((_message, call) => call === 1);

      expect(sink.aborts()).toBe(0);
      expect(sink.posted).toHaveLength(1);
      expect(sink.posted[0]).toMatchObject({
        kind: "response",
        id: "large",
        status: 500,
        body: { error: { code: "internal" } },
      });
    });

    it("tells the page with a terminal error when a middle chunk is refused", async () => {
      const sink = await runFailing((message) => message.kind === "chunk" && message.index === 1);

      expect(sink.aborts()).toBe(0);
      const last = sink.posted.at(-1);
      expect(last).toMatchObject({ kind: "response", id: "large", status: 500 });
      // The first chunk arrived, the second did not, and no later one follows.
      expect(sink.posted.filter((message) => message.kind === "chunk")).toHaveLength(1);
    });

    it("tells the page with a terminal error when the final answer is refused", async () => {
      const sink = await runFailing(
        (message) => message.kind === "response" && message.chunks !== undefined,
      );

      expect(sink.aborts()).toBe(0);
      expect(sink.posted.at(-1)).toMatchObject({ kind: "response", status: 500 });
      expect(sink.posted.some((message) => message.kind === "chunk")).toBe(true);
    });

    it("aborts the surface once when even the terminal error is refused", async () => {
      const sink = await runFailing(() => true);

      expect(sink.aborts()).toBe(1);
      expect(sink.posted).toHaveLength(0);
    });
  });

  describe("the heavy reads", () => {
    /**
     * A request fake that keeps every call pending until the test settles it,
     * and signals when `starts` calls have been made.
     */
    function heldRequest(starts: number): {
      readonly request: DashboardRpcRequest;
      readonly pending: Array<(response: ServerResponse) => void>;
      readonly started: Promise<void>;
    } {
      const pending: Array<(response: ServerResponse) => void> = [];
      let signalStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      return {
        pending,
        started,
        request: () =>
          new Promise<ServerResponse>((resolve) => {
            pending.push(resolve);
            if (pending.length === starts) signalStarted();
          }),
      };
    }

    it("runs two at once, queues the third and never queues a light read", async () => {
      const held = heldRequest(4);
      const sink = relayed();
      const relay = createEmbedRelay({ request: held.request, post: sink.post });

      relay.receive(request("h1", "usage", {}));
      relay.receive(request("h2", "home", {}));
      relay.receive(request("h3", "groups", {}));
      expect(held.pending).toHaveLength(2);

      // A light read goes straight through the two heavy ones.
      relay.receive(request("l1", "health", {}));
      expect(held.pending).toHaveLength(3);

      // One heavy settles, the third starts: FIFO, one for one.
      held.pending[0]?.(output({}));
      await sink.take();
      await held.started;
      expect(held.pending).toHaveLength(4);

      // Settle the rest so no slot outlives this test.
      for (const index of [1, 2, 3]) {
        held.pending[index]?.(output({}));
        await sink.take();
      }
    });

    it("drops a queued read whose page is gone, without sending it", async () => {
      let alive = true;
      const held = heldRequest(2);
      const sink = relayed();
      const relay = createEmbedRelay({
        request: held.request,
        post: sink.post,
        alive: () => alive,
      });

      relay.receive(request("h1", "usage", {}));
      relay.receive(request("h2", "home", {}));
      relay.receive(request("h3", "groups", {}));
      expect(held.pending).toHaveLength(2);

      // The embed closes while the third waits: its turn comes, and it is
      // dropped instead of being sent for a page that cannot hear it.
      alive = false;
      held.pending[0]?.(output({}));
      await sink.take();
      held.pending[1]?.(output({}));
      await sink.take();

      expect(held.pending).toHaveLength(2);
    });

    it("holds the heavy slot until the last post", async () => {
      const held = heldRequest(3);
      const sink = relayed();
      const pauses: Array<() => void> = [];
      const relay = createEmbedRelay({
        request: held.request,
        post: sink.post,
        pause: () =>
          new Promise<void>((resolve) => {
            pauses.push(resolve);
          }),
      });

      relay.receive(request("h1", "usage", {}));
      relay.receive(request("h2", "home", {}));
      relay.receive(request("h3", "groups", {}));
      expect(held.pending).toHaveLength(2);

      held.pending[0]?.(output(packed("A".repeat(POST_LIMIT_BYTES * 2))));
      // Three chunks and the closing answer: the third read waits for all four.
      for (let index = 0; index < 3; index += 1) {
        await sink.take();
        expect(held.pending).toHaveLength(2);
        pauses.shift()?.();
      }
      await sink.take();
      await held.started;
      expect(held.pending).toHaveLength(3);

      // Settle the rest so no slot outlives this test.
      for (const index of [1, 2]) {
        held.pending[index]?.(output({}));
        await sink.take();
      }
    });

    it("keeps one embed's queued read when the other embed is lost", async () => {
      const held = heldRequest(3);
      const sink = relayed();
      const panel = createEmbedRelay({ request: held.request, post: sink.post });
      panel.receive(request("h1", "usage", {}));
      panel.receive(request("h2", "home", {}));
      panel.receive(request("h3", "groups", {}));
      expect(held.pending).toHaveLength(2);

      // The dialog's embed closes: its relay is told by a refused answer.
      await new Promise<void>((lost) => {
        const dialog = createEmbedRelay({
          request: fakeRequest(output({})).request,
          post: () => false,
          abort: lost,
        });
        dialog.receive(request("l1", "health", {}));
      });

      held.pending[0]?.(output({}));
      await sink.take();
      await held.started;
      for (const index of [1, 2]) {
        held.pending[index]?.(output({}));
        await sink.take();
      }
    });

    it("frees the slot when a post is refused", async () => {
      const held = heldRequest(3);
      const relay = createEmbedRelay({
        request: held.request,
        // Every chunk is refused; the small terminal error still gets through.
        post: (message) => message.kind !== "chunk",
      });

      relay.receive(request("h1", "usage", {}));
      relay.receive(request("h2", "home", {}));
      relay.receive(request("h3", "groups", {}));
      expect(held.pending).toHaveLength(2);

      held.pending[0]?.(output(packed("A".repeat(POST_LIMIT_BYTES * 2))));
      // The refused answer ends, and the queued read takes the freed slot.
      await held.started;
      expect(held.pending).toHaveLength(3);
    });
  });
});

describe("the relay under a plugin reload, a lost answer and a reset", () => {
  it("reports an rpc.unavailable answer to the host after answering the page", async () => {
    const sink = relayed();
    const unavailable = vi.fn();
    const relay = createEmbedRelay({
      request: async () => ({
        ok: false,
        status: 400,
        json: { type: "rpc.unavailable" },
        text: "",
      }),
      post: sink.post,
      unavailable,
    });

    relay.receive(request("a", "quota", {}));

    await sink.take();
    expect(unavailable).toHaveBeenCalledTimes(1);
  });

  it("answers a call that resolves with nothing", async () => {
    const sink = relayed();
    const relay = createEmbedRelay({
      request: async () => undefined as unknown as ServerResponse,
      post: sink.post,
    });

    relay.receive(request("a", "quota", {}));

    expect(await sink.take()).toMatchObject({ kind: "response", id: "a", status: 0 });
  });

  it("drops queued heavy reads on reset, and keeps the running ones", async () => {
    const pending: Array<(response: ServerResponse) => void> = [];
    const sink = relayed();
    // The heavy slots are module state: a fresh copy starts with both free.
    vi.resetModules();
    const fresh = await import("../src/psychoscript/embed/relay.js");
    const relay = fresh.createEmbedRelay({
      request: () =>
        new Promise<ServerResponse>((resolve) => {
          pending.push(resolve);
        }),
      post: sink.post,
    });
    relay.receive(request("h1", "usage", {}));
    relay.receive(request("h2", "home", {}));
    relay.receive(request("h3", "groups", {}));
    relay.receive({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "reset" });
    // Queued after the reset: this one is wanted.
    relay.receive(request("h4", "groups", {}));

    pending[0]?.(output({}));
    await sink.take();
    pending[1]?.(output({}));
    await sink.take();
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[2]?.(output({}));
    expect(await sink.take()).toMatchObject({ id: "h4" });
    expect(pending).toHaveLength(3);
  });
});
