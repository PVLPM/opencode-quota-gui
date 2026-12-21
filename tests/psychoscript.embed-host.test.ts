import { describe, expect, it, vi } from "vitest";
import { BUILD_IDENTITY } from "../src/contracts/build-identity.js";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";
import type { DashboardRpcRequest } from "../src/psychoscript/data/rpc.js";
import { createEmbedHost } from "../src/psychoscript/embed/host.js";

/**
 * The embedded dashboard's life in the window half, against a fake host.
 *
 * Nothing here needs a browser: `createEmbedHost` only speaks the ambient
 * services, so what is pinned is the sequence it drives - read the page, create,
 * theme, the page's handshake, and every way it declines (no engine, an
 * unreadable document, a document from another build, a refused create).
 *
 * Every wait is a signal the code under test fires (`fire`, `warn`, the host's
 * own `Close`, or a promise this test settles itself); no clock is involved.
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

interface FakeEmbeds {
  readonly embeds: EmbedsService;
  readonly posted: Array<{ readonly id: string; readonly payload: unknown }>;
  readonly created: Array<Record<string, unknown>>;
  readonly insertCss: ReturnType<typeof vi.fn>;
  readonly removeCss: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  /** Resolves with the id of the embed the host closed. */
  readonly closed: Promise<string>;
  /** Resolves with the create options the first time `CreateAsync` is called. */
  readonly creating: Promise<EmbedCreateOptions | undefined>;
  /** Delivers one message the page posted, as `Embeds.Message` would. */
  send(from: string, payload: unknown): void;
}

function fakeEmbeds(options: {
  readonly available?: boolean;
  readonly create?: (opts?: EmbedCreateOptions) => Promise<string>;
}): FakeEmbeds {
  const posted: Array<{ readonly id: string; readonly payload: unknown }> = [];
  const created: Array<Record<string, unknown>> = [];
  const closed = deferred<string>();
  const creating = deferred<EmbedCreateOptions | undefined>();
  let listener: ((from: string, payload: unknown) => void) | undefined;
  let cssKeys = 0;
  const insertCss = vi.fn(() => {
    cssKeys += 1;
    return `css-${cssKeys}`;
  });
  const removeCss = vi.fn();
  const close = vi.fn((id: string) => {
    closed.resolve(id);
  });
  const embeds = {
    Available: () => options.available ?? true,
    CreateAsync: (opts?: EmbedCreateOptions) => {
      creating.resolve(opts);
      created.push({ ...opts });
      return options.create?.(opts) ?? Promise.resolve("embed-1");
    },
    PostMessage: (id: string, payload: unknown) => {
      posted.push({ id, payload });
      return true;
    },
    InsertCss: insertCss,
    RemoveCss: removeCss,
    Close: close,
    Message: {
      Connect: (callback: (from: string, payload: unknown) => void) => {
        listener = callback;
        return { Connected: true, Disconnect: vi.fn() };
      },
    },
  };
  return {
    // SAFETY: the host only calls the members `EmbedsService` declares, and each
    // one above has the shape the contract gives it.
    embeds: embeds as unknown as EmbedsService,
    posted,
    created,
    insertCss,
    removeCss,
    close,
    closed: closed.promise,
    creating: creating.promise,
    send(from, payload) {
      listener?.(from, payload);
    },
  };
}

interface FakeTheme {
  readonly theme: ThemeService;
  /** Fires `Theme.Changed`, as an appearance change would. */
  change(): void;
}

function fakeTheme(dark: boolean): FakeTheme {
  let listener: (() => void) | undefined;
  const theme = {
    Current: () => ({}) as unknown as ThemeInfo,
    IsDark: () => dark,
    Resolve: () => "#01020304",
    Font: () => "Inter",
    Scheme: () => (dark ? "dark" : "light") as ThemeScheme,
    SetScheme: () => undefined,
    Changed: {
      Connect: (callback: () => void) => {
        listener = callback;
        return { Connected: true, Disconnect: vi.fn() };
      },
    },
  };
  return {
    // SAFETY: as above: the host reads `Resolve`, `Font`, `IsDark` and `Changed`.
    theme: theme as unknown as ThemeService,
    change: () => listener?.(),
  };
}

