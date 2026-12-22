import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DashboardRpcRegister,
  type DashboardRpcRuntime,
  registerDashboardRpc,
} from "../src/gui/rpc.js";
import type { SnapshotService } from "../src/gui/snapshot-service.js";
import type { DashboardRpc } from "../src/rpc.js";

/**
 * The leased `watch`: a viewer the server keeps for a fixed lease and answers
 * at once, instead of a request held open for the window's whole life.
 *
 * It lives in its own file because the lease is the whole subject here: the
 * request never blocks, the server owns the release, and dispose ends it early
 * exactly once. Time is fake, so a whole lease costs nothing.
 */

type RpcMethodName = keyof typeof DashboardRpc.methods;
type AnyHandler = (
  input: unknown,
  context: {
    signal: AbortSignal;
    error: (type: string, message: string, data?: unknown) => unknown;
  },
) => Promise<unknown>;

interface Registration {
  readonly handlers: Record<RpcMethodName, AnyHandler>;
  readonly dispose: () => Promise<void>;
}

function createRegistrar() {
  const registrations: Registration[] = [];
  const register = (async (_definition, handlers) => {
    const registration: Registration = {
      handlers: handlers as Record<RpcMethodName, AnyHandler>,
      dispose: async () => undefined,
    };
    registrations.push(registration);
    return { events: { emit: async () => undefined }, dispose: registration.dispose };
  }) as unknown as DashboardRpcRegister["register"];
  return {
    register,
    registrations,
    read(index = 0): Registration {
      const captured = registrations[index];
      if (captured === undefined) throw new Error("RPC was not registered");
      return captured;
    },
  };
}

function createRuntime() {
  const released: string[] = [];
  const snapshots = {
    addScopedViewer: (scope: string) => {
      let done = false;
      return {
        release: () => {
          if (done) return;
          done = true;
          released.push(scope);
        },
      };
    },
    subscribe: () => () => undefined,
  } as unknown as SnapshotService;
  const runtime = { snapshots, settings: {} } as unknown as DashboardRpcRuntime;
  return { runtime, released };
}

function call(captured: Registration, name: RpcMethodName, input: unknown): Promise<unknown> {
  const handler = captured.handlers[name];
  return handler(input, {
    signal: new AbortController().signal,
    error: (type, message, data) => ({ type, message, data }),
  });
}

async function setup() {
  const registrar = createRegistrar();
  const fake = createRuntime();
  const registration = await registerDashboardRpc({ register: registrar.register }, fake.runtime);
  return { registrar, fake, registration, captured: registrar.read() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a leased dashboard viewer", () => {
  it("answers at once and keeps the viewer until the lease ends", async () => {
    vi.useFakeTimers();
    const { captured, fake } = await setup();

    await expect(call(captured, "watch", { scope: "analytics", lease: true })).resolves.toEqual({
      active: true,
    });
    expect(fake.released).toEqual([]);

    // The server owns the release: the window never holds the request.
    await vi.advanceTimersByTimeAsync(89_999);
    expect(fake.released).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.released).toEqual(["analytics"]);
  });

  it("keeps analytics active across a renewed lease", async () => {
    vi.useFakeTimers();
    const { captured, fake } = await setup();

    await call(captured, "watch", { scope: "analytics", lease: true });
    // The renewal lands halfway through the first lease.
    await vi.advanceTimersByTimeAsync(45_000);
    await call(captured, "watch", { scope: "analytics", lease: true });

    // The first lease ends and the second still covers the scope: one release,
    // never a moment with no viewer.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fake.released).toEqual(["analytics"]);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(fake.released).toEqual(["analytics", "analytics"]);
  });

  it("releases once on dispose and clears its timer", async () => {
    vi.useFakeTimers();
    const { captured, fake, registration } = await setup();
    await call(captured, "watch", { scope: "analytics", lease: true });

    await registration.dispose();
    expect(fake.released).toEqual(["analytics"]);

    // The timer is gone: a second release never comes.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fake.released).toEqual(["analytics"]);
  });

  it("relays the attempt snapshot of a leased watch", async () => {
    const registrar = createRegistrar();
    const fake = createRuntime();
    const onWatchSnapshot = vi.fn();
    const registration = await registerDashboardRpc(
      { register: registrar.register },
      fake.runtime,
      { onWatchSnapshot },
    );

    try {
      await call(registrar.read(), "watch", {
        scope: "analytics",
        lease: true,
        attemptNonce: "n1",
      });
      expect(onWatchSnapshot).toHaveBeenCalledWith("n1");
    } finally {
      await registration.dispose();
    }
  });
});
