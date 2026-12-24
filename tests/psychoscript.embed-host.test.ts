import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILD_IDENTITY } from "../src/contracts/build-identity.js";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";
import type { DashboardRpcRequest } from "../src/psychoscript/data/rpc.js";
import { createEmbedHost, type EmbedHost, embedReports } from "../src/psychoscript/embed/host.js";
import { createSignalHarness } from "./helpers/psychoscript-signals.js";

/**
 * The embedded dashboard's life in the window half, against a fake host.
 *
 * Nothing here needs a browser: `createEmbedHost` only speaks the ambient
 * services, so what is pinned is the state machine it drives - the engine
 * check, the document read with its deadline, the protocol gate, the page's
 * handshake, the retry budget, a closed embed and the ways it declines.
 *
 * Time is owned: fake timers run the backoff, and `settle()` advances them by
 * nothing so every pending promise resolves without a tick count or a sleep.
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

/** Lets every pending promise run: zero fake milliseconds, no time passes. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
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

/** The page's half of the handshake. */
const READY = { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" };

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
    readonly setTimer?: (run: () => void, delayMs: number) => unknown;
    readonly clearTimer?: (handle: unknown) => void;
  } = {},
) {
  const embeds = fakeEmbeds({ available: options.available, create: options.create });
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
    fire: () => undefined,
    copy: (text) => {
      copies.push(text);
    },
    ...(options.initialPath === undefined ? {} : { initialPath: options.initialPath }),
    ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    ...(options.clearTimer === undefined ? {} : { clearTimer: options.clearTimer }),
  });
  return { embeds, instance, warns, copies, calls };
}

/**
 * The panel in the room: a render asks for the id after every frame, which is
 * what tells the host it is still drawn. A test that expects a retry to run
 * calls this after the failure, as that render would.
 */
