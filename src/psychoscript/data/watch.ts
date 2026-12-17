/**
 * The scoped viewers the server polls for.
 *
 * The server does work for a window only while that window holds its `watch`
 * call: one held viewer per scope, and the poll stops when the request ends.
 * So the viewer is window-level state, not mount-level: it is acquired once
 * when the window opens, replaced with a fresh `attemptNonce` when it ends,
 * and re-acquired after a reconnect. Nothing here is called per mount or per
 * event.
 *
 * One hold per scope at a time, never two. `RpcAsync` has no abort of its own,
 * so a second call made while the first is in flight would hold a second
 * viewer: the abandoned request keeps the server polling until its own
 * deadline, and after a server switch it keeps polling the server the window
 * has left. So a hold in flight is never replaced beside itself. A
 * re-acquisition ends the request it replaced with `task.cancel(handle)` — the
 * one call the contract says cancels "a scheduled or waiting task and its
 * pending request" (`opencode.d.ts:11645-11646`). The handle's own
 * `TaskHandle.cancel` promises only "this scheduled task"
 * (`opencode.d.ts:360-363`), which is why the layer never calls it. The
 * replacement then starts where the cancelled hold stood; a hold whose task
 * cannot be cancelled is marked for renewal instead, and its replacement starts
 * from its settle path.
 *
 * A held request always ends: the handler adds a scoped viewer, waits for the
 * request to be aborted, releases the viewer and *then* answers `{ active:
 * false }`. So any resolve — before or after the contract's own deadline
 * (`timeout: 300`) — means the server's poll has stopped, and the response is
 * to acquire the viewer again with a fresh nonce.
 *
 * A renewal is not a retry loop, and our own deadline is not a failure. The hold
 * asks for the 300 s the contract allows and the server keeps the request until
 * it is aborted, so a healthy hold always ends at that deadline — which is the
 * end the server itself reported, and it earns a fresh hold in place with the
 * budget untouched. What the budget guards is the other way a deadline can end:
 * a host that aborts scoped requests instead of holding them answers far sooner
 * than the deadline it was given. So a timeout that lived out at least
 * `DEADLINE_SERVED_SHARE` of its deadline renews for free, a shorter one spends
 * one renewal, and a second short one in a row turns the scope `failed` and
 * waits for the next reconnect or an explicit retry rather than renewing without
 * pause. Any other failure stays failed the same way: retrying it in place would
 * be a retry loop of our own. The decision is a subtraction between the clock
 * reading a hold started with and the one it ended with, never a timer.
 */
import {
  type DashboardReads,
  errorMessage,
  type ReadFailure,
  readEndpoint,
  type ViewScope,
  WATCH_TIMEOUT_SECONDS,
} from "./rpc.js";

/** What a scope's viewer is doing right now. */
export type ViewerState =
  /** A held request is in flight. */
  | "held"
  /** The server answered that it is not holding a viewer; nothing is in flight. */
  | "released"
  /** The last hold failed; no retry is scheduled. */
  | "failed";

/**
 * One running hold, as the host's `task.spawn` hands it back.
 *
 * It is opaque here on purpose: the contract's `TaskHandle.cancel` promises only
 * "this scheduled task" (`opencode.d.ts:360-363`), while ending the request the
 * hold is waiting on is `task.cancel(handle)` (`opencode.d.ts:11645-11646`).
 * The layer keeps the handle and cancels it through the seam below, so the call
 * under test is the documented one.
 */
export interface HoldTask {
  /**
   * Present on the host's `TaskHandle`; this module never calls it, because it
   * is not the call the contract makes for a pending request.
   */
  cancel?(): void;
}

export interface ScopedViewerOptions {
  readonly read: DashboardReads;
  /** The scopes to hold; the panel's two views by default. */
  readonly scopes?: readonly ViewScope[];
  /** Test seam; production makes a fresh nonce for every hold. */
  readonly nonce?: () => string;
  /** Test seam; production runs each hold as a cancellable `task.spawn`. */
  readonly spawn?: (hold: () => Promise<void>) => HoldTask;
  /**
   * Test seam; production ends a hold through `task.cancel(handle)`, the call
   * that also ends "its pending request" (`opencode.d.ts:11645-11646`).
   */
  readonly cancel?: (handle: HoldTask) => void;
  /**
   * Test seam; production reads the wall clock. A hold records the reading it
   * started with and subtracts it when a deadline answers, which is how a hold
   * that lived out its deadline is told from one a host aborted.
   */
  readonly now?: () => number;
}

