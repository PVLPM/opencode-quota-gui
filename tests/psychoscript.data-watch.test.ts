import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WatchInput } from "../src/psychoscript/data/rpc.js";
import { createScopedViewers } from "../src/psychoscript/data/watch.js";

/**
 * The window's leased viewer.
 *
 * The window never holds an RPC open: it leases the analytics viewer for 90 s
 * on the server and renews it every 45 s, one call at a time. What is pinned
 * here is that rule and its consequences: at most one call in flight through a
 * reconnect and a switch, a plain renewal carrying no attempt nonce, a failed
 * renewal waiting for the next tick, and nothing renewing after `stop`.
 *
 * Time is fake: a renewal is a timer, advanced by the test, and a call settles
 * through `advanceTimersByTimeAsync(0)`, which runs every pending promise.
 */

type WatchOutcome =
  | { ok: true; data: { active: boolean } }
  | { ok: false; error: { kind: string; status: number; message: string } };

interface WatchCall {
  readonly input: WatchInput;
  readonly promise: Promise<WatchOutcome>;
  resolve(outcome: WatchOutcome): void;
  settled: boolean;
}

function createReads() {
  const calls: WatchCall[] = [];
  const read = {
    read: vi.fn(),
    failure: () => undefined,
    watch(input: WatchInput): Promise<WatchOutcome> {
      let resolve!: (outcome: WatchOutcome) => void;
      const promise = new Promise<WatchOutcome>((settle) => {
        resolve = settle;
      });
      calls.push({ input, promise, resolve, settled: false });
      return promise;
    },
  };
  return { read, calls };
}

/** Answers the call and lets the layer react to it. */
async function settle(call: WatchCall, outcome: WatchOutcome): Promise<void> {
  call.settled = true;
  call.resolve(outcome);
  await vi.advanceTimersByTimeAsync(0);
}

const OK: WatchOutcome = { ok: true, data: { active: true } };

/** The calls that are still unanswered. */
function pending(calls: readonly WatchCall[]): WatchCall[] {
  return calls.filter((call) => !call.settled);
}

function createViewers() {
  const { read, calls } = createReads();
  let attempt = 0;
  const viewers = createScopedViewers({
    read,
    nonce: () => {
      attempt += 1;
      return `n${attempt}`;
    },
  });
  return { viewers, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the scoped viewers", () => {
  it("leases analytics once and renews it every 45 seconds", async () => {
    const { viewers, calls } = createViewers();

    viewers.acquire();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toEqual({ scope: "analytics", lease: true, attemptNonce: "n1" });

    await settle(calls[0], OK);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(calls).toHaveLength(1);

    // The renewal is before the server's 90 s lease ends, so the viewer never
    // lapses; it carries no nonce, which belongs to the attempt.
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.input).toEqual({ scope: "analytics", lease: true });

    await settle(calls[1], OK);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(calls).toHaveLength(3);
  });

  it("keeps at most one call in flight through a reconnect and a switch", async () => {
    const { viewers, calls } = createViewers();

    // The acceptance case: setup, then a reconnect, then a switch, all while
    // the first call is unanswered. The pool thread is one, never three.
    viewers.acquire();
    viewers.reacquire();
    viewers.reacquire();
    expect(calls).toHaveLength(1);
    expect(pending(calls)).toHaveLength(1);

    // The reacquire's fresh attempt takes the place of the answered one: one
    // call, with a new nonce.
    await settle(calls[0], OK);
    expect(calls).toHaveLength(2);
    expect(pending(calls)).toHaveLength(1);
    expect(calls[1]?.input).toEqual({ scope: "analytics", lease: true, attemptNonce: "n2" });
  });

  it("records a failed renewal and waits for the next tick", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire();

    await settle(calls[0], {
      ok: false,
      error: { kind: "rejected", status: 503, message: "watch-refused" },
    });
    expect(viewers.failed()).toBe(true);
    // No retry of its own: the next call is the next tick.
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(45_000);
    expect(calls).toHaveLength(2);

    await settle(calls[1], OK);
    expect(viewers.failed()).toBe(false);
  });

  it("records a renewal that threw", async () => {
    const read = {
      read: vi.fn(),
      failure: () => undefined,
      watch: () => Promise.reject(new Error("the half is gone")),
    };
    const viewers = createScopedViewers({ read, nonce: () => "n1" });
    viewers.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(viewers.failed()).toBe(true);
  });

  it("waits for the unanswered call before renewing", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire();

    // The tick passes while the call is still pending: no second call stacks
    // on it. The next one is scheduled when the first settles.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(calls).toHaveLength(1);

    await settle(calls[0], OK);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(calls).toHaveLength(2);
  });

  it("stops renewing on stop, and drops the answer that arrives after", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire();
    viewers.stop();

    await settle(calls[0], OK);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(calls).toHaveLength(1);

    // A stopped layer starts nothing, an acquire included.
    viewers.acquire();
    viewers.reacquire();
    expect(calls).toHaveLength(1);
  });
});
