import { describe, expect, it, vi } from "vitest";

import {
  type DashboardRpcCacheObserverHistoryInvocation,
  type DashboardRpcCacheObserverHistoryOutput,
  isDashboardRpcCacheObserverHistoryOutput,
} from "../src/contracts/cache-observer.js";
import type { DashboardEvent, GuiSettingsStore } from "../src/contracts/dashboard.js";
import type { CacheObserverHistorySource } from "../src/gui/cache-observer-history.js";
import {
  type DashboardRpcRegister,
  type DashboardRpcRuntime,
  registerDashboardRpc,
} from "../src/gui/rpc.js";
import type { SnapshotService } from "../src/gui/snapshot-service.js";
import { DashboardRpc } from "../src/rpc.js";

/**
 * The history RPC's answer, from the host's own read to the wire.
 *
 * 1.4.0's rule is the subject: at most one invocation per session, taken from
 * the newest eligible assistant message, and nothing older than the first
 * completed compaction. The read is also the one place a concurrent call can
 * load the host's context twice, so the one-in-flight read is covered here,
 * including after a rejection. A reply that is not a message array is a host
 * fault and must not read as an empty history, and a message whose identity the
 * output contract cannot carry is skipped rather than answered.
 */

type RpcMethodName = keyof typeof DashboardRpc.methods;
type AnyHandler = (
  input: unknown,
  context: {
    signal: AbortSignal;
    error: (type: string, message: string, data?: unknown) => unknown;
  },
) => Promise<unknown>;

type CapturedRegistration = {
  handlers: Record<RpcMethodName, AnyHandler>;
  emit: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
};

type StandardSchema = {
  "~standard": {
    version: number;
    vendor: string;
    validate: (value: unknown) => unknown;
  };
};

async function validate(
  schema: StandardSchema,
  value: unknown,
): Promise<{ value?: unknown; issues?: ReadonlyArray<{ message: string }> }> {
  return (await schema["~standard"].validate(value)) as {
    value?: unknown;
    issues?: ReadonlyArray<{ message: string }>;
  };
}