function drawn(instance: EmbedHost): void {
  instance.id();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the embedded dashboard's host", () => {
  it("declines when the host has no embed engine", () => {
    const { embeds, instance } = host({ available: () => false });

    expect(instance.id()).toBeUndefined();

    expect(instance.state()).toBe("failed");
    expect(instance.failure()).toBe("unavailable");
    expect(embeds.created).toHaveLength(0);
  });

  it("asks for the document with the one deadline it carries", async () => {
    const { instance, calls } = host();

    instance.id();
    await settle();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "embedDocument",
      input: {},
      options: { timeout: 30 },
    });
  });

  it("creates the page from the document, on 1.4.0's background and nothing else", async () => {
    const { embeds, instance } = host();

    expect(instance.id()).toBeUndefined();
    await settle();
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
    await settle();

    expect(instance.state()).toBe("failed");
    expect(instance.failure()).toBe("protocol");
    expect(embeds.created).toHaveLength(0);
  });

  it("refuses a page that states no protocol at all", async () => {
    const { embeds, instance } = host({
      request: async () => documentAnswer("<!doctype html><html></html>"),
    });

    instance.id();
    await settle();

    expect(instance.failure()).toBe("protocol");
    expect(embeds.created).toHaveLength(0);
  });

  it("answers the page's ready handshake with host, connection and the queued route", async () => {
    const { embeds, instance } = host({
      connected: () => true,
      initialPath: "/session/ses_1",
    });
    instance.id();
    await settle();
    expect(embeds.posted).toHaveLength(0);

    embeds.send("embed-1", READY);

    expect(embeds.posted.map(({ payload }) => payload)).toEqual([
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "host", version: BUILD_IDENTITY.version },
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: true },
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "navigate", path: "/session/ses_1" },
    ]);
  });

  it("sends a connection message at ready even when no edge has arrived", async () => {
    const { embeds, instance } = host({ connected: () => undefined });
    instance.id();
    await settle();

    embeds.send("embed-1", READY);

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
    await settle();
    embeds.send("embed-1", READY);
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
    await settle();

    instance.navigate("/quota");
    instance.navigate("/session/ses_9");
    expect(embeds.posted).toHaveLength(0);

    embeds.send("embed-1", READY);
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

  it("keeps the queued route when the page refuses the post", async () => {
    const { embeds, instance } = host({ initialPath: "/quota" });
    instance.id();
    await settle();

    embeds.accept(false);
    embeds.send("embed-1", READY);
    // Nothing was delivered: no navigate in the accepted messages (there are
    // none at all while every post is refused).
    expect(embeds.posted).toHaveLength(0);

    // The next handshake delivers it: the route was not dropped on a refusal.
    embeds.accept(true);
    embeds.send("embed-1", READY);
    expect(
      embeds.posted
        .map(({ payload }) => payload as { kind?: string; path?: string })
        .filter((payload) => payload.kind === "navigate"),
    ).toEqual([{ protocol: EMBED_BRIDGE_PROTOCOL, kind: "navigate", path: "/quota" }]);
  });

  it("copies the page's text through the host, and drops a malformed copy", async () => {
    const { embeds, instance, copies } = host();
    instance.id();
    await settle();

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "copy", text: "copied" });
    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "copy", text: 7 });
    embeds.send("embed-2", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "copy", text: "other" });

    expect(copies).toEqual(["copied"]);
  });

  it("backs off 1, 2, 4, 8 and 15 seconds, then shows the notice, and Retry starts over", async () => {
    let calls = 0;
    const { instance } = host({
      request: async () => {
        calls += 1;
        throw new Error("rpc.unavailable");
      },
    });

    instance.id();
    await settle();
    expect(instance.state()).toBe("waiting");
    expect(calls).toBe(1);

    // Each silent failure waits the next delay, and the attempt runs at the
    // end of the earlier ones. `drawn` is the panel's render after the failure:
    // without it the host would build nothing behind a closed panel.
    for (const [index, delay] of [1_000, 2_000, 4_000, 8_000].entries()) {
      drawn(instance);
      await vi.advanceTimersByTimeAsync(delay);
      expect(calls).toBe(index + 2);
      expect(instance.state()).toBe("waiting");
    }
    // The fifth wait is the grace period before the notice: no sixth attempt.
    drawn(instance);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toBe(5);
    expect(instance.state()).toBe("failed");
    expect(instance.failure()).toBe("server");

    // Retry empties the budget: the next attempt runs at once.
    instance.retry();
    await settle();
    expect(calls).toBe(6);
    expect(instance.state()).toBe("waiting");
  });

  it("retries at once on a plugin reload, without advancing a timer", async () => {
    let calls = 0;
    const { embeds, instance } = host({
      request: async () => {
        calls += 1;
        if (calls === 1) throw new Error("rpc.unavailable");
        return documentAnswer();
      },
    });

    instance.id();
    await settle();
    expect(instance.state()).toBe("waiting");
    expect(embeds.created).toHaveLength(0);

    drawn(instance);
    instance.pluginUpdated();
    await settle();

    // The timer it was waiting on is gone and the fresh attempt already made
    // the page: a plugin reload is a signal, not a guess at a delay.
    expect(embeds.created).toHaveLength(1);
    expect(instance.state()).toBe("ready");
  });

  it("asks a ready page to refetch when a plugin reloads", async () => {
    const { embeds, instance } = host({ connected: () => true });
    instance.id();
    await settle();
    embeds.send("embed-1", READY);
    embeds.posted.length = 0;

    // A read failed during the reload and the page is up: without the refetch
    // the page keeps the error, because no connection edge follows a reload.
    instance.pluginUpdated();

    // The drop is told at once; the recovery waits for the plugin to answer.
    expect(embeds.posted.map(({ payload }) => payload)).toEqual([
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: false },
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embeds.posted.map(({ payload }) => payload)).toEqual([
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: false },
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: true },
    ]);
    expect(instance.state()).toBe("ready");
  });

  it("never claims a recovery from a ready page when the connection is down", async () => {
    const { embeds, instance } = host({ connected: () => false });
    instance.id();
    await settle();
    embeds.send("embed-1", READY);
    embeds.posted.length = 0;

    instance.pluginUpdated();
    await vi.advanceTimersByTimeAsync(60_000);

    // The drop is drawn, the recovery is not: the connection is really down.
    expect(embeds.posted.map(({ payload }) => payload)).toEqual([
      { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: false },
    ]);
  });

  it("builds nothing on a plugin reload before the panel was ever drawn", () => {
    const { embeds, instance, calls } = host();

    instance.pluginUpdated();

    // No frame ever asked for the page, so no surface is built behind a closed
    // panel: the reload only empties the budget.
    expect(calls).toHaveLength(0);
    expect(embeds.created).toHaveLength(0);
    expect(instance.state()).toBe("loading");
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
    await settle();
    expect(creates).toHaveLength(1);

    // A plugin reload replaces the attempt: the first create is no longer the
    // page this window waits for.
    drawn(instance);
    instance.pluginUpdated();
    await settle();
    expect(documents).toBe(2);
    expect(creates).toHaveLength(2);

    creates[0]?.resolve("embed-old");
    await settle();
    expect(embeds.closedIds).toEqual(["embed-old"]);
    expect(instance.id()).toBeUndefined();

    creates[1]?.resolve("embed-new");
    await settle();
    expect(instance.id()).toBe("embed-new");
    expect(instance.state()).toBe("ready");
  });

  it("gives up on a create that never settles, and closes the embed that arrives late", async () => {
    const created = deferred<string>();
    const { embeds, instance } = host({ create: () => created.promise });

    instance.id();
    await settle();
    expect(instance.state()).toBe("loading");

    await vi.advanceTimersByTimeAsync(30_000);
    // The deadline is a retryable failure, exactly like a failed read.
    expect(instance.state()).toBe("waiting");
    expect(instance.failure()).toBe("server");

    created.resolve("embed-late");
    await created.promise;
    // Nothing draws it: the attempt it belonged to is over.
    expect(embeds.closedIds).toEqual(["embed-late"]);
    expect(instance.id()).toBeUndefined();
  });

  it("clears the create deadline once the embed exists", async () => {
    const { embeds, instance } = host();
    instance.id();
    await settle();
    expect(instance.state()).toBe("ready");

    await vi.advanceTimersByTimeAsync(30_000);

    // The deadline was the attempt's, not the embed's: a page that opened has
    // no timer left to fail on.
    expect(instance.state()).toBe("ready");
    expect(embeds.closedIds).toEqual([]);
  });

  it("recreates a closed embed on the next drawn frame, after the first wait", async () => {
    const { embeds, instance } = host();
    expect(instance.id()).toBeUndefined();
    await settle();
    expect(instance.id()).toBe("embed-1");

    embeds.status("closed");
    embeds.changed("embed-1");

    // The close is a failed attempt: it waits instead of rebuilding on every
    // frame, and nothing is created until the drawn panel's wait is over.
    expect(instance.state()).toBe("waiting");
    expect(embeds.created).toHaveLength(1);

    drawn(instance);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embeds.created).toHaveLength(2);
    expect(instance.id()).toBe("embed-2");
  });

  it("ends in the notice when a page keeps closing right after it loads", async () => {
    const { embeds, instance } = host();
    instance.id();
    await settle();
    // From here every `Changed` finds the embed closed.
    embeds.status("closed");

    const current = () => `embed-${embeds.created.length}`;
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      embeds.send(current(), READY);
      embeds.changed(current());
      expect(instance.state()).toBe("waiting");
      drawn(instance);
      await vi.advanceTimersByTimeAsync(delay);
      expect(instance.state()).toBe("ready");
    }

    // The fifth close spends the last wait: then the notice, not a sixth page.
    embeds.send(current(), READY);
    embeds.changed(current());
    drawn(instance);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(instance.state()).toBe("failed");
    expect(instance.failure()).toBe("server");
  });

  it("starts the budget over once the page has answered", async () => {
    const { embeds, instance } = host();
    instance.id();
    await settle();

    // First close: one second, then a page again.
    embeds.status("closed");
    embeds.changed("embed-1");
    drawn(instance);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embeds.created).toHaveLength(2);

    // The page answers one relayed read: it works, so its budget is empty.
    embeds.send("embed-2", READY);
    embeds.send("embed-2", {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "request",
      id: "r1",
      method: "health",
      input: {},
    });
    await settle();

    // The next close waits one second again, not the second delay.
    embeds.changed("embed-2");
    drawn(instance);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embeds.created).toHaveLength(3);
  });

  it("drops a refused page and recreates it with a fresh relay", async () => {
    const relayAnswer = deferred<ServerResponse>();
    const { embeds, instance } = host({
      request: (_rpcId, method) =>
        method === "embedDocument" ? Promise.resolve(documentAnswer()) : relayAnswer.promise,
    });

    instance.id();
    await settle();
    embeds.send("embed-1", READY);

    // The host stops taking messages, as a closed embed does: the relay's
    // answer is refused, even as a terminal error, so the surface is dropped
    // and charged to the budget.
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

    expect(instance.state()).toBe("waiting");
    expect(embeds.closedIds).toEqual(["embed-1"]);

    // After the wait, the next frame builds a new page and its relay answers
    // again: the aborted one belonged to the embed that closed.
    embeds.accept(true);
    drawn(instance);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embeds.created).toHaveLength(2);
    expect(instance.id()).toBe("embed-2");
  });

  it("spends one backoff when a released page answers late", async () => {
    const relayAnswer = deferred<ServerResponse>();
    const delays: number[] = [];
    const { embeds, instance } = host({
      request: (_rpcId, method) =>
        method === "embedDocument" ? Promise.resolve(documentAnswer()) : relayAnswer.promise,
      setTimer: (run, delayMs) => {
        delays.push(delayMs);
        return setTimeout(run, delayMs);
      },
      clearTimer: (handle) => clearTimeout(handle as number),
    });

    instance.id();
    await settle();
    embeds.send("embed-1", READY);
    embeds.send("embed-1", {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "request",
      id: "r1",
      method: "health",
      input: {},
    });

    // The page closes while its read is still in flight: one wait is spent.
    embeds.status("closed");
    embeds.changed("embed-1");
    expect(instance.state()).toBe("waiting");
    // The create deadline is the other timer on this clock; the backoff is what
    // is counted.
    const backoffs = () => delays.filter((delay) => delay !== 30_000);
    expect(backoffs()).toEqual([1_000]);

    // The released page's answer arrives during the wait. It belongs to a page
    // that is gone: it must not charge a second wait (which would overwrite
    // the running handle) nor end the attempt.
    relayAnswer.resolve({ ok: true, status: 200, json: { output: {} }, text: "" });
    await settle();
    expect(backoffs()).toEqual([1_000]);

    drawn(instance);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(embeds.created).toHaveLength(2);
  });

  it("posts nothing from a released page into the one that replaced it", async () => {
    const relayAnswer = deferred<ServerResponse>();
    const { embeds, instance } = host({
      request: (_rpcId, method) =>
        method === "embedDocument" ? Promise.resolve(documentAnswer()) : relayAnswer.promise,
    });

    instance.id();
    await settle();
    embeds.send("embed-1", READY);
    embeds.send("embed-1", {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "request",
      id: "r1",
      method: "health",
      input: {},
    });

    embeds.status("closed");
    embeds.changed("embed-1");
    drawn(instance);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(instance.id()).toBe("embed-2");
    embeds.send("embed-2", READY);
    const posted = embeds.posted.length;

    relayAnswer.resolve({ ok: true, status: 200, json: { output: {} }, text: "" });
    await settle();

    // Page 2 never sees page 1's answer: the id it carries is page 1's, and a
    // collision with page 2's own ids would hand it the wrong data.
    expect(embeds.posted).toHaveLength(posted);
    expect(instance.state()).toBe("ready");
    expect(instance.id()).toBe("embed-2");
  });

  it("ignores a change for another embed and a change that is not a close", async () => {
    const { embeds, instance } = host();
    instance.id();
    await settle();

    embeds.changed("embed-9");
    expect(instance.state()).toBe("ready");

    embeds.status("ready");
    embeds.changed("embed-1");
    expect(instance.state()).toBe("ready");
  });

  it("releases the message signal and the embed on dispose", async () => {
    const { embeds, instance } = host();
    instance.id();
    await settle();
    embeds.send("embed-1", READY);

    instance.dispose();

    expect(embeds.closedIds).toEqual(["embed-1"]);
    expect(embeds.messageDisconnects).toBe(1);
    expect(instance.state()).toBe("idle");
  });

  it("sends one report to every embed in the window's list", () => {
    const calls: string[] = [];
    const recording = (name: string) =>
      ({
        event: (event: unknown) => calls.push(`${name}:event:${String(event)}`),
        connected: (connected: boolean) => calls.push(`${name}:connection:${connected}`),
        pluginUpdated: () => calls.push(`${name}:plugin`),
      }) as unknown as EmbedHost;
    const reports = embedReports([recording("first"), recording("second")]);

    reports.invalidated("e1");
    reports.connected(true);
    reports.pluginUpdated();

    expect(calls).toEqual([
      "first:event:e1",
      "second:event:e1",
      "first:connection:true",
      "second:connection:true",
      "first:plugin",
      "second:plugin",
    ]);
  });
});

