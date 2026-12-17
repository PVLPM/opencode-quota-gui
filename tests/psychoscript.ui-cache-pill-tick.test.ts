/**
 * The composer cache pill's countdown.
 *
 * v1.4.0 kept one timer for the whole pill and moved its clock to the next
 * instant the displayed whole second changed, never to "now plus a second"
 * (`74e8fcfd:src/native/cache-composer-pill.tsx:627-655`). Its own test asserted
 * the sequence, the single timer and the empty table after disposal
 * (`74e8fcfd:tests/gui.native-cache-composer-pill.test.ts:2107-2155`); this file
 * asserts the same through the window's clock seam, so no test waits on a real
 * second: `vi.useFakeTimers` drives the VM path, and an explicit clock drives
 * the boundary arithmetic.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  CachePillClock,
  CachePillHost,
  CachePillObserver,
} from "../src/psychoscript/ui/cache-pill.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/** The one bare `require` the module makes, resolved through Node's loader. */
const HOST_LIBRARY = "@opencode/ui";

function installHostLibrary(): () => void {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === HOST_LIBRARY) return hostUi;
    return load.call(this, request, parent, isMain);
  };
  return () => {
    loader._load = load;
  };
}

let restoreHostLibrary: () => void;
let createCachePill: typeof import("../src/psychoscript/ui/cache-pill.js").createCachePill;
let CACHE_PILL_ID: typeof import("../src/psychoscript/ui/cache-pill.js").CACHE_PILL_ID;
let CACHE_PILL_ORDER: typeof import("../src/psychoscript/ui/cache-pill.js").CACHE_PILL_ORDER;

beforeAll(async () => {
  restoreHostLibrary = installHostLibrary();
  ({ createCachePill, CACHE_PILL_ID, CACHE_PILL_ORDER } = await import(
    "../src/psychoscript/ui/cache-pill.js"
  ));
});

afterAll(() => {
  restoreHostLibrary();
});

import type { CacheObserverClassification } from "../src/shared/cache-observer.js";
import type {
  CacheObserverChildrenSnapshot,
  CacheObserverModelMismatch,
  CacheObserverSessionMeta,
  CacheObserverTransport,
} from "../src/shared/cache-observer-runtime.js";

/* The harness --------------------------------------------------------------- */

const NOW = Date.parse("2026-01-01T00:10:00Z");
const PROPS: ComposerPillProps = { sessionId: "ses_main", directory: "/workspace" };

/** The least an observation needs to draw a countdown. */
function withDeadline(
  deadlineAtMs: number | undefined,
  ratio = 0.987,
): CacheObserverClassification {
  return {
    color: "green",
    reason: "estimated-reuse-within-ttl",
    primaryCacheReadTelemetry: "available",
    primaryCacheReadRatio: { value: ratio, observedAtMs: NOW - 210_000 },
    ...(deadlineAtMs === undefined
      ? {}
      : {
          ttlEstimate: {
            kind: "configured" as const,
            ttlMs: 300_000 as const,
            source: "Current host settings snapshot",
            reference: "test",
            assumption: "configured window",
            dispatchAtMs: NOW - 210_000,
            deadlineAtMs,
          },
        }),
  };
}

