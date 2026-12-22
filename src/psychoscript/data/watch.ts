/**
 * The window's leased viewer: one short `watch` call, renewed on a timer.
 *
 * The server polls for a window only while that window holds a viewer, and
 * `Server.RpcAsync` blocks one thread of the host's shared plugin-worker pool
 * for the whole request (`tasks.rs:48-52` at v2.6.6): four threads for every
 * plugin and every window in the app. A viewer held open for 300 s therefore
 * competes with every other request, and two windows holding two each can
 * starve the app of threads entirely. So the window leases instead: the server
 * keeps the scoped viewer for a fixed 90 s lease and answers at once, and this
 * layer renews it every 45 s, before it ends. At most one call is in flight, so
 * a window never owns more than one pool thread for its viewer.
 *
 * Only analytics is leased. The server already keeps a host-lifetime quota
 * viewer of its own (`src/gui/lifecycle.ts:770-778`), so a quota lease from
 * every window would add nothing.
 *
 * A failed renewal is recorded and simply waits for the next tick; a
 * reconnect, a server switch or an explicit retry reacquires at once with a
 * fresh attempt nonce, which is the correlation the server's snapshot relay
 * reads. Nothing here is held open, so nothing has to be cancelled: `stop`
 * clears the timer and no continuation renews after it.
 */
import {
  type DashboardReads,
  errorMessage,
  type ReadFailure,
  readEndpoint,
  type ViewScope,
} from "./rpc.js";

export interface ScopedViewerOptions {
  readonly read: DashboardReads;
  /** Test seam; production makes a fresh nonce for every (re)acquisition. */
  readonly nonce?: () => string;
  /** Test seam; production uses the VM's `setTimeout`. */
  readonly setTimer?: (run: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface ScopedViewers {
  /** Starts the lease when none is running. */
  acquire(): void;
  /** Leases right away with a fresh attempt and restarts the tick. */
  reacquire(): void;
  /** Whether the last renewal failed. The next connection edge retries then. */
  failed(): boolean;
  /** Clears the timer; no renewal follows. */
  stop(): void;
}

/** The one scope a window leases. */
const SCOPE: ViewScope = "analytics";

/** How often the lease is renewed; the server keeps one for 90 s. */
const RENEW_MS = 45_000;

interface Lease {
  /** The last renewal's failure, cleared by the next success or reacquire. */
  failure: ReadFailure | undefined;
  /** One call at a time: a renewal never stacks on an unanswered one. */
  inFlight: boolean;
  /** A reacquire asked for a fresh attempt while one was in flight. */
  fresh: boolean;
  timer: unknown;
}

/**
 * A nonce identifies one attempt. It is bounded, control-character-free and
 * unique within the window; the random suffix keeps two windows from colliding
 * on the server's source snapshots.
 */
function createAttemptNonces(): () => string {
  let attempt = 0;
  return () => {
    attempt += 1;
    return `a${attempt}-${Math.random().toString(36).slice(2, 10)}`;
  };
}

export function createScopedViewers(options: ScopedViewerOptions): ScopedViewers {
  const nonce = options.nonce ?? createAttemptNonces();
  const setTimer =
    options.setTimer ?? ((run: () => void, delayMs: number) => setTimeout(run, delayMs));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as number));
  const lease: Lease = {
    failure: undefined,
    inFlight: false,
    fresh: false,
    timer: undefined,
  };
  let stopped = false;

  function clearTick(): void {
    if (lease.timer === undefined) return;
    const handle = lease.timer;
    lease.timer = undefined;
    try {
      clearTimer(handle);
    } catch {
      // A timer the host already ran.
    }
  }

  /** Waits one renewal period before asking again. */
  function schedule(): void {
    if (stopped) return;
    clearTick();
    lease.timer = setTimer(() => {
      lease.timer = undefined;
      renew(false);
    }, RENEW_MS);
  }

  function settleFailure(error: ReadFailure): void {
    lease.failure = error;
    schedule();
  }

  /** One leased call, fresh (with a nonce) or a plain renewal. */
  function renew(fresh: boolean): void {
    if (stopped) return;
    if (lease.inFlight) {
      // The call in flight is the only one allowed: a fresh attempt takes its
      // place when it settles instead of holding a second viewer beside it.
      if (fresh) lease.fresh = true;
      return;
    }
    lease.inFlight = true;
    lease.fresh = false;
    void options.read
      .watch({
        scope: SCOPE,
        lease: true,
        ...(fresh ? { attemptNonce: nonce() } : {}),
      })
      .then(
        (outcome) => {
          if (stopped) return;
          lease.inFlight = false;
          if (lease.fresh) {
            lease.fresh = false;
            renew(true);
            return;
          }
          if (outcome.ok === false) {
            settleFailure(outcome.error);
            return;
          }
          lease.failure = undefined;
          schedule();
        },
        (error: unknown) => {
          if (stopped) return;
          lease.inFlight = false;
          settleFailure({
            kind: "unreachable",
            status: 0,
            message: errorMessage(error) ?? `${readEndpoint("watch")}: the lease failed`,
          });
        },
      );
  }

  return {
    acquire() {
      if (stopped || lease.inFlight || lease.timer !== undefined) return;
      renew(true);
    },

    reacquire() {
      if (stopped) return;
      clearTick();
      lease.failure = undefined;
      renew(true);
    },

    failed: () => lease.failure !== undefined,

    stop() {
      if (stopped) return;
      stopped = true;
      clearTick();
    },
  };
}