/** One assistant message as the host's context read returns it, content included. */
function assistantMessage(
  overrides: {
    id?: string;
    created?: number;
    completed?: number;
    finish?: string;
    error?: unknown;
    model?: Record<string, unknown>;
    tokens?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return {
    type: "assistant",
    id: overrides.id ?? "msg_a",
    finish: overrides.finish ?? "stop",
    model: overrides.model ?? { providerID: "anthropic", id: "claude-test" },
    time: { created: overrides.created ?? 1_000, completed: overrides.completed ?? 1_100 },
    tokens: overrides.tokens ?? { input: 10, cache: { read: 20, write: 0 } },
    ...(overrides.error === undefined ? {} : { error: overrides.error }),
    // Fields the projection must never copy.
    content: [{ type: "text", text: "SECRET_TRANSCRIPT" }],
    metadata: { secret: "SECRET_METADATA" },
    cost: 0.25,
  };
}

function compaction(status: "completed" | "running"): Record<string, unknown> {
  return {
    type: "compaction",
    id: `cmp_${status}`,
    status,
    time: { created: 2_000 },
    summary: "SECRET_SUMMARY",
  };
}

/** The 1.4.0 projection of `assistantMessage()` for session `ses_history`. */
const GOLDEN: DashboardRpcCacheObserverHistoryOutput = {
  invocation: {
    sessionId: "ses_history",
    messageId: "msg_a",
    completedAtMs: 1_100,
    dispatchAtMs: 1_000,
    route: {
      providerId: "anthropic",
      modelId: "claude-test",
      basis: { source: "OpenCode message.list assistant model identity", reference: "msg_a" },
    },
    counts: { fresh: 10, read: 20, write: 0 },
  },
};

function staticSource(messages: readonly unknown[]): CacheObserverHistorySource {
  return { context: vi.fn(async (_input: { sessionID: string }) => messages) };
}

/** A source answering a reply the context route never returns. */
function malformedSource(reply: unknown): CacheObserverHistorySource {
  return {
    context: vi.fn(async (_input: { sessionID: string }) => reply as readonly unknown[]),
  };
}

function createRegistrar() {
  const registrations: CapturedRegistration[] = [];
  const register = vi.fn(async (_definition: unknown, handlers: unknown) => {
    const captured: CapturedRegistration = {
      handlers: handlers as Record<RpcMethodName, AnyHandler>,
      emit: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    };
    registrations.push(captured);
    return { events: { emit: captured.emit }, dispose: captured.dispose };
  });
  return {
    register: register as unknown as DashboardRpcRegister["register"],
    read: () => {
      const captured = registrations[0];
      if (!captured) throw new Error("RPC was not registered");
      return captured;
    },
  };
}

function createRuntime(session?: CacheObserverHistorySource): DashboardRpcRuntime {
  const snapshots = {
    subscribe: vi.fn((_listener: (event: DashboardEvent) => void) => () => undefined),
  } as unknown as SnapshotService;
  const settings = {} as unknown as GuiSettingsStore;
  return { snapshots, settings, ...(session === undefined ? {} : { session }) };
}

/** Register one transport and return the handlers the host would call. */
async function setup(session?: CacheObserverHistorySource): Promise<CapturedRegistration> {
  const registrar = createRegistrar();
  await registerDashboardRpc({ register: registrar.register }, createRuntime(session));
  return registrar.read();
}

async function read(captured: CapturedRegistration, sessionId = "ses_history"): Promise<unknown> {
  return await captured.handlers.cacheObserverHistory(
    { sessionId },
    {
      signal: new AbortController().signal,
      error: (type, message, data) => ({ type, message, data }),
    },
  );
}

function invocationOf(output: unknown): DashboardRpcCacheObserverHistoryInvocation {
  const invocation = (output as DashboardRpcCacheObserverHistoryOutput).invocation;
  if (invocation === undefined) throw new Error("expected one invocation");
  return invocation;
}

describe("dashboard cache observer history RPC", () => {
  it("projects 1.4.0's newest eligible invocation and nothing else", async () => {
    const captured = await setup(
      staticSource([
        { type: "user", id: "msg_user", time: { created: 900 }, content: [] },
        assistantMessage({ id: "msg_old", created: 950, completed: 980 }),
        assistantMessage(),
      ]),
    );

    const output = await read(captured);

    expect(output).toEqual(GOLDEN);
    expect(isDashboardRpcCacheObserverHistoryOutput(output)).toBe(true);
    const accepted = await validate(DashboardRpc.methods.cacheObserverHistory.output, output);
    expect(accepted.issues).toBeUndefined();
    expect(accepted.value).toEqual(GOLDEN);
  });

  it("stops the walk at a completed compaction and reads past a running one", async () => {
    // The newest message is a completed compaction: nothing before it belongs
    // to the epoch this answer dates, so there is no invocation to report.
    const stopped = await setup(staticSource([assistantMessage(), compaction("completed")]));
    await expect(read(stopped)).resolves.toEqual({});

    // A running compaction is not a boundary in 1.4.0; the eligible message
    // before it still answers.
    const running = await setup(staticSource([assistantMessage(), compaction("running")]));
    await expect(read(running)).resolves.toEqual(GOLDEN);
  });

  it("answers an empty object when the session has no eligible request", async () => {
    const empty = await setup(staticSource([]));
    await expect(read(empty)).resolves.toEqual({});

    const ineligible = await setup(
      staticSource([
        { type: "user", id: "msg_user", time: { created: 900 }, content: [] },
        assistantMessage({ finish: "error" }),
        assistantMessage({ id: "msg_interrupted", error: { name: "MessageAbortedError" } }),
      ]),
    );
    await expect(read(ineligible)).resolves.toEqual({});
  });

  it("skips a message whose identity the output contract cannot carry", async () => {
    // The projection copies the message id into the answer; the contract bounds
    // it, so an id of 257 characters is not something a window may receive and
    // the walk reads the older eligible message instead.
    const longMessageId = await setup(
      staticSource([
        assistantMessage({ id: "msg_fallback", created: 900, completed: 950 }),
        assistantMessage({ id: "m".repeat(257), created: 1_000, completed: 1_100 }),
      ]),
    );
    const output = await read(longMessageId);
    expect(invocationOf(output).messageId).toBe("msg_fallback");
    expect(invocationOf(output).completedAtMs).toBe(950);
    expect(isDashboardRpcCacheObserverHistoryOutput(output)).toBe(true);

    // Nothing eligible remains once the only candidate is skipped.
    const onlyLong = await setup(staticSource([assistantMessage({ id: "m".repeat(257) })]));
    await expect(read(onlyLong)).resolves.toEqual({});

    // The route identity is copied too, so a message whose provider id the
    // contract cannot carry is skipped the same way.
    const longProviderId = await setup(
      staticSource([
        assistantMessage(),
        assistantMessage({
          id: "msg_bad_route",
          model: { providerID: "p".repeat(257), id: "claude-test" },
        }),
      ]),
    );
    await expect(read(longProviderId)).resolves.toEqual(GOLDEN);
  });

  it("shares one host read between concurrent calls and reads again after it settles", async () => {
    const resolvers: Array<(messages: readonly unknown[]) => void> = [];
    const context = vi.fn(
      (_input: { sessionID: string }) =>
        new Promise<readonly unknown[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const captured = await setup({ context });

    const first = read(captured);
    const second = read(captured);
    expect(context).toHaveBeenCalledOnce();
    expect(context).toHaveBeenCalledWith({ sessionID: "ses_history" });
    resolvers[0]?.([assistantMessage()]);
    await expect(first).resolves.toEqual(GOLDEN);
    await expect(second).resolves.toEqual(GOLDEN);
    expect(context).toHaveBeenCalledOnce();

    // Settled: the entry is gone, so the next call loads the host again.
    const third = read(captured);
    expect(context).toHaveBeenCalledTimes(2);
    resolvers[1]?.([assistantMessage()]);
    await expect(third).resolves.toEqual(GOLDEN);

    // A different session never joins another session's read.
    const other = read(captured, "ses_other");
    const mine = read(captured);
    expect(context).toHaveBeenCalledTimes(4);
    resolvers[2]?.([assistantMessage()]);
    resolvers[3]?.([assistantMessage()]);
    expect(invocationOf(await other).sessionId).toBe("ses_other");
    expect(invocationOf(await mine).sessionId).toBe("ses_history");
  });

  it("reads the host again after a rejected read", async () => {
    let attempts = 0;
    const context = vi.fn(async (_input: { sessionID: string }) => {
      attempts += 1;
      if (attempts === 1) throw new Error("host read failed: SECRET");
      return [assistantMessage()];
    });
    const captured = await setup({ context });

    await expect(read(captured)).resolves.toEqual({
      type: "internal",
      message: "Internal dashboard error",
      data: {},
    });
    // The failed read settled, so it is not joined by the next call: a rejection
    // must not leave a rejected entry behind for a later window to inherit.
    const recovered = await read(captured);
    expect(recovered).toEqual(GOLDEN);
    expect(context).toHaveBeenCalledTimes(2);
  });

  it("rejects a response carrying extra or invalid fields", async () => {
    const schema = DashboardRpc.methods.cacheObserverHistory.output;
    const golden = invocationOf(GOLDEN);

    for (const accepted of [{}, GOLDEN]) {
      expect((await validate(schema, accepted)).issues).toBeUndefined();
      expect(isDashboardRpcCacheObserverHistoryOutput(accepted)).toBe(true);
    }

    const rejected: unknown[] = [
      // Message content is not part of the contract.
      { invocation: { ...golden, content: [{ type: "text", text: "leak" }] } },
      { ...GOLDEN, extra: true },
      { invocation: { ...golden, messageId: "" } },
      { invocation: { ...golden, counts: { read: -1 } } },
      { invocation: { ...golden, route: { ...golden.route, basis: { source: "unnamed" } } } },
      { invocation: { ...golden, route: { ...golden.route, protocolId: "anthropic-messages" } } },
    ];
    for (const payload of rejected) {
      expect(isDashboardRpcCacheObserverHistoryOutput(payload)).toBe(false);
      expect(await validate(schema, payload)).toEqual({
        issues: [{ message: "output does not match the dashboard contract" }],
      });
    }
  });

  it("never copies message text, tools, metadata or cost into the answer", async () => {
    const captured = await setup(staticSource([assistantMessage()]));

    const output = await read(captured);

    expect(Object.keys(invocationOf(output)).sort()).toEqual([
      "completedAtMs",
      "counts",
      "dispatchAtMs",
      "messageId",
      "route",
      "sessionId",
    ]);
    expect(Object.keys(invocationOf(output).route).sort()).toEqual([
      "basis",
      "modelId",
      "providerId",
    ]);
    expect(JSON.stringify(output)).not.toContain("SECRET");
  });

  it("answers a controlled failure for a reply that is not a message array", async () => {
    // An envelope or a string is a host fault, not "no eligible request": the
    // answer must not read as an empty history.
    for (const reply of [{ data: [assistantMessage()] }, "no history", null]) {
      const captured = await setup(malformedSource(reply));
      await expect(read(captured)).resolves.toEqual({
        type: "internal",
        message: "Internal dashboard error",
        data: {},
      });
    }
  });

  it("answers a controlled failure instead of an empty observation", async () => {
    const failing = await setup({
      context: vi.fn(async () => {
        throw new Error("host read failed: SECRET");
      }),
    });
    await expect(read(failing)).resolves.toEqual({
      type: "internal",
      message: "Internal dashboard error",
      data: {},
    });

    // No Session domain on this host: an empty answer would read as "no
    // eligible request", so the handler reports the controlled failure.
    const absent = await setup();
    await expect(read(absent)).resolves.toEqual({
      type: "internal",
      message: "Internal dashboard error",
      data: {},
    });
  });
});