function createObserver(state: { observed: CacheObserverClassification | undefined }) {
  const listeners = new Set<() => void>();
  const observer: CachePillObserver = {
    query: () => state.observed,
    subscribe: (_sessionId: string, listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    status: () => "idle",
    metadata: (_sessionId: string): CacheObserverSessionMeta | undefined => undefined,
    modelMismatch: (): CacheObserverModelMismatch => ({ status: "unknown" }),
    transport: (): CacheObserverTransport => ({ rpc: "live", hostEvents: "observed" }),
    // The seams the history coordinator listens to, inert here: every case in
    // this file is about the clock.
    subscribeTransport: () => () => {},
    subscribeGaps: () => () => {},
    subscribeHistoryEligibility: () => () => {},
    subscribeModelMismatchTransitions: () => () => {},
    subscribeChildren:
      (_sessionId: string, _listener: (snapshot: CacheObserverChildrenSnapshot) => void) =>
      () => {},
    // No history answer: every case here is about the clock, not the share.
    bootstrapHistory: () => new Promise<void>(() => {}),
  };
  return { observer };
}

function createHost() {
  const fires: number[] = [];
  const host: CachePillHost = {
    routed: () => "ses_main",
    zoneOffset: () => () => 0,
    reducedMotion: () => false,
    fire: () => {
      fires.push(fires.length + 1);
    },
    openSession: () => {},
  };
  return { host, fires };
}

/** The pill over one observation, drawn at `NOW` on fake timers. */
function createPill(
  observed: CacheObserverClassification | undefined = withDeadline(NOW + 270_000),
) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  const state = { observed };
  const { observer } = createObserver(state);
  const { host, fires } = createHost();
  const pill = createCachePill(host, observer);
  return { pill, state, fires };
}

/**
 * A clock whose time only moves when the test moves it, so the delay the pill
 * arms is readable and no frame fires early or late by accident.
 */
