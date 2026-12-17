import { afterEach, describe, expect, it, vi } from "vitest";
import { WATCH_TIMEOUT_SECONDS } from "../src/psychoscript/data/rpc.js";
import { createScopedViewers, type HoldTask } from "../src/psychoscript/data/watch.js";

/**
 * The scoped viewers.
 *
 * The server polls for a window only while that window holds its `watch` call,
 * so a hold is window-level state: acquired once, replaced with a fresh attempt
 * when it ends, and never acquired per mount or per event. Each test resolves
 * the hold it is about and awaits the same promise, so the continuation that
 * decides what happens next has already run.
 *
 * `RpcAsync` has no abort, so the invariant these tests pin is that a scope
 * never has two live holds: a re-acquisition cancels the request in flight (the
 * harness marks it `cancelled`, as an aborted request would end) instead of
 * leaving it to poll beside its replacement.
 *
 * The call that ends it is the contract's own: `task.cancel(handle)` cancels "a
 * scheduled or waiting task and its pending request"
 * (`opencode.d.ts:11645-11646`), while the handle's `cancel` promises only the
 * scheduled task (`opencode.d.ts:360-363`). The rig below therefore stands in
 * for `task` itself, not only for the handle.
 *
 * A hold's own deadline is what tells a healthy end from a host that aborts
 * scoped requests, and the layer tells them apart by subtracting the clock
 * reading a hold started with from the one it ended with. The clock below is
 * moved by hand, so a test that holds a viewer for a whole deadline costs no
 * wall time and nothing here waits on a timer.
 */

type WatchOutcome =
  | { ok: true; data: { active: boolean } }
  | { ok: false; error: { kind: string; status: number; message: string } };

interface WatchCall {
  readonly input: { scope: string; attemptNonce: string };
  readonly promise: Promise<WatchOutcome>;
  resolve(outcome: WatchOutcome): void;
  /** Set by the task's cancel: the request is gone, as an aborted RPC is. */
  cancelled: boolean;
  /** Set when the test resolved it. */
  settled: boolean;
}

function createReads() {
  const calls: WatchCall[] = [];
  const read = {
    read: vi.fn(),
    failure: () => undefined,
    watch: (input: { scope: string; attemptNonce: string }): Promise<WatchOutcome> => {
      let resolve!: (outcome: WatchOutcome) => void;
      const promise = new Promise<WatchOutcome>((settle) => {
        resolve = settle;
      });
      calls.push({ input, promise, resolve, cancelled: false, settled: false });
      return promise;
    },
  };
  return { read, calls };
}

/** Resolves the hold and waits until the layer has reacted to it. */
async function settle(call: WatchCall, outcome: WatchOutcome): Promise<void> {
  call.settled = true;
  call.resolve(outcome);
  await call.promise;
}

/** The holds that can still poll for a scope right now. */
function live(calls: readonly WatchCall[], scope?: string): WatchCall[] {
  return calls.filter(
    (call) =>
      !call.settled && !call.cancelled && (scope === undefined || call.input.scope === scope),
  );
}

/**
 * Runs a hold the way the host's `task` does, with a `cancel` the test can
 * drive. A hold opens its request synchronously before its first `await`, so the
 * call it pushed is the one its task owns.
 */
function createSpawn(calls: WatchCall[]) {
  const owned = new Map<HoldTask, WatchCall | undefined>();
  return {
    spawn(hold: () => Promise<void>): HoldTask {
      const opened = calls.length;
      void hold();
      const handle: HoldTask = {
        // The host's own member. This layer must not call it: it is not the
        // call the contract makes for a pending request.
        cancel() {
          throw new Error("TaskHandle.cancel is not the documented abort");
        },
      };
      owned.set(handle, calls[opened]);
      return handle;
    },
    cancel(handle: HoldTask): void {
      const call = owned.get(handle);
      if (call !== undefined) call.cancelled = true;
    },
  };
}

/**
 * The clock a hold measures its deadline with: a test advances it by hand, so a
 * hold that lived out 300 s costs no wall time.
 */
function createClock() {
  let at = 0;
  return {
    now: () => at,
    advance(milliseconds: number) {
      at += milliseconds;
    },
  };
}

function createViewers() {
  const { read, calls } = createReads();
  const clock = createClock();
  let attempt = 0;
  const host = createSpawn(calls);
  const viewers = createScopedViewers({
    read,
    nonce: () => {
      attempt += 1;
      return `n${attempt}`;
    },
    spawn: host.spawn,
    cancel: host.cancel,
    now: clock.now,
  });
  return { viewers, calls, clock };
}

