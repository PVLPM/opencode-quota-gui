/**
 * The page's half of the forced analytics sync behind the embed's Retry and
 * Refresh, and behind "Updating analytics…".
 *
 * No call is held for the length of a sync: the page asks for one, then asks how
 * it stands. A sync counts only once the active route has read again and its
 * payload is no longer stale.
 */

import { createSignal } from "solid-js";
import {
  ANALYTICS_DEFAULT_REQUEST_TIMEOUT_MS,
  type AnalyticsRefreshInput,
  type AnalyticsRefreshStatus,
} from "../contracts/dashboard";
import type { RangeKey } from "../contracts/ranges";

const POLL_MS = 2_000;

/** `running` means not confirmed either way: still going, or no longer watched. */
export type AnalyticsSyncOutcome = "done" | "failed" | "running";

export interface AnalyticsSyncHost {
  ask: (input: AnalyticsRefreshInput) => Promise<AnalyticsRefreshStatus>;
  /** Makes the active analytics route read again. */
  reload: () => void;
  /** Whether that route currently reports its data as stale. */
  stale: () => boolean;
  /** Whether a stale read may start a sync without anyone asking. */
  automatic: () => boolean;
  range: () => RangeKey;
}

export interface AnalyticsSync {
  /** A sync already failed to make this route fresh; it is not tried again. */
  spent: () => boolean;
  /** Each analytics route read; the promise settles once it has been applied. */
  onRead: (read: Promise<unknown>) => void;
  /** A person asked. Answers within a bounded time. */
  run: (range: RangeKey) => Promise<AnalyticsSyncOutcome>;
  /** Another route, range or connection: stop asking and forget the episode. */
  reset: () => void;
}

/** False when `work` had not settled after `ms`. */
function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  if (ms === Number.POSITIVE_INFINITY) return work.then(() => true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void work.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export function createAnalyticsSync(host: AnalyticsSyncHost): AnalyticsSync {
  const [spent, setSpent] = createSignal(false);
  let current: AbortController | undefined;
  let latestRead: Promise<unknown> = Promise.resolve();

  function cancel(): void {
    current?.abort();
    current = undefined;
    setSpent(false);
  }

  function begin(): AbortSignal {
    cancel();
    current = new AbortController();
    return current.signal;
  }

  /** The read a reload started, and any that superseded it. */
  async function settledRead(): Promise<void> {
    let awaited: Promise<unknown>;
    do {
      awaited = latestRead;
      await awaited;
    } while (awaited !== latestRead);
  }

  async function serverState(
    first: AnalyticsRefreshInput,
    signal: AbortSignal,
    deadline: number,
  ): Promise<AnalyticsSyncOutcome> {
    let input = first;
    while (!signal.aborted) {
      // A hidden page keeps waiting without asking.
      if (input === first || globalThis.document?.visibilityState !== "hidden") {
        try {
          const { state } = await host.ask(input);
          // `idle` is a server that lost the sync, which is no success.
          if (state !== "running") return state === "done" ? "done" : "failed";
        } catch {
          return "failed";
        }
        input = {};
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return "running";
  }

  async function follow(
    first: AnalyticsRefreshInput,
    signal: AbortSignal,
    waitMs: number,
  ): Promise<AnalyticsSyncOutcome> {
    const deadline = Date.now() + waitMs;
    const state = await serverState(first, signal, deadline);
    if (signal.aborted || state === "running") return "running";
    if (state === "done") {
      host.reload();
      if (!(await settlesWithin(settledRead(), deadline - Date.now()))) return "running";
      if (signal.aborted) return "running";
    }
    const failed = state === "failed" || host.stale();
    current = undefined;
    setSpent(failed);
    return failed ? "failed" : "done";
  }

  return {
    spent,
    onRead(read) {
      latestRead = read;
      void read.then(() => {
        if (latestRead !== read) return;
        if (!host.stale()) setSpent(false);
        else if (current === undefined && !spent() && host.automatic()) {
          void follow({ range: host.range() }, begin(), Number.POSITIVE_INFINITY);
        }
      });
    },
    async run(range) {
      const signal = begin();
      const outcome = await follow(
        { range, manual: true },
        signal,
        ANALYTICS_DEFAULT_REQUEST_TIMEOUT_MS,
      );
      // Not over yet: keep watching so the label clears when it lands.
      if (outcome === "running" && !signal.aborted) {
        void follow({}, signal, Number.POSITIVE_INFINITY);
      }
      return outcome;
    },
    reset: cancel,
  };
}
