import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILD_IDENTITY } from "../src/contracts/build-identity.js";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";
import type { DashboardRpcRequest } from "../src/psychoscript/data/rpc.js";
import { createEmbedHost, type EmbedHost } from "../src/psychoscript/embed/host.js";
import { createSignalHarness } from "./helpers/psychoscript-signals.js";

/**
 * The embedded dashboard's life in the window half, against a fake host.
 *
 * Nothing here needs a browser: `createEmbedHost` only speaks the ambient
 * services, so what is pinned is the state machine it drives - the engine
 * check, the document read with its deadline, the protocol gate, the page's
 * handshake, the retry budget, a closed embed and the ways it declines.
 *
 * Time is owned: the backoff runs on `vi.useFakeTimers`, and every wait is
 * advanced explicitly. No test sleeps.
 */

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Lets every pending microtask run, so an awaited read settles. */
async function flush(times = 8): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

interface FakeEmbeds {
  readonly embeds: EmbedsService;
  readonly posted: Array<{ readonly id: string; readonly payload: unknown }>;
  readonly created: EmbedCreateOptions[];
  readonly closedIds: string[];
  /** Fires `Embeds.Changed`, as the host does when an embed's state moves. */
  changed(id: string): void;
  /** Delivers one message the page posted, as `Embeds.Message` would. */
  send(from: string, payload: unknown): void;
  /** What the next `PostMessage` answers: the host refuses with `false`. */
  accept(accepted: boolean): void;
  /** What `Embeds.State` reports for the next read. */
  status(next: EmbedState["status"]): void;
  /** Whether a `Disconnect` was called on the message signal. */
  readonly messageDisconnects: number;
}

function fakeEmbeds(
  options: {
    readonly available?: () => boolean;
    readonly create?: (opts?: EmbedCreateOptions) => Promise<string>;
  } = {},
): FakeEmbeds {
  const posted: Array<{ readonly id: string; readonly payload: unknown }> = [];
  const created: EmbedCreateOptions[] = [];
  const closedIds: string[] = [];
  const changedSignal = createSignalHarness<[string]>();
  let listener: ((from: string, payload: unknown) => void) | undefined;
  let accepted = true;
  let status: EmbedState["status"] = "ready";
  let disconnects = 0;
  const embeds = {
    Available: () => options.available?.() ?? true,
    CreateAsync: (opts?: EmbedCreateOptions) => {
      created.push({ ...opts });
      return options.create?.(opts) ?? Promise.resolve(`embed-${created.length}`);
    },
    PostMessage: (id: string, payload: unknown) => {
      if (!accepted) return false;
      posted.push({ id, payload });
      return true;
    },
    Close: (id: string) => {
      closedIds.push(id);
    },
    State: () =>
      ({
        status,
        url: "",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      }) satisfies EmbedState,
    Message: {
      Connect: (callback: (from: string, payload: unknown) => void) => {
        listener = callback;
        return {
          Connected: true,
          Disconnect: () => {
            disconnects += 1;
          },
        };
      },
    },
    Changed: changedSignal.signal,
  };
  return {
    // SAFETY: the host only calls the members `EmbedsService` declares, and each
    // one above has the shape the contract gives it.
    embeds: embeds as unknown as EmbedsService,
    posted,
    created,
    closedIds,
    changed(id) {
      changedSignal.emit(id);
    },
    send(from, payload) {
      listener?.(from, payload);
    },
    accept(next) {
      accepted = next;
    },
    status(next) {
      status = next;
    },
    get messageDisconnects() {
      return disconnects;
    },
  };
}

/** The embed document the server answers with, stating this bridge protocol. */
const EMBED_DOCUMENT = `<!doctype html><html><head><meta name="opencode-quota-embed-protocol" content="${EMBED_BRIDGE_PROTOCOL}"></head><body><div id="root"></div></body></html>`;