const TIMEOUT_ERROR = {
  kind: "timeout",
  status: 0,
  message: "POST /api/rpc/x/watch: timeout",
};
const TIMEOUT: WatchOutcome = { ok: false, error: TIMEOUT_ERROR };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the scoped viewers", () => {
  it("ends the hold with task.cancel, the call the contract makes for its request", async () => {
    const { read, calls } = createReads();
    const handles: HoldTask[] = [];
    const cancelled: HoldTask[] = [];
    vi.stubGlobal("task", {
      spawn(hold: () => Promise<void>) {
        const handle: HoldTask = {
          cancel() {
            throw new Error("a hold is ended through task.cancel, not through its handle");
          },
        };
        void hold();
        handles.push(handle);
        return handle;
      },
      cancel(handle: HoldTask) {
        cancelled.push(handle);
        // An aborted request is gone, which is what the harness records.
        const call = calls[cancelled.length - 1];
        if (call !== undefined) call.cancelled = true;
      },
      defer(callback: () => void) {
        callback();
      },
    });
    const viewers = createScopedViewers({ read, nonce: () => "n1" });

    // No seam: this is the production path, so the global `task` is the host.
    viewers.acquire(["quota"]);
    expect(handles).toHaveLength(1);
    expect(live(calls)).toHaveLength(1);

    viewers.reacquire(["quota"]);

    // The hold in flight was ended through the documented call, with the handle
    // the host returned, so its request stops polling instead of outliving the
    // window's switch by its 300 s deadline.
    expect(cancelled).toEqual([handles[0]]);
    expect(live(calls, "quota")).toHaveLength(1);
    expect(calls).toHaveLength(2);

    viewers.stop();
    expect(cancelled).toEqual([handles[0], handles[1]]);
    expect(live(calls)).toHaveLength(0);
  });

  it("holds one viewer per scope, each with its own attempt", () => {
    const { viewers, calls } = createViewers();
    expect(calls).toHaveLength(0);

    viewers.acquire();
    expect(calls.map((call) => [call.input.scope, call.input.attemptNonce])).toEqual([
      ["quota", "n1"],
      ["analytics", "n2"],
    ]);
    expect(viewers.state("quota")).toBe("held");
    expect(viewers.state("analytics")).toBe("held");

    // Acquiring again while both holds are alive opens nothing new.
    viewers.acquire();
    expect(calls).toHaveLength(2);
    expect(live(calls)).toHaveLength(2);
  });

  it("renews a deadline once in place, then leaves the scope failed for the next recovery", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire(["quota"]);

    await settle(calls[0], TIMEOUT);

    expect(calls).toHaveLength(2);
    expect(calls[1].input.scope).toBe("quota");
    expect(calls[1].input.attemptNonce).not.toBe(calls[0].input.attemptNonce);
    expect(viewers.state("quota")).toBe("held");
    // An expired deadline is not a failure the UI has to render.
    expect(viewers.failure("quota")).toBeUndefined();

    // A second deadline in a row is not renewed: a host that aborts scoped
    // requests instead of holding them cannot start a loop here.
    await settle(calls[1], TIMEOUT);
    expect(calls).toHaveLength(2);
    expect(viewers.state("quota")).toBe("failed");
    expect(viewers.failure("quota")).toEqual(TIMEOUT_ERROR);
    expect(viewers.failed()).toBe(true);

    // The next reconnect or explicit retry recovers it with a fresh attempt.
    viewers.reacquire(["quota"]);
    expect(calls).toHaveLength(3);
    expect(viewers.state("quota")).toBe("held");
    expect(viewers.failure("quota")).toBeUndefined();
  });

  it("renews a hold the server released while it said the viewer was active", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire(["analytics"]);

    await settle(calls[0], { ok: true, data: { active: true } });

    expect(calls).toHaveLength(2);
    expect(calls[1].input.attemptNonce).not.toBe(calls[0].input.attemptNonce);
  });

  it("renews a hold the server answered after releasing its viewer", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire(["quota"]);

    // The handler holds until the request is aborted and then answers
    // `{ active: false }`, so this resolve is an ended hold, not a decline.
    await settle(calls[0], { ok: true, data: { active: false } });

    expect(calls).toHaveLength(2);
    expect(calls[1].input.attemptNonce).not.toBe(calls[0].input.attemptNonce);
    expect(viewers.state("quota")).toBe("held");
    expect(viewers.failure("quota")).toBeUndefined();
  });

  it("renews a deadline again after a released hold, so the renewal budget is per hold", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire(["quota"]);

    await settle(calls[0], { ok: true, data: { active: false } });
    expect(viewers.state("quota")).toBe("held");

    // The hold this deadline closes is a different one, so it earns its own
    // in-place renewal.
    await settle(calls[1], TIMEOUT);
    expect(calls).toHaveLength(3);
    expect(viewers.state("quota")).toBe("held");
  });

  it("renews a hold that lived out its deadline without spending the budget", async () => {
    const { viewers, calls, clock } = createViewers();
    viewers.acquire(["quota"]);

    // A healthy hold ends at our own 300 s deadline, because the server keeps
    // the request until it is aborted. That is the normal end of a hold, so each
    // one earns its replacement: a window that is simply idle keeps polling
    // instead of dying around ten minutes in with nothing drawn.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      clock.advance(WATCH_TIMEOUT_SECONDS * 1000);
      await settle(calls[attempt], TIMEOUT);

      expect(viewers.state("quota")).toBe("held");
      expect(viewers.failure("quota")).toBeUndefined();
    }

    expect(calls).toHaveLength(5);
    expect(live(calls, "quota")).toHaveLength(1);
    expect(viewers.failed()).toBe(false);
  });

  it("spends a renewal on a deadline that came back early, and again after a full one", async () => {
    const { viewers, calls, clock } = createViewers();
    viewers.acquire(["quota"]);
    const short = WATCH_TIMEOUT_SECONDS * 1000 * 0.2;

    // A host that aborts scoped requests instead of holding them answers far
    // sooner than the deadline it was given. That is what the budget guards.
    clock.advance(short);
    await settle(calls[0], TIMEOUT);
    expect(viewers.state("quota")).toBe("held");
    expect(viewers.failure("quota")).toBeUndefined();

    // A hold that did live out its deadline breaks the streak: the host held
    // this request, so the next short one is not the second of a run.
    clock.advance(WATCH_TIMEOUT_SECONDS * 1000);
    await settle(calls[1], TIMEOUT);
    expect(viewers.state("quota")).toBe("held");

    clock.advance(short);
    await settle(calls[2], TIMEOUT);
    expect(calls).toHaveLength(4);
    expect(viewers.state("quota")).toBe("held");

    // Two short ones in a row are the pattern the budget exists for.
    clock.advance(short);
    await settle(calls[3], TIMEOUT);
    expect(calls).toHaveLength(4);
    expect(viewers.state("quota")).toBe("failed");
    expect(viewers.failure("quota")).toEqual(TIMEOUT_ERROR);
  });

  it("records a failed hold and waits for a reconnect or an explicit retry", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire(["quota"]);

    const failure = { kind: "rejected", status: 503, message: "watch-refused" };
    await settle(calls[0], { ok: false, error: failure });

    expect(calls).toHaveLength(1);
    expect(viewers.state("quota")).toBe("failed");
    expect(viewers.failure("quota")).toEqual(failure);

    // No timer retried it; the next explicit acquisition does, and the new
    // hold clears the failure.
    viewers.reacquire(["quota"]);
    expect(calls).toHaveLength(2);
    expect(calls[1].input.attemptNonce).not.toBe(calls[0].input.attemptNonce);
    expect(viewers.state("quota")).toBe("held");
    expect(viewers.failure("quota")).toBeUndefined();
    expect(viewers.failed()).toBe(false);
  });

  it("records a hold that threw, instead of rejecting", async () => {
    const read = {
      read: vi.fn(),
      failure: () => undefined,
      watch: () => Promise.reject(new Error("the half is gone")),
    };
    const viewers = createScopedViewers({
      read,
      nonce: () => "n1",
      spawn: (hold) => {
        void hold();
        return {};
      },
      cancel: () => undefined,
    });
    viewers.acquire(["quota"]);
    await Promise.resolve();
    await Promise.resolve();

    expect(viewers.state("quota")).toBe("failed");
    expect(viewers.failure("quota")?.message).toBe("the half is gone");
  });

  it("cancels the hold in flight when it is re-acquired, so one hold stays live per scope", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire();
    expect(live(calls)).toHaveLength(2);

    viewers.reacquire();

    // Four requests were made and exactly two can still poll: the replaced ones
    // were ended rather than abandoned, so no scope holds two viewers and no
    // viewer keeps polling a server the window has left.
    expect(calls).toHaveLength(4);
    expect(live(calls)).toHaveLength(2);
    expect(live(calls, "quota")).toHaveLength(1);
    expect(live(calls, "analytics")).toHaveLength(1);

    // The end of a replaced request starts nothing: its continuation is stale.
    await settle(calls[0], TIMEOUT);
    expect(calls).toHaveLength(4);
    expect(live(calls)).toHaveLength(2);
  });

  it("starts nothing once stopped, and leaves every scope released", async () => {
    const { viewers, calls } = createViewers();
    viewers.acquire(["quota"]);
    viewers.reacquire(["quota"]);
    expect(calls).toHaveLength(2);

    await settle(calls[0], { ok: false, error: { kind: "timeout", status: 0, message: "late" } });
    expect(calls).toHaveLength(2);

    viewers.stop();
    // Stopping ends the request in flight: the server stops polling for a window
    // that is going away instead of holding the viewer to its deadline.
    expect(live(calls)).toHaveLength(0);

    await settle(calls[1], { ok: true, data: { active: true } });
    expect(calls).toHaveLength(2);
    expect(viewers.state("quota")).toBe("released");
    expect(viewers.failed()).toBe(false);
  });

  it("acquires every configured scope again on a reacquire with no argument", () => {
    const { viewers, calls } = createViewers();
    viewers.acquire();
    viewers.reacquire();

    expect(calls.map((call) => call.input.scope)).toEqual([
      "quota",
      "analytics",
      "quota",
      "analytics",
    ]);
    expect(new Set(calls.map((call) => call.input.attemptNonce)).size).toBe(4);
    // Every replacement has its own nonce and only the replacements are live.
    expect(live(calls)).toHaveLength(2);
    expect(live(calls, "quota")).toHaveLength(1);
    expect(live(calls, "analytics")).toHaveLength(1);
  });
});