export interface ScopedViewers {
  /** Starts a hold for each scope that is not holding one. */
  acquire(scopes?: readonly ViewScope[]): void;
  /** Replaces every hold with a fresh attempt (reconnect, server switch, retry). */
  reacquire(scopes?: readonly ViewScope[]): void;
  /**
   * What the scope's viewer is doing: the seam a view that wants to say "the
   * server stopped polling for this window" reads. Nothing draws it today.
   */
  state(scope: ViewScope): ViewerState;
  /**
   * The last hold's failure for the scope, cleared by the next hold: the other
   * half of the same seam, and likewise undrawn today.
   */
  failure(scope: ViewScope): ReadFailure | undefined;
  /**
   * Whether any scope's viewer is `failed`. The next connection edge retries in
   * that case even when it is the window's first reading of `Connected`.
   */
  failed(): boolean;
  /** Ends every hold; no continuation may start a new one. */
  stop(): void;
}

const DEFAULT_SCOPES: readonly ViewScope[] = ["quota", "analytics"];

/** How many consecutive short deadlines a hold may renew in place. */
const MAX_IN_PLACE_RENEWALS = 1;

/**
 * The share of its deadline a hold has to live out for its end to be the normal
 * one. The server keeps a scoped request until it is aborted, so a healthy hold
 * ends at the deadline the client gave it; a host that aborts instead answers
 * far sooner, which is the case the renewal budget guards.
 */
const DEADLINE_SERVED_SHARE = 0.6;

/** The shortest a hold can live and still count as having served its deadline. */
const DEADLINE_SERVED_MS = WATCH_TIMEOUT_SECONDS * 1000 * DEADLINE_SERVED_SHARE;

/**
 * A nonce identifies one hold. It is bounded, control-character-free and unique
 * within the window; the random suffix keeps two windows from colliding on the
 * server's source snapshots.
 */
function createAttemptNonces(): () => string {
  let attempt = 0;
  return () => {
    attempt += 1;
    return `a${attempt}-${Math.random().toString(36).slice(2, 10)}`;
  };
}

/** Runs one hold as a host task, so a re-acquisition can end its request. */
function spawnHold(hold: () => Promise<void>): HoldTask {
  return task.spawn(hold);
}

/** Ends a hold's task and the request it is waiting on. */
function cancelHold(handle: HoldTask): void {
  task.cancel(handle as TaskHandle);
}

interface Hold {
  readonly scope: ViewScope;
  /** Bumped by every hold; a continuation of an older one is ignored. */
  generation: number;
  state: ViewerState;
  failure: ReadFailure | undefined;
  /** The task the current hold runs in; undefined when nothing is in flight. */
  task: HoldTask | undefined;
  /** Set when a replacement was asked for while the hold could not be ended. */
  renew: boolean;
  /** Consecutive short deadlines, bounded by MAX_IN_PLACE_RENEWALS. */
  renewals: number;
  /** The clock reading the current hold started with; 0 when none is in flight. */
  startedAt: number;
}