describe("the ready page's recovery from a plugin reload", () => {
  const UNAVAILABLE: ServerResponse = {
    ok: false,
    status: 400,
    json: { type: "rpc.unavailable", message: "no such rpc" },
    text: "",
  };

  async function readyPage(options: { connected?: () => boolean } = {}) {
    const plugin = { up: true, reads: true, health: 0 };
    const request: DashboardRpcRequest = async (_rpcId, method) => {
      if (method === "embedDocument") return documentAnswer();
      if (method === "health") {
        plugin.health += 1;
        return plugin.up ? { ok: true, status: 200, json: { output: {} }, text: "" } : UNAVAILABLE;
      }
      return plugin.up && plugin.reads ? documentAnswer() : UNAVAILABLE;
    };
    const made = host({ request, connected: options.connected ?? (() => true) });
    made.instance.id();
    await settle();
    made.embeds.send("embed-1", READY);
    made.embeds.posted.length = 0;
    let sequence = 0;
    return {
      ...made,
      plugin,
      /** One page read through the real relay. */
      async read() {
        sequence += 1;
        made.embeds.send("embed-1", {
          protocol: EMBED_BRIDGE_PROTOCOL,
          kind: "request",
          id: `r${sequence}`,
          method: "settings",
        });
        await settle();
      },
      edges: () =>
        made.embeds.posted
          .map(({ payload }) => payload as { kind: string; connected?: boolean })
          .filter(({ kind }) => kind === "connection")
          .map(({ connected }) => connected),
    };
  }

  it("turns 20 reload signals and unavailable answers into one drop and one recovery", async () => {
    const page = await readyPage();
    page.plugin.up = false;

    for (let index = 0; index < 20; index += 1) {
      page.instance.pluginUpdated();
      await page.read();
    }
    expect(page.edges()).toEqual([false]);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(page.edges()).toEqual([false]);
    // One probe chain: 1 s and 2 s waits have each asked once.
    expect(page.plugin.health).toBe(2);

    page.plugin.up = true;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(page.edges()).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(page.edges()).toEqual([false, true]);
  });

  it("starts from an unavailable answer alone, with no reload signal", async () => {
    const page = await readyPage();
    page.plugin.up = false;
    await page.read();
    expect(page.edges()).toEqual([false]);

    page.plugin.up = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.edges()).toEqual([false, true]);
  });

  it("gives up after 60 seconds and lets the page show its real errors", async () => {
    const page = await readyPage();
    page.plugin.up = false;
    page.instance.pluginUpdated();

    await vi.advanceTimersByTimeAsync(59_000);
    expect(page.edges()).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.edges()).toEqual([false, true]);
    const probes = page.plugin.health;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(page.plugin.health).toBe(probes);
  });

  it("recovers again after a second reload that health answered between", async () => {
    const page = await readyPage();
    page.plugin.up = false;
    await page.read();
    page.plugin.up = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.edges()).toEqual([false, true]);

    // The next reload lands while the last recovery is still cooling down.
    page.plugin.up = false;
    await page.read();
    page.plugin.up = true;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(page.edges()).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(page.edges()).toEqual([false, true, false, true]);
  });

  /** A page whose reads stay unavailable while `health` answers, asking every second. */
  async function stuckPage() {
    const page = await readyPage();
    page.plugin.reads = false;
    const drops: number[] = [];
    let seconds = 0;
    return {
      ...page,
      drops,
      async askFor(count: number) {
        for (let index = 0; index < count; index += 1) {
          await page.read();
          while (drops.length < page.edges().filter((edge) => edge === false).length) {
            drops.push(seconds);
          }
          await vi.advanceTimersByTimeAsync(1_000);
          seconds += 1;
        }
      },
    };
  }

  it("backs the cooldown off and stops after five recoveries of a stuck method", async () => {
    const page = await stuckPage();
    await page.askFor(300);
    // Each gap is the 1 s probe, then a cooldown of 5, 10, 20 and 30 s.
    expect(page.drops.map((at, index) => at - (page.drops[index - 1] ?? 0))).toEqual([
      0, 6, 11, 21, 31,
    ]);
  });

  it.each([
    [
      "a reload signal",
      (page: Awaited<ReturnType<typeof stuckPage>>) => page.instance.pluginUpdated(),
    ],
    ["a server switch", (page: Awaited<ReturnType<typeof stuckPage>>) => page.instance.refetch()],
    [
      "the user's Retry",
      (page: Awaited<ReturnType<typeof stuckPage>>) =>
        page.embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "reset" }),
    ],
    ["a quiet cooldown", () => vi.advanceTimersByTimeAsync(60_000)],
  ])("recovers again after %s", async (_name, signal) => {
    const page = await stuckPage();
    await page.askFor(300);
    await signal(page);
    await page.askFor(40);
    expect(page.drops.length).toBeGreaterThan(6);
  });

  it("leaves the recovery to the window's own edge when the connection is down", async () => {
    let connected = true;
    const page = await readyPage({ connected: () => connected });
    page.instance.pluginUpdated();
    // A server switch and a connection edge during a recovery post nothing early.
    page.instance.refetch();
    page.instance.connected(true);
    expect(page.edges()).toEqual([false]);

    connected = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.edges()).toEqual([false]);
    page.instance.connected(true);
    expect(page.edges()).toEqual([false, true]);
  });

  it("stops probing once disposed", async () => {
    const page = await readyPage();
    page.plugin.up = false;
    page.instance.pluginUpdated();
    page.instance.dispose();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(page.plugin.health).toBe(0);
  });
});
