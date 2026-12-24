import { rm } from "node:fs/promises";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Keep the plugin's runtime dirs synthetic: the dashboard setup reads the global
// config dir, and no test may touch the user's real config or state. The per-run
// suffix keeps two overlapping runs off one root, where the first run to finish
// takes the other's dirs away mid-test.
const TEST_RUNTIME_ROOT = vi.hoisted(() => {
  const run = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  return `/tmp/opencode-quota-plugin-v2-tests-${run}`;
});
const cacheEventEmit = vi.hoisted(() => vi.fn(async () => {}));
const clearOpenCodeGoNotSubscribed = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirs: () => ({
    dataDir: `${TEST_RUNTIME_ROOT}/data`,
    configDir: `${TEST_RUNTIME_ROOT}/config`,
    cacheDir: `${TEST_RUNTIME_ROOT}/cache`,
    stateDir: `${TEST_RUNTIME_ROOT}/state`,
  }),
}));

// The credential lifecycle needs no real dashboard listener; gui-only tests cover startup.
vi.mock("../src/gui/lifecycle.js", () => ({
  startDashboard: vi.fn(async () => ({ dispose: async () => {} })),
}));
vi.mock("../src/gui/rpc.js", () => ({
  registerDashboardRpc: vi.fn(async () => ({
    events: { emit: cacheEventEmit },
    dispose: async () => {},
  })),
}));
// Alias evidence is optional runtime state; keep its writer controllable so a
// teardown test can hold an observation in flight without touching the cache.
vi.mock("../src/lib/model-alias-evidence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/model-alias-evidence.js")>();
  return {
    ...actual,
    recordClaudeAgentModelEvidence: vi.fn(async () => {}),
  };
});
vi.mock("../src/providers/opencode-go.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/providers/opencode-go.js")>()),
  clearOpenCodeGoNotSubscribedCache: clearOpenCodeGoNotSubscribed,
}));

import { startDashboard } from "../src/gui/lifecycle.js";
import { registerDashboardRpc } from "../src/gui/rpc.js";
import { createSnapshotService } from "../src/gui/snapshot-service.js";
import { recordClaudeAgentModelEvidence } from "../src/lib/model-alias-evidence.js";
import {
  clearReadAuthFileCacheForTests,
  getCredentialSourceDiagnostics,
  readAuthFile,
  readAuthFileCached,
} from "../src/lib/opencode-auth.js";
import plugin from "../src/plugin.js";
import { createFakeIntegration } from "./helpers/fake-integration.js";

function createContext() {
  return {
    location: { directory: "/tmp/opencode/quota-plugin-v2" },
    provider: { list: vi.fn().mockResolvedValue({ data: [{ id: "openai" }] }) },
    session: {
      hook: vi.fn(async (_name: string, _callback: (event: never) => unknown) => ({
        dispose: async () => {},
      })),
    },
    integration: createFakeIntegration([]),
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
  };
}

function createHostEventQueue() {
  let signal: AbortSignal | undefined;
  let resolvePending: ((result: IteratorResult<unknown>) => void) | undefined;
  let pullCount = 0;
  const queued: unknown[] = [];
  const subscribe = vi.fn((input: { signal: AbortSignal }) => {
    signal = input.signal;
    return {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<unknown>> {
            if (input.signal.aborted) return Promise.resolve({ done: true, value: undefined });
            pullCount += 1;
            return new Promise((resolve) => {
              const finish = (result: IteratorResult<unknown>) => {
                if (resolvePending === finish) resolvePending = undefined;
                input.signal.removeEventListener("abort", onAbort);
                resolve(result);
              };
              const onAbort = () => finish({ done: true, value: undefined });
              input.signal.addEventListener("abort", onAbort, { once: true });
              resolvePending = finish;
              const next = queued.shift();
              if (next !== undefined) finish({ done: false, value: next });
            });
          },
        };
      },
    };
  });

  return {
    subscribe,
    push(event: unknown) {
      if (resolvePending !== undefined) resolvePending({ done: false, value: event });
      else queued.push(event);
    },
    end() {
      resolvePending?.({ done: true, value: undefined });
    },
    get pulls() {
      return pullCount;
    },
    get signal() {
      return signal;
    },
  };
}

/**
 * Tracks every setup so a test that never disposes still releases the plugin's
 * dashboard lease (and its real listener) before the next test runs.
 */
const cleanups: Array<() => Promise<void> | void> = [];

async function setupPlugin(context: unknown): Promise<() => Promise<void> | void> {
  const cleanup = await plugin.setup(context as never);
  const tracked = async () => {
    await cleanup?.();
  };
  cleanups.push(tracked);
  return tracked;
}