export function createScopedViewers(options: ScopedViewerOptions): ScopedViewers {
  const nonce = options.nonce ?? createAttemptNonces();
  const spawn = options.spawn ?? spawnHold;
  const cancel = options.cancel ?? cancelHold;
  const now = options.now ?? (() => Date.now());
  const configured = options.scopes ?? DEFAULT_SCOPES;
  const holds = new Map<ViewScope, Hold>();
  let stopped = false;

  function holdFor(scope: ViewScope): Hold {
    const existing = holds.get(scope);
    if (existing !== undefined) return existing;
    const created: Hold = {
      scope,
      generation: 0,
      state: "released",
      failure: undefined,
      task: undefined,
      renew: false,
      renewals: 0,
      startedAt: 0,
    };
    holds.set(scope, created);
    return created;
  }

  function startHold(hold: Hold): void {
    if (stopped) return;
    // One hold per scope: a replacement starts from the settle path, never
    // beside a request that is still in flight.
    if (hold.task !== undefined) {
      hold.renew = true;
      return;
    }
    hold.renew = false;
    hold.generation += 1;
    hold.state = "held";
    hold.failure = undefined;
    const generation = hold.generation;
    // The reading this hold's deadline is measured against, taken where the
    // request starts rather than where the scope was first acquired.
    hold.startedAt = now();
    let running: HoldTask;
    try {
      running = spawn(() => holdOnce(hold, generation));
    } catch (error) {
      hold.state = "failed";
      hold.failure = {
        kind: "unreachable",
        status: 0,
        message: errorMessage(error) ?? `${readEndpoint("watch")}: the hold did not start`,
      };
      return;
    }
    hold.task = running;
  }

  /**
   * Ends the hold in flight and starts the replacement in its place. A task the
   * host will not cancel stays in flight, so its replacement waits for the
   * settle path rather than holding a second viewer beside it.
   */
  function replaceHold(hold: Hold): void {
    if (stopped) return;
    hold.renewals = 0;
    const running = hold.task;
    if (running !== undefined) {
      try {
        cancel(running);
      } catch {
        hold.renew = true;
        return;
      }
      // The cancelled continuation has already been told to stay out of the
      // way: its request is gone and it must not act on the scope.
      hold.task = undefined;
      hold.generation += 1;
    }
    startHold(hold);
  }

  async function holdOnce(hold: Hold, generation: number): Promise<void> {
    let outcome: Awaited<ReturnType<DashboardReads["watch"]>> | undefined;
    let thrown: ReadFailure | undefined;
    try {
      outcome = await options.read.watch({ scope: hold.scope, attemptNonce: nonce() });
    } catch (error) {
      thrown = {
        kind: "unreachable",
        status: 0,
        message: errorMessage(error) ?? `${readEndpoint("watch")}: the hold failed`,
      };
    }
    if (stopped || hold.generation !== generation) return;
    // The request is over, so the scope holds nothing from here on.
    hold.task = undefined;

    if (hold.renew) {
      // A re-acquisition asked for this hold's replacement while it was in
      // flight; this outcome describes the request it replaces.
      hold.renew = false;
      startHold(hold);
      return;
    }

    hold.state = "released";

    if (thrown !== undefined) {
      hold.state = "failed";
      hold.failure = thrown;
      return;
    }

    if (outcome !== undefined && outcome.ok === false) {
      if (outcome.error.kind === "timeout") {
        // How long the hold lived is what tells the two ends of a deadline
        // apart: our own 300 s closed a healthily held request, or the host
        // answered something much sooner than the deadline it was given.
        if (now() - hold.startedAt >= DEADLINE_SERVED_MS) {
          // A hold that lived out its deadline breaks the streak of short ones:
          // the host did hold this request, which is not what the budget guards.
          hold.renewals = 0;
          startHold(hold);
          return;
        }
        if (hold.renewals < MAX_IN_PLACE_RENEWALS) {
          // A deadline that came back early: one renewal in place, then the
          // scope is failed rather than renewed without pause.
          hold.renewals += 1;
          startHold(hold);
          return;
        }
      }
      hold.state = "failed";
      hold.failure = outcome.error;
      return;
    }

    // The server resolves this call only after it released the viewer, so a
    // resolve — `{ active: true }` or `{ active: false }` — means the poll is
    // gone. Acquire it again with a fresh attempt.
    hold.renewals = 0;
    startHold(hold);
  }

  return {
    acquire(scopes = configured) {
      if (stopped) return;
      for (const scope of scopes) {
        const hold = holdFor(scope);
        if (hold.state === "held") continue;
        startHold(hold);
      }
    },

    reacquire(scopes = configured) {
      if (stopped) return;
      for (const scope of scopes) replaceHold(holdFor(scope));
    },

    state: (scope) => holds.get(scope)?.state ?? "released",

    failure: (scope) => holds.get(scope)?.failure,

    failed() {
      for (const hold of holds.values()) {
        if (hold.state === "failed") return true;
      }
      return false;
    },

    stop() {
      if (stopped) return;
      stopped = true;
      for (const hold of holds.values()) {
        hold.generation += 1;
        const running = hold.task;
        hold.task = undefined;
        if (running === undefined) continue;
        try {
          cancel(running);
        } catch {
          // The host already ended it.
        }
      }
      holds.clear();
    },
  };
}