/** The embed document the server answers with, naming this window half's build. */
const EMBED_DOCUMENT = '<!doctype html><html><body><div id="root"></div></body></html>';

function documentAnswer(identity = BUILD_IDENTITY): ServerResponse {
  return {
    ok: true,
    status: 200,
    json: { output: { document: EMBED_DOCUMENT, identity } },
    text: "",
  };
}

/** The host, its fakes, and the signals it fires. */
function host(options: {
  readonly available?: boolean;
  readonly create?: () => Promise<string>;
  readonly connected?: boolean;
  readonly dark?: boolean;
  readonly request?: DashboardRpcRequest;
}) {
  const embeds = fakeEmbeds({ available: options.available, create: options.create });
  const theme = fakeTheme(options.dark ?? true);
  const fired = deferred<void>();
  const warned = deferred<string>();
  const warns: string[] = [];
  const request: DashboardRpcRequest = options.request ?? (async () => documentAnswer());
  const instance = createEmbedHost({
    embeds: embeds.embeds,
    request,
    theme: theme.theme,
    connectedNow: () => options.connected,
    warn: (message) => {
      warns.push(message);
      warned.resolve(message);
    },
    fire: () => fired.resolve(),
  });
  return { embeds, theme, instance, fired, warned, warns };
}

describe("the embedded dashboard's host", () => {
  it("declines when the host has no embed engine", async () => {
    const { embeds, instance, fired } = host({ available: false });

    expect(instance.id()).toBeUndefined();
    await fired.promise;
    expect(instance.state()).toBe("unavailable");
    expect(embeds.created).toHaveLength(0);
  });

  it("falls back to the native panel when the host refuses the create", async () => {
    const { instance, fired, warned } = host({
      create: () => Promise.reject(new Error("embed policy refused")),
    });

    expect(instance.id()).toBeUndefined();
    expect(await warned.promise).toContain("embed policy refused");
    await fired.promise;
    expect(instance.state()).toBe("unavailable");
  });

  it("falls back to the native panel when the page cannot be fetched", async () => {
    const { embeds, instance, warned } = host({
      request: async () => ({ ok: false, status: 500, json: {}, text: "" }),
    });

    instance.id();
    expect(await warned.promise).toContain("could not be loaded");
    expect(instance.state()).toBe("unavailable");
    expect(embeds.created).toHaveLength(0);
  });

  it("refuses a page another build wrote", async () => {
    const { embeds, instance, warned } = host({
      request: async () =>
        documentAnswer({ version: BUILD_IDENTITY.version, build: "anotherbuild1" }),
    });

    instance.id();
    expect(await warned.promise).toContain("different version");
    expect(instance.state()).toBe("unavailable");
    expect(embeds.created).toHaveLength(0);
  });

  it("drops the fetch when the window goes before it answers", async () => {
    const answer = deferred<ServerResponse>();
    const { embeds, instance, warns } = host({ request: () => answer.promise });

    instance.id();
    instance.dispose();
    answer.resolve(documentAnswer());
    // Two microtasks: the document read, then the disposed check after it.
    await Promise.resolve();
    await Promise.resolve();

    expect(embeds.created).toHaveLength(0);
    expect(warns).toEqual([]);
    expect(instance.state()).toBe("idle");
  });

  it("creates the page without a stylesheet and inserts the theme once the id exists", async () => {
    const created = deferred<string>();
    const { embeds, theme, instance, fired } = host({ create: () => created.promise });

    expect(instance.id()).toBeUndefined();
    // The page is read first, so the create is one microtask later.
    await embeds.creating;
    expect(embeds.created).toHaveLength(1);
    // The page it creates is the document the server answered with.
    expect(embeds.created[0]?.html).toBe(EMBED_DOCUMENT);
    // The host tracks `CreateAsync({ css })` as `css-0` and returns no key for
    // it (`embeds/create.rs:163-173`), so passing one here would leave a sheet
    // this half could never remove.
    expect(embeds.created[0]).not.toHaveProperty("css");
    expect(embeds.insertCss).not.toHaveBeenCalled();

    created.resolve("embed-1");
    await fired.promise;
    expect(instance.id()).toBe("embed-1");
    expect(embeds.insertCss).toHaveBeenCalledTimes(1);
    const first = embeds.insertCss.mock.calls[0]?.[1] as string;
    // The selector is the one the embed's fallback sheet answers, so a resolved
    // token beats a fallback by specificity rather than by document order.
    expect(first).toContain(":root[data-color-scheme] {");
    expect(first).toContain("--text-interactive-base: #01020304;");
    // The scheme itself is a message, not a declaration: `color-scheme` does
    // not change `prefers-color-scheme`.
    expect(first).not.toContain("color-scheme:");

    // Two theme changes: each replaces the sheet it inserted, keeping its own
    // key, so no sheet ever stacks.
    theme.change();
    expect(embeds.removeCss).toHaveBeenCalledWith("embed-1", "css-1");
    expect(embeds.insertCss).toHaveBeenCalledTimes(2);
    theme.change();
    expect(embeds.removeCss).toHaveBeenCalledWith("embed-1", "css-2");
    expect(embeds.insertCss).toHaveBeenCalledTimes(3);
    expect(embeds.insertCss.mock.calls[2]?.[0]).toBe("embed-1");
  });

  it("answers the page's ready handshake with the scheme and the connection it holds", async () => {
    const { embeds, instance, fired } = host({ connected: true, dark: true });
    instance.id();
    await fired.promise;
    expect(embeds.posted).toHaveLength(0);

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });

    expect(embeds.posted).toEqual([
      {
        id: "embed-1",
        payload: { protocol: EMBED_BRIDGE_PROTOCOL, kind: "theme", dark: true },
      },
      {
        id: "embed-1",
        payload: { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: true },
      },
    ]);
  });

  it("sends the light scheme when the app is light", async () => {
    const { embeds, instance, fired } = host({ dark: false });
    instance.id();
    await fired.promise;

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });

    expect(embeds.posted[0]?.payload).toMatchObject({ kind: "theme", dark: false });
  });

  it("sends the new scheme again when the theme changes", async () => {
    const { embeds, theme, instance, fired } = host({ dark: true });
    instance.id();
    await fired.promise;

    theme.change();

    expect(embeds.posted.at(-1)?.payload).toMatchObject({ kind: "theme", dark: true });
  });

  it("ignores a message from another embed", async () => {
    const { embeds, instance, fired } = host({ connected: true });
    instance.id();
    await fired.promise;

    embeds.send("embed-2", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });
    expect(embeds.posted).toHaveLength(0);
  });

  it("releases a page whose create resolves after the window went", async () => {
    const created = deferred<string>();
    const { embeds, instance } = host({ create: () => created.promise });
    instance.id();
    await embeds.creating;
    instance.dispose();

    created.resolve("embed-late");
    expect(await embeds.closed).toBe("embed-late");
    expect(instance.state()).toBe("idle");
    expect(instance.id()).toBeUndefined();
    expect(embeds.created).toHaveLength(1);
  });

  it("does not report a create that fails after the window went", async () => {
    const created = deferred<string>();
    const { instance, warns } = host({ create: () => created.promise });
    instance.id();
    await Promise.resolve();
    await Promise.resolve();
    instance.dispose();

    created.reject(new Error("late failure"));
    // The host's rejection handler is attached before this test's, so settling
    // the promise and letting the handlers run is enough.
    await created.promise.catch(() => undefined);
    await Promise.resolve();
    expect(warns).toEqual([]);
    expect(instance.state()).toBe("idle");
  });

  it("closes the ready embed on dispose", async () => {
    const { embeds, instance, fired } = host({ connected: true });
    instance.id();
    await fired.promise;

    instance.dispose();
    expect(await embeds.closed).toBe("embed-1");
    expect(instance.state()).toBe("idle");
  });
});