function documentAnswer(document = EMBED_DOCUMENT): ServerResponse {
  return {
    ok: true,
    status: 200,
    json: { output: { document, identity: BUILD_IDENTITY } },
    text: "",
  };
}

/** One recorded host call. */
interface Call {
  readonly rpcId: string;
  readonly method: string;
  readonly input: unknown;
  readonly options: { readonly directory?: string; readonly timeout?: number } | undefined;
}

/** The host, its fakes, and the seams it fires. */
function host(
  options: {
    readonly available?: () => boolean;
    readonly create?: (opts?: EmbedCreateOptions) => Promise<string>;
    readonly connected?: () => boolean | undefined;
    readonly request?: DashboardRpcRequest;
    readonly initialPath?: string;
  } = {},
) {
  const embeds = fakeEmbeds({ available: options.available, create: options.create });
  const fired = deferred<void>();
  const warns: string[] = [];
  const copies: string[] = [];
  const calls: Call[] = [];
  const request: DashboardRpcRequest =
    options.request ??
    (async (rpcId, method, input, requestOptions) => {
      calls.push({ rpcId, method, input, options: requestOptions });
      return documentAnswer();
    });
  const instance: EmbedHost = createEmbedHost({
    embeds: embeds.embeds,
    request,
    connectedNow: options.connected ?? (() => undefined),
    warn: (message) => {
      warns.push(message);
    },
    fire: () => fired.resolve(),
    copy: (text) => {
      copies.push(text);
    },
    ...(options.initialPath === undefined ? {} : { initialPath: options.initialPath }),
  });
  return { embeds, instance, fired, warns, copies, calls };
}