beforeEach(() => {
  clearReadAuthFileCacheForTests();
  clearOpenCodeGoNotSubscribed.mockClear();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

afterAll(async () => {
  await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
});

describe("V2 server plugin credential lifecycle", () => {
  // Owner-approved per-session approximation: the method is sampled once per session.
  type Active = { type: "credential"; id: string; label: string; method: string } | undefined;
  type StepProbe = {
    data?: { sessionID?: string; assistantMessageID?: string; connectionMethod?: string };
  };
  const step = (sessionID: string, messageID: string, providerID = "openai") => ({
    type: "session.step.started",
    created: 1200,
    data: {
      sessionID,
      assistantMessageID: messageID,
      started: 1000,
      model: { providerID, id: "gpt-6.1" },
    },
  });
  async function setupSampling(active: (id: string) => Promise<Active>) {
    const ctx = createContext();
    const queue = createHostEventQueue();
    const integration = createFakeIntegration([
      {
        integrationId: "openai",
        id: "private-id",
        label: "private-email",
        registered: true,
        method: "oauth",
        value: { type: "oauth", access: "private-token" },
      },
    ]);
    integration.connection.active.mockImplementation(active as never);
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    cacheEventEmit.mockClear();
    await setupPlugin({ ...ctx, integration, rpc: {}, event: { subscribe: queue.subscribe } });
    const relayed = () => JSON.stringify(cacheEventEmit.mock.calls);
    const method = (sessionID: string, messageID: string) => {
      const call = cacheEventEmit.mock.calls
        .map(([, payload]) => (payload as { cacheObserverEvent?: StepProbe }).cacheObserverEvent)
        .find((event) => event?.data?.assistantMessageID === messageID);
      expect(call?.data?.sessionID).toBe(sessionID);
      return call?.data?.connectionMethod;
    };
    return { ctx, integration, queue, relayed, method };
  }
  const cred = (method: string): Active => ({
    type: "credential",
    id: "private-id",
    label: "private-email",
    method,
  });
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  it("relays only accepted warming refreshes and contains hook errors", async () => {
    const { ctx, queue, relayed } = await setupSampling(async () => undefined);
    const hook = ctx.session.hook.mock.calls.find(([name]) => name === "model.request")?.[1] as
      | ((event: unknown) => void)
      | undefined;
    expect(hook).toBeDefined();
    expect(() =>
      hook?.({
        get sessionID() {
          throw new Error("bad input");
        },
      }),
    ).not.toThrow();
    const usage = (read: number) => ({
      type: "session.usage.updated",
      created: Date.now(),
      data: { sessionID: "ses_w", tokens: { cache: { read } } },
    });
    queue.push(step("ses_w", "msg_w"));
    queue.push(usage(10));
    await flush();
    queue.push(usage(11));
    await flush();
    expect(relayed()).not.toContain("session.cache.warming");
    hook?.({
      sessionID: "ses_w",
      kind: "generate",
      model: { providerID: "openai", id: "gpt-6.1" },
    });
    queue.push(usage(20));
    await vi.waitFor(() => expect(relayed()).toContain("session.cache.warming"));
  });

  it("relays a minimal session.cache.ttl DTO for a 1h-only Claude Agent step", async () => {
    const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const configDir = await mkdtemp(join(tmpdir(), "ocq-plugin-ttl-"));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      const nativeSession = "123e4567-e89b-42d3-a456-426614174000";
      const nativeUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const dir = join(configDir, "projects", "-tmp-opencode-quota-plugin-v2");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `${nativeSession}.jsonl`),
        `${JSON.stringify({
          type: "assistant",
          uuid: nativeUuid,
          message: {
            id: "msg_native",
            usage: {
              input_tokens: 3,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 50,
              cache_creation: { ephemeral_1h_input_tokens: 50, ephemeral_5m_input_tokens: 0 },
            },
          },
        })}\n`,
      );
      const { queue, relayed } = await setupSampling(async () => undefined);
      queue.push(step("ses_c", "msg_c", "claude-agent"));
      queue.push({
        type: "session.text.ended",
        created: 1250,
        data: {
          sessionID: "ses_c",
          assistantMessageID: "msg_c",
          text: "x",
          native: { sessionID: nativeSession, messageID: nativeUuid },
        },
      });
      queue.push({
        type: "session.step.ended",
        created: 1300,
        data: {
          sessionID: "ses_c",
          assistantMessageID: "msg_c",
          finish: "stop",
          cost: 0,
          tokens: { input: 3, cache: { read: 0, write: 50 } },
        },
      });
      await vi.waitFor(() => expect(relayed()).toContain("session.cache.ttl"));
      const dto = cacheEventEmit.mock.calls
        .map(
          ([, payload]) =>
            (payload as { cacheObserverEvent?: { type?: string } }).cacheObserverEvent,
        )
        .find((event) => event?.type === "session.cache.ttl");
      expect(dto).toEqual({
        type: "session.cache.ttl",
        created: 1300,
        data: { sessionID: "ses_c", assistantMessageID: "msg_c", ttlMs: 3_600_000 },
      });
      expect(relayed()).not.toContain(nativeSession);
      expect(relayed()).not.toContain(nativeUuid);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      await rm(configDir, { recursive: true, force: true });
    }
  });
  it("samples once per session at creation and reuses it for later steps", async () => {
    const { integration, queue, relayed, method } = await setupSampling(async () => cred("oauth"));
    queue.push({ type: "session.created", created: 1, data: { sessionID: "ses_a" } });
    await flush();
    queue.push(step("ses_a", "msg_1"));
    queue.push(step("ses_a", "msg_2"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_2"));
    expect(method("ses_a", "msg_1")).toBe("oauth");
    expect(method("ses_a", "msg_2")).toBe("oauth");
    expect(integration.connection.active).toHaveBeenCalledTimes(1);
    expect(integration.connection.active).toHaveBeenCalledWith("openai");
    expect(integration.connection.resolve).not.toHaveBeenCalled();
    expect(relayed()).not.toContain("private-");
  });
  it("keeps sessions independent", async () => {
    const methods = ["oauth", "key"];
    const { queue, relayed, method } = await setupSampling(async () =>
      cred(methods.shift() as string),
    );
    queue.push({ type: "session.created", created: 1, data: { sessionID: "ses_a" } });
    queue.push({ type: "session.created", created: 2, data: { sessionID: "ses_b" } });
    await flush();
    queue.push(step("ses_a", "msg_a"));
    queue.push(step("ses_b", "msg_b"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_b"));
    expect(method("ses_a", "msg_a")).toBe("oauth");
    expect(method("ses_b", "msg_b")).toBe("key");
  });
  it("relays a step without a method while the lookup is pending, later steps get it", async () => {
    let resolveLookup!: (value: Active) => void;
    const { queue, relayed, method } = await setupSampling(
      () =>
        new Promise<Active>((resolve) => {
          resolveLookup = resolve;
        }),
    );
    queue.push(step("ses_a", "msg_1"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_1"));
    resolveLookup(cred("oauth"));
    await flush();
    queue.push(step("ses_a", "msg_2"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_2"));
    expect(method("ses_a", "msg_1")).toBeUndefined();
    expect(method("ses_a", "msg_2")).toBe("oauth");
  });
  it("relays no method when the lookup rejects", async () => {
    const { queue, relayed, method } = await setupSampling(async () => {
      throw new Error("down");
    });
    queue.push({ type: "session.created", created: 1, data: { sessionID: "ses_a" } });
    await flush();
    queue.push(step("ses_a", "msg_1"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_1"));
    expect(method("ses_a", "msg_1")).toBeUndefined();
  });
  it("relays no method for a non-allowlisted method", async () => {
    const { queue, relayed, method } = await setupSampling(async () => cred("weird"));
    queue.push({ type: "session.created", created: 1, data: { sessionID: "ses_a" } });
    await flush();
    queue.push(step("ses_a", "msg_1"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_1"));
    expect(method("ses_a", "msg_1")).toBeUndefined();
  });
  it("attaches no method to non-OpenAI steps", async () => {
    const { queue, relayed, method } = await setupSampling(async () => cred("oauth"));
    queue.push({ type: "session.created", created: 1, data: { sessionID: "ses_a" } });
    await flush();
    queue.push(step("ses_a", "msg_1", "anthropic"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_1"));
    expect(method("ses_a", "msg_1")).toBeUndefined();
  });
  it("drops the session entry on deletion, so a recreated session samples again", async () => {
    const { integration, queue, relayed } = await setupSampling(async () => cred("oauth"));
    queue.push({ type: "session.created", created: 1, data: { sessionID: "ses_a" } });
    await flush();
    queue.push({ type: "session.deleted", created: 2, data: { sessionID: "ses_a" } });
    await flush();
    queue.push(step("ses_a", "msg_after"));
    await vi.waitFor(() => expect(relayed()).toContain("msg_after"));
    expect(integration.connection.active).toHaveBeenCalledTimes(2);
  });
  it("reads logins through ctx.integration from setup until cleanup", async () => {
    const ctx = createContext();
    const integration = createFakeIntegration([
      {
        integrationId: "deepseek",
        id: "cred_deepseek",
        label: "default",
        registered: true,
        method: "key",
        value: { type: "key", key: "deepseek-key" },
      },
    ]);
    const subscribe = vi.fn((_options: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {},
    }));

    const cleanup = await setupPlugin({ ...ctx, integration, event: { subscribe } });
    expect(getCredentialSourceDiagnostics()).toMatchObject({
      state: "bound",
      kind: "opencode-integration-api",
    });
    await expect(readAuthFile({ integrationIds: ["deepseek"] })).resolves.toEqual({
      deepseek: { type: "api", key: "deepseek-key" },
    });
    const signal = subscribe.mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(false);

    await cleanup?.();
    expect(signal?.aborted).toBe(true);
    // Only this setup's binding is gone; earlier tests' empty fakes hold no deepseek login.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(readAuthFile({ integrationIds: ["deepseek"] })).resolves.toBeNull();
    warn.mockRestore();
    expect(integration.connection.active).toHaveBeenCalledOnce();
  });

  it.each([
    "credential.updated",
    "credential.switched",
  ])("drops cached logins when OpenCode reports %s", async (type) => {
    const ctx = createContext();
    const deepseek = {
      integrationId: "deepseek",
      id: "cred_deepseek",
      label: "default",
      registered: true,
      method: "key" as const,
      value: { type: "key", key: "old-key" } as Record<string, unknown>,
    };
    const integration = createFakeIntegration([deepseek]);
    let emit!: (event: { type: string; data: Record<string, unknown> }) => void;
    const nextEvent = new Promise<{ type: string; data: Record<string, unknown> }>((resolve) => {
      emit = resolve;
    });
    const subscribe = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "session.idle", data: {} };
        yield await nextEvent;
      },
    }));
    const cleanup = await setupPlugin({ ...ctx, integration, event: { subscribe } });
    const read = () => readAuthFileCached({ maxAgeMs: 60_000, integrationIds: ["deepseek"] });

    await expect(read()).resolves.toEqual({ deepseek: { type: "api", key: "old-key" } });
    deepseek.value = { type: "key", key: "new-key" };
    await expect(read()).resolves.toEqual({ deepseek: { type: "api", key: "old-key" } });

    emit({ type, data: { integrationID: "deepseek", credentialID: "cred_deepseek" } });
    await vi.waitFor(async () =>
      expect(await read()).toEqual({ deepseek: { type: "api", key: "new-key" } }),
    );
    await cleanup?.();
  });

  it("coalesces a credential event burst into one quota snapshot refresh and ignores provider updates", async () => {
    const ctx = createContext();
    const queue = createHostEventQueue();
    const quota = vi.fn(async () => ({ stale: false, providers: { cards: [] } }) as never);
    // The real service decides what an event costs; a viewer makes it a refresh.
    const snapshots = createSnapshotService({ source: { quota } as never });
    snapshots.addViewer();
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: { snapshots } as never,
      dispose: async () => snapshots.close(),
    } as never);
    await setupPlugin({ ...ctx, event: { subscribe: queue.subscribe } });
    await vi.waitFor(() => expect(queue.pulls).toBeGreaterThan(0));

    queue.push({ type: "credential.updated", data: { integrationID: "opencode" } });
    queue.push({ type: "credential.switched", data: { integrationID: "opencode" } });
    queue.push({ type: "credential.updated", data: { integrationID: "opencode" } });
    await vi.waitFor(() => expect(quota).toHaveBeenCalledTimes(1));
    expect(quota).toHaveBeenCalledWith({ refresh: true });
    expect(clearOpenCodeGoNotSubscribed).toHaveBeenCalledTimes(3);

    queue.push({ type: "provider.updated", data: { providerID: "opencode-go" } });
    // Past the refresh coalescing window: provider.updated must not schedule one.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(quota).toHaveBeenCalledTimes(1);
    expect(clearOpenCodeGoNotSubscribed).toHaveBeenCalledTimes(3);

    queue.push({ type: "credential.updated", data: { integrationID: "opencode" } });
    await vi.waitFor(() => expect(quota).toHaveBeenCalledTimes(2));
    expect(clearOpenCodeGoNotSubscribed).toHaveBeenCalledTimes(4);
  });

  it.each([
    "error",
    "clean end",
  ] as const)("reconnects the host event stream after %s and publishes the resumed source state", async (termination) => {
    const ctx = createContext();
    let attemptCount = 0;
    let pushReconnectedEvent!: (event: unknown) => void;
    const subscribe = vi.fn(({ signal }: { signal: AbortSignal }) => {
      attemptCount += 1;
      const attempt = attemptCount;
      return {
        async *[Symbol.asyncIterator]() {
          if (attempt === 1) {
            yield {
              type: "session.step.ended",
              created: 10_000,
              data: {
                sessionID: "ses_host_reconnect",
                assistantMessageID: "msg_before_gap",
                finish: "stop",
                tokens: { input: 10, cache: { read: 5, write: 0 } },
              },
            };
            if (termination === "error") throw new Error("transient stream failure");
            return;
          }

          const event = await new Promise<unknown | undefined>((resolve) => {
            const onAbort = () => resolve(undefined);
            signal.addEventListener("abort", onAbort, { once: true });
            pushReconnectedEvent = (value) => {
              signal.removeEventListener("abort", onAbort);
              resolve(value);
            };
          });
          if (event !== undefined) yield event;
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", resolve, { once: true }),
          );
        },
      };
    });
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    cacheEventEmit.mockClear();

    const cleanup = await setupPlugin({ ...ctx, rpc: {} as never, event: { subscribe } });
    try {
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      const signals = subscribe.mock.calls.map(([input]) => input.signal);
      expect(signals[0]).toBe(signals[1]);

      pushReconnectedEvent({
        type: "session.step.ended",
        created: 20_000,
        data: {
          sessionID: "ses_host_reconnect",
          assistantMessageID: "msg_after_gap",
          finish: "stop",
          tokens: { input: 20, cache: { read: 10, write: 0 } },
          content: "private message content must not cross RPC",
        },
      });
      await vi.waitFor(() =>
        expect(
          cacheEventEmit.mock.calls.some(
            ([, event]) =>
              event.cacheObserverEvent?.type === "session.step.ended" &&
              event.cacheObserverEvent.data.assistantMessageID === "msg_after_gap",
          ),
        ).toBe(true),
      );

      const events = cacheEventEmit.mock.calls.map(([, event]) => event.cacheObserverEvent);
      const sourceEvents = events.filter((event) => event?.type === "source.status");
      expect(sourceEvents.map((event) => event.data.state)).toEqual([
        "observed",
        "unavailable",
        "observed",
      ]);
      expect(sourceEvents.map((event) => event.data.sourceBinding)).toEqual([
        expect.any(String),
        expect.any(String),
        expect.any(String),
      ]);
      expect(new Set(sourceEvents.map((event) => event.data.sourceBinding)).size).toBe(1);
      expect(JSON.stringify(cacheEventEmit.mock.calls)).not.toContain("private message content");
    } finally {
      await cleanup?.();
    }
  });

  it("uses independent source bindings for same-location plugin setups", async () => {
    const signalSources: Array<{ signal: AbortSignal }> = [];
    const createLongLivedContext = () => ({
      ...createContext(),
      event: {
        subscribe: ({ signal }: { signal: AbortSignal }) => {
          signalSources.push({ signal });
          return {
            async *[Symbol.asyncIterator]() {
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true }),
              );
            },
          };
        },
      },
      rpc: {} as never,
    });
    const sourceRuntime = { snapshots: {}, settings: {} } as never;
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: sourceRuntime,
      dispose: async () => {},
    } as never);
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: sourceRuntime,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    cacheEventEmit.mockClear();

    const firstCleanup = await setupPlugin(createLongLivedContext());
    const secondCleanup = await setupPlugin(createLongLivedContext());
    try {
      const firstSnapshot = vi.mocked(registerDashboardRpc).mock.calls[0]?.[2]?.onWatchSnapshot;
      const secondSnapshot = vi.mocked(registerDashboardRpc).mock.calls[1]?.[2]?.onWatchSnapshot;
      expect(firstSnapshot).toEqual(expect.any(Function));
      expect(secondSnapshot).toEqual(expect.any(Function));
      firstSnapshot?.("attempt-first");
      firstSnapshot?.("attempt-first");
      secondSnapshot?.("attempt-second");
      await vi.waitFor(() => expect(cacheEventEmit).toHaveBeenCalledTimes(3));

      const sourceEvents = cacheEventEmit.mock.calls.map(([, event]) => event.cacheObserverEvent);
      const firstAttemptEvents = sourceEvents.filter(
        (event) => event.data.attemptNonce === "attempt-first",
      );
      const secondAttemptEvents = sourceEvents.filter(
        (event) => event.data.attemptNonce === "attempt-second",
      );
      expect(firstAttemptEvents).toHaveLength(2);
      expect(secondAttemptEvents).toHaveLength(1);
      expect(firstAttemptEvents[0]?.data.sourceBinding).toEqual(expect.any(String));
      expect(firstAttemptEvents[0]?.data.sourceBinding).toBe(
        firstAttemptEvents[1]?.data.sourceBinding,
      );
      expect(secondAttemptEvents[0]?.data.sourceBinding).toEqual(expect.any(String));
      expect(firstAttemptEvents[0]?.data.sourceBinding).not.toBe(
        secondAttemptEvents[0]?.data.sourceBinding,
      );
    } finally {
      await secondCleanup();
      await firstCleanup();
    }
  });

  it("logs why the host event stream failed before retrying, without tokens", async () => {
    const ctx = createContext();
    const token = `eyJ${"a".repeat(24)}.${"b".repeat(24)}.${"c".repeat(24)}`;
    const subscribe = vi.fn(() => ({
      // biome-ignore lint/correctness/useYield: the stream fails before its first event
      async *[Symbol.asyncIterator]() {
        throw new Error(`event stream closed ${token}`);
      },
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const cleanup = await setupPlugin({ ...ctx, event: { subscribe } });
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "[opencode-quota-gui] host event subscription failed; retrying: event stream closed [redacted]",
      ),
    );
    await cleanup?.();
    warn.mockRestore();
  });

  it("cancels the pending host event retry when the plugin is disposed", async () => {
    const ctx = createContext();
    const subscribe = vi.fn(() => ({
      // biome-ignore lint/correctness/useYield: the stream fails before its first event
      async *[Symbol.asyncIterator]() {
        throw new Error("transient stream failure");
      },
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const cleanup = await setupPlugin({ ...ctx, event: { subscribe } });
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "[opencode-quota-gui] host event subscription failed; retrying: transient stream failure",
      ),
    );
    await cleanup?.();
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    expect(subscribe).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("stops the credential event subscription silently on cleanup", async () => {
    const ctx = createContext();
    const subscribe = vi.fn(({ signal }: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        throw new DOMException("This operation was aborted", "AbortError");
      },
    }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const cleanup = await setupPlugin({ ...ctx, event: { subscribe } });
    await cleanup?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warn.mock.calls.flat().join("\n")).not.toContain("credential event subscription");
    warn.mockRestore();
  });

  it("forwards minimal assistant-step cache evidence over the existing host and RPC lifecycles", async () => {
    const ctx = createContext();
    let pushHostEvent!: (event: unknown) => void;
    let signal: AbortSignal | undefined;
    const nextEvent = () =>
      new Promise<unknown>((resolve) => {
        pushHostEvent = resolve;
      });
    const subscribe = vi.fn(({ signal: nextSignal }: { signal: AbortSignal }) => {
      signal = nextSignal;
      return {
        async *[Symbol.asyncIterator]() {
          while (!nextSignal.aborted) yield await nextEvent();
        },
      };
    });
    const created = 1_700_000_000_000;
    const hostEvent = {
      type: "session.step.ended",
      id: "evt_step_1",
      created,
      data: {
        sessionID: "ses_opaque",
        assistantMessageID: "msg_opaque",
        finish: "stop",
        cost: 1.25,
        tokens: { input: 10, output: 99, reasoning: 8, cache: { read: 0, write: 4 } },
        model: { providerID: "must-not-cross", modelID: "must-not-cross" },
      },
      metadata: { prompt: "must-not-cross" },
    };
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    cacheEventEmit.mockClear();

    const cleanup = await setupPlugin({
      ...ctx,
      rpc: {} as never,
      event: { subscribe },
    });
    expect(subscribe).toHaveBeenCalledOnce();
    expect(registerDashboardRpc).toHaveBeenCalledOnce();

    pushHostEvent(hostEvent);
    await vi.waitFor(() => expect(cacheEventEmit).toHaveBeenCalledTimes(2));
    expect(cacheEventEmit).toHaveBeenNthCalledWith(1, "invalidated", {
      topic: "cache.observer",
      at: created,
      cacheObserverEvent: {
        type: "source.status",
        created,
        data: { state: "observed", sourceBinding: expect.any(String) },
      },
    });
    expect(cacheEventEmit).toHaveBeenNthCalledWith(2, "invalidated", {
      topic: "cache.observer",
      at: created,
      cacheObserverEvent: {
        type: "session.step.ended",
        created,
        data: {
          sessionID: "ses_opaque",
          assistantMessageID: "msg_opaque",
          tokens: { input: 10, cache: { read: 0, write: 4 } },
        },
      },
    });

    await cleanup?.();
    expect(signal?.aborted).toBe(true);
    expect(subscribe).toHaveBeenCalledOnce();
  });

  it("relays projected cache events received before RPC registration without retaining content", async () => {
    const ctx = createContext();
    let pushHostEvent!: (event: unknown) => void;
    let waitingForHostEvent = false;
    const nextEvent = () =>
      new Promise<unknown>((resolve) => {
        waitingForHostEvent = true;
        pushHostEvent = (event) => {
          waitingForHostEvent = false;
          resolve(event);
        };
      });
    const subscribe = vi.fn(({ signal }: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        while (!signal.aborted) {
          const event = await nextEvent();
          yield event;
        }
      },
    }));
    const created = 1_700_000_000_100;
    const startedEvent = {
      type: "session.step.started",
      created,
      data: {
        sessionID: "ses_pre_registration",
        assistantMessageID: "msg_pre_registration",
        model: { providerID: "openai", id: "gpt-test" },
        started: created - 10,
      },
    };
    const hostEvent = {
      type: "session.step.ended",
      created,
      data: {
        sessionID: "ses_pre_registration",
        assistantMessageID: "msg_pre_registration",
        finish: "stop",
        tokens: { input: 20, cache: { read: 10, write: 0 } },
        content: "private event content must not cross RPC",
      },
    };
    let resolveRegistration!: (registration: {
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }) => void;
    const registration = new Promise<{
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }>((resolve) => {
      resolveRegistration = resolve;
    });
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    vi.mocked(registerDashboardRpc).mockImplementationOnce(async () => registration as never);
    cacheEventEmit.mockClear();

    const setup = setupPlugin({ ...ctx, rpc: {} as never, event: { subscribe } });
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(waitingForHostEvent).toBe(true));
    pushHostEvent(startedEvent);
    await vi.waitFor(() => expect(waitingForHostEvent).toBe(true));
    pushHostEvent(hostEvent);
    await Promise.resolve();
    await Promise.resolve();
    expect(cacheEventEmit).not.toHaveBeenCalled();

    resolveRegistration({ events: { emit: cacheEventEmit }, dispose: async () => {} });
    const cleanup = await setup;
    await vi.waitFor(() => expect(cacheEventEmit).toHaveBeenCalledTimes(3));
    expect(cacheEventEmit).toHaveBeenNthCalledWith(1, "invalidated", {
      topic: "cache.observer",
      at: created,
      cacheObserverEvent: {
        type: "source.status",
        created,
        data: { state: "observed", sourceBinding: expect.any(String) },
      },
    });
    expect(cacheEventEmit).toHaveBeenNthCalledWith(2, "invalidated", {
      topic: "cache.observer",
      at: created,
      cacheObserverEvent: {
        type: "session.step.started",
        created,
        data: {
          sessionID: "ses_pre_registration",
          assistantMessageID: "msg_pre_registration",
          model: { providerID: "openai", id: "gpt-test" },
          started: created - 10,
        },
      },
    });
    expect(cacheEventEmit).toHaveBeenNthCalledWith(3, "invalidated", {
      topic: "cache.observer",
      at: created,
      cacheObserverEvent: {
        type: "session.step.ended",
        created,
        data: {
          sessionID: "ses_pre_registration",
          assistantMessageID: "msg_pre_registration",
          tokens: { input: 20, cache: { read: 10, write: 0 } },
        },
      },
    });
    expect(JSON.stringify(cacheEventEmit.mock.calls)).not.toContain("private event content");

    await cleanup?.();
  });

  it("replays buffered cache events before publishing a host stream failure to Native", async () => {
    const ctx = createContext();
    const created = 1_700_000_000_200;
    const sessionId = "ses_failed_pre_registration";
    const messageId = "msg_failed_pre_registration";
    const subscribe = vi.fn(({ signal }: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "session.step.started",
          created,
          data: {
            sessionID: sessionId,
            assistantMessageID: messageId,
            model: { providerID: "openai", id: "gpt-test" },
            started: created - 10,
          },
        };
        yield {
          type: "session.step.ended",
          created: created + 100,
          data: {
            sessionID: sessionId,
            assistantMessageID: messageId,
            finish: "stop",
            tokens: { input: 20, cache: { read: 10, write: 0 } },
            content: "private event content must not cross RPC",
          },
        };
        if (!signal.aborted) throw new Error("host stream ended");
      },
    }));
    let resolveRegistration!: (registration: {
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }) => void;
    const registration = new Promise<{
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }>((resolve) => {
      resolveRegistration = resolve;
    });
    const emit = vi.fn(async () => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    vi.mocked(registerDashboardRpc).mockImplementationOnce(async () => registration as never);

    let resolveRegistrationCalled = false;
    let cleanup: (() => Promise<void> | void) | undefined;
    const setup = setupPlugin({ ...ctx, rpc: {} as never, event: { subscribe } });
    try {
      await vi.waitFor(() => expect(registerDashboardRpc).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(warn).toHaveBeenCalledWith(
          "[opencode-quota-gui] host event subscription failed; retrying: host stream ended",
        ),
      );
      expect(emit).not.toHaveBeenCalled();

      resolveRegistration({ events: { emit }, dispose: async () => {} });
      resolveRegistrationCalled = true;
      cleanup = await setup;
      await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(4));

      const relayedEvents = emit.mock.calls.map(([, eventData]) => eventData.cacheObserverEvent);
      expect(relayedEvents.map((event) => event?.type)).toEqual([
        "source.status",
        "session.step.started",
        "session.step.ended",
        "source.status",
      ]);
      expect(relayedEvents[0]).toMatchObject({
        type: "source.status",
        data: { state: "observed" },
      });
      expect(relayedEvents.at(-1)).toMatchObject({
        type: "source.status",
        data: { state: "unavailable" },
      });
      expect(JSON.stringify(emit.mock.calls)).not.toContain("private event content");
    } finally {
      if (!resolveRegistrationCalled) {
        resolveRegistration({ events: { emit }, dispose: async () => {} });
      }
      cleanup ??= await setup;
      await cleanup?.();
      warn.mockRestore();
    }
  });

  it("keeps credential events responsive and disposes while a cache emitter remains unresolved", async () => {
    const ctx = createContext();
    const host = createHostEventQueue();
    const deepseek = {
      integrationId: "deepseek",
      id: "cred_deepseek",
      label: "default",
      registered: true,
      method: "key" as const,
      value: { type: "key", key: "old-key" } as Record<string, unknown>,
    };
    const integration = createFakeIntegration([deepseek]);
    let finishStartedEmission!: () => void;
    const startedEmission = new Promise<void>((resolve) => {
      finishStartedEmission = resolve;
    });
    const emit = vi.fn(
      async (
        _name: string,
        data: {
          cacheObserverEvent?: {
            type: string;
            data?: { assistantMessageID?: string; state?: string };
          };
        },
      ) => {
        if (data.cacheObserverEvent?.type === "session.step.started") await startedEmission;
      },
    );
    const rpcDispose = vi.fn(async () => {});
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    vi.mocked(registerDashboardRpc).mockImplementationOnce(
      async () =>
        ({
          events: { emit },
          dispose: rpcDispose,
        }) as never,
    );

    const cleanup = await setupPlugin({
      ...ctx,
      integration,
      rpc: {} as never,
      event: { subscribe: host.subscribe },
    });
    let stopping: Promise<void> | undefined;
    try {
      const read = () => readAuthFileCached({ maxAgeMs: 60_000, integrationIds: ["deepseek"] });
      await expect(read()).resolves.toEqual({ deepseek: { type: "api", key: "old-key" } });
      host.push({
        type: "session.step.started",
        created: 10_000,
        data: {
          sessionID: "ses_slow_emitter",
          assistantMessageID: "msg_slow_first",
          model: { providerID: "openai", id: "gpt-test" },
          started: 9_900,
        },
      });
      await vi.waitFor(() =>
        expect(
          emit.mock.calls.some(
            ([, data]) => data.cacheObserverEvent?.type === "session.step.started",
          ),
        ).toBe(true),
      );

      deepseek.value = { type: "key", key: "new-key" };
      host.push({
        type: "credential.updated",
        data: { integrationID: "deepseek", credentialID: "cred_deepseek" },
      });
      await vi.waitFor(async () =>
        expect(await read()).toEqual({ deepseek: { type: "api", key: "new-key" } }),
      );

      stopping = Promise.resolve(cleanup?.());
      const disposedBeforeEmitterSettled = await Promise.race([
        stopping.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      ]);
      expect(disposedBeforeEmitterSettled).toBe(true);
      expect(host.signal?.aborted).toBe(true);
      expect(rpcDispose).toHaveBeenCalledOnce();
    } finally {
      finishStartedEmission();
      if (stopping !== undefined) await stopping;
      else await cleanup?.();
    }

    expect(
      emit.mock.calls.filter(
        ([, data]) => data.cacheObserverEvent?.type === "session.step.started",
      ),
    ).toHaveLength(1);
  });

  it("bounds the registered cache relay and reports a gap after a stalled emitter recovers", async () => {
    const ctx = createContext();
    const host = createHostEventQueue();
    let finishFirstEmission!: () => void;
    const firstEmission = new Promise<void>((resolve) => {
      finishFirstEmission = resolve;
    });
    const emit = vi.fn(
      async (
        _name: string,
        data: {
          cacheObserverEvent?: {
            type: string;
            data?: { assistantMessageID?: string; state?: string };
          };
        },
      ) => {
        if (
          data.cacheObserverEvent?.type === "session.step.started" &&
          data.cacheObserverEvent.data?.assistantMessageID === "msg_stalled_first"
        ) {
          await firstEmission;
        }
      },
    );
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    vi.mocked(registerDashboardRpc).mockImplementationOnce(
      async () =>
        ({
          events: { emit },
          dispose: vi.fn(async () => {}),
        }) as never,
    );

    const cleanup = await setupPlugin({
      ...ctx,
      rpc: {} as never,
      event: { subscribe: host.subscribe },
    });
    host.push({
      type: "session.step.started",
      created: 30_000,
      data: {
        sessionID: "ses_stalled_relay",
        assistantMessageID: "msg_stalled_first",
        model: { providerID: "openai", id: "gpt-test" },
        started: 29_900,
      },
    });
    await vi.waitFor(() =>
      expect(
        emit.mock.calls.some(
          ([, data]) =>
            data.cacheObserverEvent?.type === "session.step.started" &&
            data.cacheObserverEvent.data?.assistantMessageID === "msg_stalled_first",
        ),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(host.pulls).toBe(2));

    for (let index = 0; index < 513; index += 1) {
      host.push({
        type: "session.step.started",
        created: 30_100 + index,
        data: {
          sessionID: "ses_stalled_relay",
          assistantMessageID: `msg_stalled_${index}`,
          model: { providerID: "openai", id: "gpt-test" },
          started: 30_000 + index,
        },
      });
    }
    await vi.waitFor(() => expect(host.pulls).toBe(515));
    finishFirstEmission();

    await vi.waitFor(() =>
      expect(
        emit.mock.calls.filter(
          ([, data]) => data.cacheObserverEvent?.type === "session.step.started",
        ),
      ).toHaveLength(513),
    );
    const relayedMessageIds = emit.mock.calls
      .map(([, data]) => data.cacheObserverEvent)
      .filter((event) => event?.type === "session.step.started")
      .map((event) => event?.data?.assistantMessageID);
    expect(relayedMessageIds[0]).toBe("msg_stalled_first");
    expect(relayedMessageIds[1]).toBe("msg_stalled_1");
    expect(relayedMessageIds.at(-1)).toBe("msg_stalled_512");
    expect(
      emit.mock.calls.some(
        ([, data]) =>
          data.cacheObserverEvent?.type === "source.status" &&
          data.cacheObserverEvent.data?.state === "unavailable",
      ),
    ).toBe(true);
    await cleanup?.();
  });

  it("bounds cache events buffered before RPC registration and reports a dropped-event gap", async () => {
    const ctx = createContext();
    const host = createHostEventQueue();
    let resolveRegistration!: (registration: {
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }) => void;
    const registration = new Promise<{
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }>((resolve) => {
      resolveRegistration = resolve;
    });
    const emit = vi.fn(async () => {});
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    vi.mocked(registerDashboardRpc).mockImplementationOnce(async () => registration as never);

    const setup = setupPlugin({
      ...ctx,
      rpc: {} as never,
      event: { subscribe: host.subscribe },
    });
    await vi.waitFor(() => expect(registerDashboardRpc).toHaveBeenCalledOnce());
    for (let index = 0; index < 513; index += 1) {
      host.push({
        type: "session.step.started",
        created: 20_000 + index,
        data: {
          sessionID: "ses_bounded_relay",
          assistantMessageID: `msg_${index}`,
          model: { providerID: "openai", id: "gpt-test" },
          started: 19_000 + index,
        },
      });
    }
    await vi.waitFor(() => expect(host.pulls).toBe(514));
    resolveRegistration({ events: { emit }, dispose: async () => {} });
    const cleanup = await setup;
    await vi.waitFor(() =>
      expect(
        emit.mock.calls.filter(
          ([, data]) => data.cacheObserverEvent?.type === "session.step.started",
        ),
      ).toHaveLength(512),
    );

    const startedEvents = emit.mock.calls
      .map(([, data]) => data.cacheObserverEvent)
      .filter((event) => event?.type === "session.step.started");
    expect(startedEvents[0]?.data).toMatchObject({ assistantMessageID: "msg_1" });
    expect(startedEvents.at(-1)?.data).toMatchObject({ assistantMessageID: "msg_512" });
    expect(
      emit.mock.calls.some(
        ([, data]) =>
          data.cacheObserverEvent?.type === "source.status" &&
          data.cacheObserverEvent.data?.state === "unavailable",
      ),
    ).toBe(true);
    await cleanup?.();
  });

  it("does not revive the host source after it becomes unavailable during overflow draining", async () => {
    const ctx = createContext();
    const host = createHostEventQueue();
    let resolveRegistration!: (registration: {
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }) => void;
    const registration = new Promise<{
      events: { emit: typeof cacheEventEmit };
      dispose: () => Promise<void>;
    }>((resolve) => {
      resolveRegistration = resolve;
    });
    let releaseBacklogEvent!: () => void;
    const emit = vi.fn(async (_name: string, data: Record<string, any>) => {
      if (
        data.cacheObserverEvent?.type === "session.step.started" &&
        data.cacheObserverEvent.data?.assistantMessageID === "msg_1"
      ) {
        await new Promise<void>((resolve) => {
          releaseBacklogEvent = resolve;
        });
      }
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    vi.mocked(registerDashboardRpc).mockImplementationOnce(async () => registration as never);

    const setup = setupPlugin({
      ...ctx,
      rpc: {} as never,
      event: { subscribe: host.subscribe },
    });
    await vi.waitFor(() => expect(registerDashboardRpc).toHaveBeenCalledOnce());
    for (let index = 0; index < 513; index += 1) {
      host.push({
        type: "session.step.started",
        created: 30_000 + index,
        data: {
          sessionID: "ses_overflow_source_race",
          assistantMessageID: `msg_${index}`,
          model: { providerID: "openai", id: "gpt-test" },
          started: 29_000 + index,
        },
      });
    }
    await vi.waitFor(() => expect(host.pulls).toBe(514));
    resolveRegistration({ events: { emit }, dispose: async () => {} });
    const cleanup = await setup;

    await vi.waitFor(() => expect(releaseBacklogEvent).toBeTypeOf("function"));
    host.end();
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        "[opencode-quota-gui] host event subscription failed; retrying: host event stream ended",
      ),
    );
    releaseBacklogEvent();

    await vi.waitFor(() => {
      expect(
        emit.mock.calls.filter(
          ([, data]) => data.cacheObserverEvent?.type === "session.step.started",
        ),
      ).toHaveLength(512);
      expect(
        emit.mock.calls.filter(
          ([, data]) =>
            data.cacheObserverEvent?.type === "source.status" &&
            data.cacheObserverEvent.data?.state === "unavailable",
        ),
      ).toHaveLength(2);
    });
    const sourceStates = emit.mock.calls
      .map(([, data]) => data.cacheObserverEvent)
      .filter((event) => event?.type === "source.status")
      .map((event) => event?.data?.state);
    expect(sourceStates).toEqual(["unavailable", "unavailable"]);

    warn.mockRestore();
    await cleanup?.();
  });

  it("does not treat model.list settings at Started-event arrival as dispatch-bound TTL evidence", async () => {
    const ctx = createContext();
    let pushHostEvent!: (event: unknown) => void;
    const nextEvent = () =>
      new Promise<unknown>((resolve) => {
        pushHostEvent = resolve;
      });
    const subscribe = vi.fn(({ signal }: { signal: AbortSignal }) => ({
      async *[Symbol.asyncIterator]() {
        while (!signal.aborted) yield await nextEvent();
      },
    }));
    const modelList = vi.fn().mockResolvedValue({
      data: [
        {
          id: "claude-test",
          providerID: "anthropic",
          package: "@opencode/ai/providers/anthropic",
          settings: { cache: { ttl: "1h" } },
        },
      ],
    });
    const created = 1_700_000_000_000;
    vi.mocked(startDashboard).mockResolvedValueOnce({
      runtime: {} as never,
      dispose: async () => {},
    } as never);
    vi.mocked(registerDashboardRpc).mockClear();
    cacheEventEmit.mockClear();

    const cleanup = await setupPlugin({
      ...ctx,
      model: { list: modelList },
      rpc: {} as never,
      event: { subscribe },
    });
    pushHostEvent({
      type: "session.step.started",
      id: "evt_started",
      created,
      data: {
        sessionID: "ses_started",
        assistantMessageID: "msg_started",
        agent: "build",
        model: { providerID: "anthropic", id: "claude-test", variant: "default" },
        started: created - 100,
      },
    });

    await vi.waitFor(() => expect(cacheEventEmit).toHaveBeenCalledTimes(2));
    expect(modelList).not.toHaveBeenCalled();
    expect(cacheEventEmit).toHaveBeenNthCalledWith(2, "invalidated", {
      topic: "cache.observer",
      at: created,
      cacheObserverEvent: {
        type: "session.step.started",
        created,
        data: {
          sessionID: "ses_started",
          assistantMessageID: "msg_started",
          model: { providerID: "anthropic", id: "claude-test" },
          started: created - 100,
        },
      },
    });

    await cleanup?.();
  });

  it("fences an in-flight alias evidence refresh after teardown", async () => {
    const recordEvidence = vi.mocked(recordClaudeAgentModelEvidence);
    recordEvidence.mockClear();
    let releaseEvidence!: () => void;
    recordEvidence.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          releaseEvidence = resolve;
        }),
    );

    const modelList = vi.fn().mockResolvedValue({ data: [] });
    const cleanup = await setupPlugin({
      ...createContext(),
      provider: {
        list: vi.fn().mockResolvedValue({ data: [{ id: "claude-agent" }] }),
      },
      model: { list: modelList },
      rpc: {} as never,
      event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    });

    await vi.waitFor(() => expect(recordEvidence).toHaveBeenCalledTimes(1));
    const shouldAbort = recordEvidence.mock.calls[0]?.[1]?.shouldAbort;
    expect(modelList).toHaveBeenCalledTimes(1);
    expect(shouldAbort?.()).toBe(false);

    await cleanup();
    expect(shouldAbort?.()).toBe(true);

    releaseEvidence();
  });
});
