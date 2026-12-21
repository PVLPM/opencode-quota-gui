import { describe, expect, it, vi } from "vitest";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";
import type { DashboardRpcRequest } from "../src/psychoscript/data/rpc.js";
import { createEmbedHost } from "../src/psychoscript/embed/host.js";

/**
 * The embedded dashboard's life in the window half, against a fake host.
 *
 * Nothing here needs a browser: `createEmbedHost` only speaks the ambient
 * services, so what is pinned is the sequence it drives — create, theme, the
 * page's handshake, and the two ways it declines (no engine, a refused create).
 *
 * Every wait is a signal the code under test fires (`fire`, `warn`, the host's
 * own `Close`, or a promise this test settles itself); no clock is involved.
 */

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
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

const request: DashboardRpcRequest = async () => ({
  ok: true,
  status: 200,
  json: { output: {} },
  text: "",
});

/** The host, its fakes, and the signals it fires. */
function host(options: {
  readonly available?: boolean;
  readonly create?: () => Promise<string>;
  readonly connected?: boolean;
  readonly dark?: boolean;
}) {
  const embeds = fakeEmbeds({ available: options.available, create: options.create });
  const theme = fakeTheme(options.dark ?? true);
  const fired = deferred<void>();
  const warned = deferred<string>();
  const warns: string[] = [];
  const instance = createEmbedHost({
    embeds: embeds.embeds,
    request,
    document: '<!doctype html><html><body><div id="root"></div></body></html>',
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

  it("creates the page without a stylesheet and inserts the theme once the id exists", async () => {
    const created = deferred<string>();
    const { embeds, theme, instance, fired } = host({ create: () => created.promise });

    expect(instance.id()).toBeUndefined();
    expect(embeds.created).toHaveLength(1);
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
    expect(first).toContain("color-scheme: dark;");
    expect(first).toContain("--text-interactive-base: #01020304;");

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

  it("declares the scheme the app is in, not the one the OS is in", async () => {
    const light = host({ connected: true, dark: false });
    light.instance.id();
    await light.fired.promise;
    expect(light.embeds.insertCss.mock.calls[0]?.[1]).toContain("color-scheme: light;");

    const dark = host({ connected: true, dark: true });
    dark.instance.id();
    await dark.fired.promise;
    expect(dark.embeds.insertCss.mock.calls[0]?.[1]).toContain("color-scheme: dark;");
  });

  it("answers the page's ready handshake with the connection it holds", async () => {
    const { embeds, instance, fired } = host({ connected: true });
    instance.id();
    await fired.promise;
    expect(embeds.posted).toHaveLength(0);

    embeds.send("embed-1", { protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });

    expect(embeds.posted).toEqual([
      {
        id: "embed-1",
        payload: { protocol: EMBED_BRIDGE_PROTOCOL, kind: "connection", connected: true },
      },
    ]);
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
    instance.dispose();

    created.resolve("");
    // The host's rejection handler is attached before this one, so a settled
    // promise here means it has already run.
    await created.promise.catch(() => undefined);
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