/** A request helper that records what it was called with. */
function recordingRequest(answer: () => ServerResponse): {
  request: DashboardRpcRequest;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    request: async (rpcId, method, input, options) => {
      calls.push({ rpcId, method, input, options });
      return answer();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the embedded dashboard's host", () => {
  it("declines when the host has no embed engine", async () => {
    const { embeds, instance } = host({ available: () => false });

    expect(instance.id()).toBeUndefined();
    await flush();

    expect(instance.state()).toBe("failed");
    expect(instance.failure()).toBe("unavailable");
    expect(embeds.created).toHaveLength(0);
  });

  it("asks for the document with the one deadline it carries", async () => {
    const recorded = recordingRequest(() => documentAnswer());
    const { instance } = host({ request: recorded.request });

    instance.id();
    await flush();

    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]).toMatchObject({
      method: "embedDocument",
      input: {},
      options: { timeout: 30 },
    });
  });

  it("creates the page from the document, on 1.4.0's background and nothing else", async () => {
    const { embeds, instance } = host();

    expect(instance.id()).toBeUndefined();
    await flush();
    expect(embeds.created).toHaveLength(1);
    expect(embeds.created[0]).toMatchObject({
      html: EMBED_DOCUMENT,
      title: "Quota & Usage",
      backgroundColor: "#0a0a0a",
    });
    // No injected sheet and no theme: the page is fixed dark and carries its
    // own stylesheet.
    expect(embeds.created[0]).not.toHaveProperty("css");

    expect(instance.state()).toBe("ready");
    expect(instance.id()).toBe("embed-1");
  });

  it("refuses a page that speaks another bridge protocol", async () => {
    const { embeds, instance } = host({
      request: async () =>
        documentAnswer(
          `<!doctype html><html><head><meta name="opencode-quota-embed-protocol" content="1"></head></html>`,
        ),
    });

    instance.id();
    await flush();

    expect(instance.state()).toBe("failed");
    expect(instance.failure()).toBe("protocol");
    expect(embeds.created).toHaveLength(0);
  });

  it("refuses a page that states no protocol at all", async () => {
    const { embeds, instance } = host({
      request: async () => documentAnswer("<!doctype html><html></html>"),
    });

    instance.id();
    await flush();

    expect(instance.failure()).toBe("protocol");
    expect(embeds.created).toHaveLength(0);
  });

  it("answers the page's ready handshake with host, connection and the queued route", async () => {
    const { embeds, instance } = host({
      connected: () => true,
      initialPath: "/session/ses_1",
    });
    instance.id();
    await flush();
    expect(embeds.posted).toHaveLength(0);

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });

    expect(embeds.posted.map(({ payload }) => payload)).toEqual([
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "host", version: BUILD_IDENTITY.version },
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: true },
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "navigate", path: "/session/ses_1" },
    ]);
  });

  it("sends a connection message at ready even when no edge has arrived", async () => {
    const { embeds, instance } = host({ connected: () => undefined });
    instance.id();
    await flush();

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });

    // Nothing known is not connected: the page is told false rather than left
    // on "Connecting…" forever.
    expect(embeds.posted[1]?.payload).toEqual({
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "connection",
      connected: false,
    });
  });

  it("sends the connection on every edge it is given", async () => {
    const { embeds, instance } = host();
    instance.id();
    await flush();
    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });
    embeds.posted.length = 0;

    instance.connected(false);
    instance.connected(true);

    expect(embeds.posted.map(({ payload }) => payload)).toEqual([
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: false },
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: true },
    ]);
  });

  it("queues a navigation until the page is ready, then sends the latest one", async () => {
    const { embeds, instance } = host();
    instance.id();
    await flush();

    instance.navigate("/quota");
    instance.navigate("/session/ses_9");
    expect(embeds.posted).toHaveLength(0);

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });
    const navigations = embeds.posted.filter(
      ({ payload }) => (payload as { kind?: string }).kind === "navigate",
    );
    expect(navigations.map(({ payload }) => payload)).toEqual([
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "navigate", path: "/session/ses_9" },
    ]);

    // Ready: a later route goes straight through.
    instance.navigate("/quota");
    expect(embeds.posted.at(-1)?.payload).toEqual({
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "navigate",
      path: "/quota",
    });
  });

  it("copies the page's text through the host, and drops a malformed copy", async () => {
    const { embeds, instance, copies } = host();
    instance.id();
    await flush();

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "copy", text: "copied" });
    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "copy", text: 7 });
    embeds.send("embed-2", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "copy", text: "other" });

    expect(copies).toEqual(["copied"]);
  });

  it("backs off 1, 2, 4, 8 and 15 seconds, then shows the notice, and Retry starts over", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { instance } = host({
      request: async () => {
        calls += 1;
        throw new Error("rpc.unavailable");
      },
    });

    instance.id();
    await flush();
    expect(instance.state()).toBe("waiting");
    expect(calls).toBe(1);

    // Each silent failure waits the next delay, and the attempt runs at the
    // end of the earlier ones.
    for (const [index, delay] of [1_000, 2_000, 4_000, 8_000].entries()) {
      await vi.advanceTimersByTimeAsync(delay);
      expect(calls).toBe(index + 2);
      expect(instance.state()).toBe("waiting");
    }
    // The fifth wait is the grace period before the notice: no sixth attempt.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toBe(5);
    expect(instance.state()).toBe("failed");
    expect(instance.failure()).toBe("server");

    // Retry empties the budget: the next attempt runs at once.
    instance.retry();
    await flush();
    expect(calls).toBe(6);
    expect(instance.state()).toBe("waiting");
  });

  it("retries at once on a plugin reload, without advancing a timer", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { embeds, instance } = host({
      request: async () => {
        calls += 1;
        if (calls === 1) throw new Error("rpc.unavailable");
        return documentAnswer();
      },
    });

    instance.id();
    await flush();
    expect(instance.state()).toBe("waiting");
    expect(embeds.created).toHaveLength(0);

    instance.pluginUpdated();
    await flush();

    // The timer it was waiting on is gone and the fresh attempt already made
    // the page: a plugin reload is a signal, not a guess at a delay.
    expect(embeds.created).toHaveLength(1);
    expect(instance.state()).toBe("ready");
  });

  it("drops a document that arrives after the window went, and creates nothing", async () => {
    const answer = deferred<ServerResponse>();
    const { embeds, instance, warns } = host({ request: () => answer.promise });

    instance.id();
    instance.dispose();
    answer.resolve(documentAnswer());
    // The request's own promise settles after the host's continuation on it
    // has run: no tick is counted, the read itself is awaited.
    await answer.promise;

    expect(embeds.created).toHaveLength(0);
    expect(warns).toEqual([]);
    expect(instance.state()).toBe("idle");
  });

  it("closes a create that resolves after a restart instead of drawing it", async () => {
    const creates: Deferred<string>[] = [];
    let documents = 0;
    const { embeds, instance } = host({
      request: async () => {
        documents += 1;
        return documentAnswer();
      },
      create: () => {
        const next = deferred<string>();
        creates.push(next);
        return next.promise;
      },
    });

    instance.id();
    await flush();
    expect(creates).toHaveLength(1);

    // A plugin reload replaces the attempt: the first create is no longer the
    // page this window waits for.
    instance.pluginUpdated();
    await flush();
    expect(documents).toBe(2);
    expect(creates).toHaveLength(2);

    creates[0]?.resolve("embed-old");
    await creates[0]?.promise;
    expect(embeds.closedIds).toEqual(["embed-old"]);
    expect(instance.id()).toBeUndefined();

    creates[1]?.resolve("embed-new");
    await creates[1]?.promise;
    expect(instance.id()).toBe("embed-new");
    expect(instance.state()).toBe("ready");
  });

  it("recreates a closed embed on the next drawn frame", async () => {
    const { embeds, instance } = host();
    expect(instance.id()).toBeUndefined();
    await flush();
    expect(instance.id()).toBe("embed-1");

    embeds.status("closed");
    embeds.changed("embed-1");

    // Nothing is created from the close itself: the panel is not drawn at that
    // instant, so the surface waits for its next frame.
    expect(instance.state()).toBe("loading");
    expect(embeds.created).toHaveLength(1);

    expect(instance.id()).toBeUndefined();
    await flush();
    expect(embeds.created).toHaveLength(2);
    expect(instance.id()).toBe("embed-2");
  });

  it("drops a refused page and recreates it with a fresh relay", async () => {
    const relayAnswer = deferred<ServerResponse>();
    const { embeds, instance } = host({
      request: (_rpcId, method) =>
        method === "embedDocument" ? Promise.resolve(documentAnswer()) : relayAnswer.promise,
    });

    instance.id();
    await flush();
    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });

    // The host stops taking messages, as a closed embed does: the relay's
    // answer is refused, even as a terminal error, so the surface is dropped.
    embeds.accept(false);
    embeds.send("embed-1", {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "request",
      id: "r1",
      method: "health",
      input: {},
    });
    relayAnswer.resolve({ ok: true, status: 200, json: { output: {} }, text: "" });
    await relayAnswer.promise;

    expect(instance.state()).toBe("loading");
    expect(embeds.closedIds).toEqual(["embed-1"]);

    // The next frame builds a new page, and its relay answers again: the
    // aborted one belonged to the embed that closed.
    embeds.accept(true);
    instance.id();
    await flush();
    expect(embeds.created).toHaveLength(2);
    expect(instance.id()).toBe("embed-2");
  });

  it("ignores a change for another embed and a change that is not a close", async () => {
    const { embeds, instance } = host();
    instance.id();
    await flush();

    embeds.changed("embed-9");
    expect(instance.state()).toBe("ready");

    embeds.status("ready");
    embeds.changed("embed-1");
    expect(instance.state()).toBe("ready");
  });

  it("releases the message signal and the embed on dispose", async () => {
    const { embeds, instance } = host();
    instance.id();
    await flush();
    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });

    instance.dispose();

    expect(embeds.closedIds).toEqual(["embed-1"]);
    expect(embeds.messageDisconnects).toBe(1);
    expect(instance.state()).toBe("idle");
  });
});