function createManualClock(start: number) {
  let at = start;
  let next = 1;
  let reads = 0;
  const timers = new Map<number, { when: number; run: () => void }>();
  const delays: number[] = [];
  const clock: CachePillClock = {
    now: () => {
      reads += 1;
      return at;
    },
    setTimer: (callback, delayMs) => {
      const handle = next;
      next += 1;
      delays.push(delayMs);
      timers.set(handle, { when: at + delayMs, run: callback });
      return handle;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    clock,
    delays,
    /** How many times the pill read the clock. */
    reads: () => reads,
    pending: () => timers.size,
    /** Moves the clock and runs every timer that is now due, in order. */
    advance(ms: number) {
      at += ms;
      for (const [handle, timer] of [...timers]) {
        if (timer.when > at) continue;
        timers.delete(handle);
        timer.run();
      }
    },
    /** Runs the earliest timer without moving the clock: a frame that came early. */
    runNext() {
      const earliest = [...timers.entries()].sort((left, right) => left[1].when - right[1].when)[0];
      if (earliest === undefined) return;
      timers.delete(earliest[0]);
      earliest[1].run();
    },
  };
}

/* The countdown ------------------------------------------------------------ */

describe("the cache pill's countdown", () => {
  it("counts the lifetime down each second and past the deadline", () => {
    const { pill, fires } = createPill(withDeadline(NOW + 270_000));

    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 98.70% · Hit");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(fires.length).toBe(1);
    expect(pill.show(PROPS).label).toBe("TTL ~4:29 · Cache 98.70% · Hit");

    vi.advanceTimersByTime(209_000);
    expect(pill.show(PROPS).label).toBe("TTL ~1:00 · Cache 98.70% · Hit");
    vi.advanceTimersByTime(59_999);
    expect(pill.show(PROPS).label).toBe("TTL ~0:01 · Cache 98.70% · Hit");

    // The estimate is still green in the observer; the deadline is what the pill
    // draws, and the elapsed clock keeps moving (`…:2107-2155`).
    vi.advanceTimersByTime(1);
    expect(pill.show(PROPS)).toMatchObject({
      label: "Expired ~0:00 ago · Cache 98.70% · Hit",
      tone: "danger",
    });
    vi.advanceTimersByTime(72_000);
    expect(pill.show(PROPS).label).toBe("Expired ~1:12 ago · Cache 98.70% · Hit");

    // One timer for the whole pill.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("draws every tick through one timer, however many frames arrive", () => {
    const { pill } = createPill(withDeadline(NOW + 270_000));

    pill.show(PROPS);
    pill.show(PROPS);
    pill.show(PROPS);
    expect(vi.getTimerCount()).toBe(1);
    // The boundary is unchanged, so no frame re-arms it.
    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 98.70% · Hit");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("arms nothing while the observation carries no deadline", () => {
    const { pill } = createPill(withDeadline(undefined));

    expect(pill.show(PROPS).label).toBe("TTL — · Cache 98.70% · Hit");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer when the deadline disappears", () => {
    const { pill, state } = createPill(withDeadline(NOW + 270_000));

    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 98.70% · Hit");
    expect(vi.getTimerCount()).toBe(1);

    // A later classification with no estimate and no share: the observer's own
    // shape for a route it could not verify. The fenced share is back in demand,
    // so the coordinator re-reads it and the pill says so until it answers
    // (`74e8fcfd:src/native/cache-composer-pill.tsx:562-600`).
    state.observed = { color: "gray", reason: "route-unverified" };
    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the countdown when the pill is disposed", () => {
    const { pill } = createPill(withDeadline(NOW + 270_000));

    pill.show(PROPS);
    expect(vi.getTimerCount()).toBe(1);
    pill.dispose();
    expect(vi.getTimerCount()).toBe(0);

    // A frame after disposal draws, and arms nothing: the countdown is over.
    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 98.70% · Hit");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for the instant the label changes, not for a whole second from now", () => {
    // 4.5 s left at 00:10:00.500: the label says 0:05 until 00:10:01, so the
    // frame is owed in 500 ms, not in 1000.
    const start = NOW + 500;
    const manual = createManualClock(start);
    const state = { observed: withDeadline(start + 4_500) };
    const { observer } = createObserver(state);
    const { host, fires } = createHost();
    const pill = createCachePill(host, observer, manual.clock);

    expect(pill.show(PROPS).label).toBe("TTL ~0:05 · Cache 98.70% · Hit");
    expect(manual.delays).toEqual([500]);
    manual.advance(499);
    expect(fires.length).toBe(0);
    manual.advance(1);
    expect(fires.length).toBe(1);
    expect(pill.show(PROPS).label).toBe("TTL ~0:04 · Cache 98.70% · Hit");
    expect(manual.delays).toEqual([500, 1_000]);
  });

  it("never re-arms a second it has already drawn, even when the frame comes early", () => {
    // Half a second into the wall clock: the label says 0:05 today and 0:04 in
    // 500 ms, so that is when the frame is owed.
    const start = NOW + 500;
    const manual = createManualClock(start);
    const state = { observed: withDeadline(start + 4_500) };
    const { observer } = createObserver(state);
    const { host } = createHost();
    const pill = createCachePill(host, observer, manual.clock);

    expect(pill.show(PROPS).label).toBe("TTL ~0:05 · Cache 98.70% · Hit");
    expect(manual.delays).toEqual([500]);

    // The frame arrives while the clock still reads `start`. The boundary the
    // tick drew is the clock's floor, so the pill moves on to the next second
    // instead of arming the same one again for another 500 ms.
    manual.runNext();
    expect(pill.show(PROPS).label).toBe("TTL ~0:04 · Cache 98.70% · Hit");
    expect(manual.delays).toEqual([500, 1_000]);
    expect(manual.pending()).toBe(1);
  });

  it("reads the clock once per frame, whatever it draws from it", () => {
    const start = NOW + 500;
    const manual = createManualClock(start);
    const state = { observed: withDeadline(start + 4_500) };
    const { observer } = createObserver(state);
    const { host } = createHost();
    const pill = createCachePill(host, observer, manual.clock);

    // The label, the countdown and the reading are one frame drawn at one
    // instant (`74e8fcfd:src/native/cache-composer-pill.tsx:609,:612`).
    pill.show(PROPS);
    expect(manual.reads()).toBe(1);
    pill.show(PROPS);
    expect(manual.reads()).toBe(2);
  });

  it("carries the pill's id and its order, which the contribution registers", () => {
    expect(CACHE_PILL_ID).toBe("cache");
    expect(CACHE_PILL_ORDER).toBe(10);
  });
});
