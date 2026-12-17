/**
 * The composer cache pill's label, against v1.4.0's own strings.
 *
 * The pill replaced one that read the session's cumulative totals
 * (`cacheRead / (cacheRead + input)`); v1.4.0 read the observer's
 * `primaryCacheReadRatio` — the newest completed primary call's
 * `read / (fresh + read + write)`. So every case here is stated as the pair
 * "what the observer reports" → "what v1.4.0 printed", taken from
 * `74e8fcfd:tests/gui.native-cache-composer-pill.test.ts:1937-2075` and the
 * warming, mismatch and unknown cases beside it.
 *
 * The observer and the host are plain functions: the reading is a value the
 * test sets, and nothing here mounts, measures or waits on a clock.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CachePillHost, CachePillObserver } from "../src/psychoscript/ui/cache-pill.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/**
 * The pill takes `@opencode/ui` through one bare `require`, which Node cannot
 * resolve: the host's VM injects the library into the entry it runs. So the
 * fixture stands in for it through Node's own loader, as the render tests do,
 * and the module is imported after that seam is in place.
 */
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

beforeAll(async () => {
  restoreHostLibrary = installHostLibrary();
  ({ createCachePill } = await import("../src/psychoscript/ui/cache-pill.js"));
});

afterAll(() => {
  restoreHostLibrary();
});

import {
  classifyCacheReuse,
  countdownDeadline,
  detailFor,
  formatCachePercent,
  formatWallTime,
  nextCountdownBoundary,
  presentation,
  ttlMetric,
} from "../src/psychoscript/ui/cache-pill-model.js";
import type { CacheObserverClassification } from "../src/shared/cache-observer.js";
import type {
  CacheObserverChildrenSnapshot,
  CacheObserverModelMismatch,
  CacheObserverModelMismatchTransition,
  CacheObserverSessionMeta,
  CacheObserverTransport,
} from "../src/shared/cache-observer-runtime.js";

/* The harness --------------------------------------------------------------- */

/** One instant every case in a test is drawn at. */
const NOW = Date.parse("2026-01-01T00:10:00Z");

interface ObserverFixture {
  observed: CacheObserverClassification | undefined;
  status: "busy" | "idle" | "unknown";
  mismatch: CacheObserverModelMismatch;
  /** Per-session comparisons, for a transition that belongs to another pill. */
  mismatches: Record<string, CacheObserverModelMismatch>;
  transport: CacheObserverTransport;
  metadata: Record<string, CacheObserverSessionMeta>;
  children: CacheObserverChildrenSnapshot | undefined;
}

/** An observer whose every reading is a value the test can move. */
function createObserver(fixture: ObserverFixture) {
  const listeners = new Set<() => void>();
  const transportListeners = new Set<(transport: CacheObserverTransport) => void>();
  const gapListeners = new Set<(sessionId: string) => void>();
  const eligibilityListeners = new Set<(sessionId: string) => void>();
  const mismatchListeners = new Set<(transition: CacheObserverModelMismatchTransition) => void>();
  let settleHistory: (() => void) | undefined;
  let failHistory: (() => void) | undefined;
  const observer: CachePillObserver = {
    query: vi.fn(() => fixture.observed),
    subscribe: vi.fn((_sessionId: string, listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    status: vi.fn(() => fixture.status),
    metadata: vi.fn((sessionId: string) => fixture.metadata[sessionId]),
    modelMismatch: vi.fn((sessionId: string) => fixture.mismatches[sessionId] ?? fixture.mismatch),
    transport: vi.fn(() => fixture.transport),
    subscribeTransport: vi.fn((listener: (transport: CacheObserverTransport) => void) => {
      transportListeners.add(listener);
      return () => {
        transportListeners.delete(listener);
      };
    }),
    subscribeGaps: vi.fn((listener: (sessionId: string) => void) => {
      gapListeners.add(listener);
      return () => {
        gapListeners.delete(listener);
      };
    }),
    subscribeHistoryEligibility: vi.fn((listener: (sessionId: string) => void) => {
      eligibilityListeners.add(listener);
      return () => {
        eligibilityListeners.delete(listener);
      };
    }),
    subscribeModelMismatchTransitions: vi.fn(
      (listener: (transition: CacheObserverModelMismatchTransition) => void) => {
        mismatchListeners.add(listener);
        return () => {
          mismatchListeners.delete(listener);
        };
      },
    ),
    subscribeChildren: vi.fn(() => () => {}),
    bootstrapHistory: vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          settleHistory = resolve;
          failHistory = reject;
        }),
    ),
  };
  return {
    observer,
    /** Reports a fresh observation, the way the runtime notifies its listeners. */
    notify() {
      for (const listener of [...listeners]) listener();
    },
    interests: () => listeners.size,
    /** Reports a transport edge, the way the runtime notifies its listeners. */
    transportChanged(next: CacheObserverTransport) {
      fixture.transport = next;
      for (const listener of [...transportListeners]) listener(next);
    },
    /** Reports a stream gap for one session. */
    gapped(sessionId: string) {
      for (const listener of [...gapListeners]) listener(sessionId);
    },
    /** Reports a completion that can newly justify a read. */
    eligible(sessionId: string) {
      for (const listener of [...eligibilityListeners]) listener(sessionId);
    },
    /**
     * Reports a live model-selection transition, the way the runtime does after
     * a `session.updated` event moved the comparison.
     */
    selectionChanged(sessionId: string, current: CacheObserverModelMismatch) {
      const previous = fixture.mismatches[sessionId] ?? fixture.mismatch;
      fixture.mismatches[sessionId] = current;
      const transition: CacheObserverModelMismatchTransition = {
        id: "evt_1",
        sessionId,
        atMs: NOW,
        previous,
        current,
      };
      for (const listener of [...mismatchListeners]) listener(transition);
    },
    async completeHistory() {
      settleHistory?.();
      await flush();
    },
    async failHistory() {
      failHistory?.();
      await flush();
    },
  };
}

/** Lets a settled promise's continuation and the frame it asks for run. */
async function flush(turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

interface HostFixture {
  routed?: string;
  offsetSeconds?: number;
  reducedMotion?: boolean;
}

function createHost(fixture: HostFixture = {}) {
  const fires: number[] = [];
  const opened: string[] = [];
  const host: CachePillHost = {
    routed: () => fixture.routed,
    zoneOffset: () => () => fixture.offsetSeconds ?? 0,
    reducedMotion: () => fixture.reducedMotion === true,
    fire: () => {
      fires.push(fires.length + 1);
    },
    openSession: (sessionId) => {
      opened.push(sessionId);
    },
  };
  return { host, fires, opened };
}

function baseFixture(overrides: Partial<ObserverFixture> = {}): ObserverFixture {
  return {
    observed: undefined,
    status: "idle",
    mismatch: { status: "unknown" },
    mismatches: {},
    transport: { rpc: "live", hostEvents: "observed" },
    metadata: {},
    children: undefined,
    ...overrides,
  };
}

/** One observation, as the observer classifies a completed call. */
function observation(
  fields: Partial<CacheObserverClassification> & { ratio?: number } = {},
): CacheObserverClassification {
  const { ratio, ...rest } = fields;
  return {
    color: "green",
    reason: "estimated-reuse-within-ttl",
    primaryCacheReadTelemetry: ratio === undefined ? "unavailable" : "available",
    ...(ratio === undefined
      ? {}
      : { primaryCacheReadRatio: { value: ratio, observedAtMs: NOW - 30_000 } }),
    ttlEstimate: {
      kind: "configured",
      ttlMs: 300_000,
      source: "Current host settings snapshot",
      reference: "test",
      assumption: "configured window",
      dispatchAtMs: NOW - 30_000,
      deadlineAtMs: NOW + 270_000,
    },
    ...rest,
  };
}

/** One pill over a fixture, drawn at `NOW`. */
function createPill(fixture: ObserverFixture = baseFixture(), hostFixture: HostFixture = {}) {
  const observerFixture = createObserver(fixture);
  const hostFixtureState = createHost(hostFixture);
  const pill = createCachePill(hostFixtureState.host, observerFixture.observer);
  return { pill, observer: observerFixture.observer, ...observerFixture, ...hostFixtureState };
}

const PROPS: ComposerPillProps = { sessionId: "ses_main", directory: "/workspace" };

/* The label ---------------------------------------------------------------- */

describe("the cache pill's label", () => {
  it("draws v1.4.0's collapsed state, its tone and its title", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill } = createPill(baseFixture({ observed: observation({ ratio: 0.987 }) }));

    expect(pill.show(PROPS)).toEqual({
      label: "TTL ~4:30 · Cache 98.70% · Hit",
      icon: "archive",
      tone: "success",
      title: "TTL ~4:30 · Cache 98.70% · Hit",
    });
  });

  it.each([
    { name: "a large hit", ratio: 0.997, label: "Cache 99.70% · Hit" },
    { name: "a small positive read", ratio: 0.07, label: "Cache 7.00% · Low reuse" },
    { name: "a tiny positive read", ratio: 0.00001, label: "Cache <0.01% · Low reuse" },
    { name: "just under 50%", ratio: 0.4999, label: "Cache 49.99% · Low reuse" },
    { name: "exactly 50%", ratio: 0.5, label: "Cache 50.00% · Low reuse" },
    { name: "just over 50%", ratio: 0.5001, label: "Cache 50.01% · Partial reuse" },
    { name: "just under 90%", ratio: 0.8999, label: "Cache 89.99% · Partial reuse" },
    { name: "exactly 90%", ratio: 0.9, label: "Cache 90.00% · Hit" },
    { name: "exactly 100%", ratio: 1, label: "Cache 100.00% · Hit" },
    {
      name: "a reported zero, which the host cannot tell from missing usage",
      ratio: 0,
      label: "Cache 0.00% · Unknown",
    },
  ])("labels $name with two decimals and its reuse word", ({ ratio, label }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill } = createPill(baseFixture({ observed: observation({ ratio }) }));

    expect(pill.show(PROPS).label).toBe(`TTL ~4:30 · ${label}`);
  });

  it("says unknown, never 0%, when the observer has no usable share", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    // `primaryRatioOf` reports no ratio at all when a counter is missing or the
    // denominator is zero (`src/shared/cache-observer.ts:369-391`). The one
    // history read runs first, as it does in the window.
    const missing = createPill(
      baseFixture({ observed: observation({ primaryCacheReadTelemetry: "unavailable" }) }),
    );
    expect(missing.pill.show(PROPS).label).toBe("TTL ~4:30 · Cache · Loading…");
    await missing.completeHistory();
    expect(missing.pill.show(PROPS).label).toBe("TTL ~4:30 · Cache unknown");

    // A ratio without the completion time it belongs to is not drawable either.
    const undated = createPill(
      baseFixture({
        observed: observation({
          ratio: 0.8,
          primaryCacheReadRatio: { value: 0.8 } as never,
        }),
      }),
    );
    expect(undated.pill.show(PROPS).label).toBe("TTL ~4:30 · Cache unknown");

    // v1.4.0's invalid-ratio cases: above 1 and below 0 stay unknown.
    for (const ratio of [1.5, -0.1]) {
      const invalid = createPill(baseFixture({ observed: observation({ ratio }) }));
      expect(invalid.pill.show(PROPS).label).toBe("TTL ~4:30 · Cache unknown");
      expect(invalid.pill.show(PROPS).label).not.toContain("Miss");
    }
  });

  it("dashes the lifetime when the observation carries no deadline", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill } = createPill(
      baseFixture({
        observed: {
          color: "yellow",
          reason: "ttl-unverified",
          primaryCacheReadTelemetry: "available",
          primaryCacheReadRatio: { value: 0.82, observedAtMs: NOW - 30_000 },
        },
      }),
    );

    expect(pill.show(PROPS)).toMatchObject({
      label: "TTL — · Cache 82.00% · Partial reuse",
      tone: "warning",
    });
  });

  it("never hides: an unobserved session draws the unknown state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, completeHistory } = createPill();

    // The one history read starts on the first frame, and 1.4.0 showed the
    // read in flight before it answered (`…:728-737`).
    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    await completeHistory();
    expect(pill.show(PROPS)).toEqual({
      label: "TTL — · Cache unknown",
      icon: "archive",
      title: "TTL — · Cache unknown",
    });
  });

  it("draws the unknown state for a session the window does not route", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill } = createPill(baseFixture({ observed: observation({ ratio: 0.9 }) }), {
      routed: "ses_other",
    });

    expect(pill.show(PROPS).label).toBe("TTL — · Cache unknown");
  });

  it("appends Warming only while idle and anchored", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const anchored = (): CacheObserverClassification => {
      const base = observation({ ratio: 0.8 });
      return {
        ...base,
        ttlEstimate: {
          ...(base.ttlEstimate ?? {}),
          deadlineAtMs: NOW + 240_000,
          anchor: "warming-inferred",
          anchorAtMs: NOW - 60_000,
        },
      };
    };
    const fixture = baseFixture({ observed: anchored() });
    const { pill } = createPill(fixture);

    expect(pill.show(PROPS).label).toBe("TTL ~4:00 · Cache 80.00% · Partial reuse · Warming");
    expect(pill.show(PROPS).tone).toBe("success");

    // A step in flight hides it: 1.4.0's `busy` gate.
    fixture.status = "busy";
    expect(pill.show(PROPS).label).toBe("TTL ~4:00 · Cache 80.00% · Partial reuse");

    // An unanchored estimate never claims warming, and keeps its own deadline.
    fixture.status = "idle";
    fixture.observed = observation({ ratio: 0.8 });
    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 80.00% · Partial reuse");
  });

  it("takes the mismatched model's danger tone and its title from the runtime", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill } = createPill(
      baseFixture({
        observed: observation({ ratio: 0.8 }),
        mismatch: {
          status: "mismatched",
          selectedModel: { providerID: "openai", id: "gpt-5" },
          cacheRoute: { providerID: "anthropic", id: "claude-sonnet" },
        },
      }),
    );

    expect(pill.show(PROPS)).toEqual({
      label: "TTL ~4:30 · Cache 80.00% · Partial reuse",
      icon: "archive",
      tone: "danger",
      title: "Selected model differs from the last observed route.",
    });
  });

  it("tones an expired estimate red even while the runtime still reports green", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const base = observation({ ratio: 0.8 });
    const { pill } = createPill(
      baseFixture({
        observed: {
          ...base,
          ttlEstimate: { ...(base.ttlEstimate ?? {}), deadlineAtMs: NOW - 72_000 },
        },
      }),
    );

    expect(pill.show(PROPS)).toMatchObject({
      label: "Expired ~1:12 ago · Cache 80.00% · Partial reuse",
      tone: "danger",
    });
  });

  it("draws prior cache reads as uncertain when the route is unverified mid-step", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill } = createPill(
      baseFixture({
        observed: {
          color: "gray",
          reason: "route-unverified",
          primaryCacheReadTelemetry: "available",
          primaryCacheReadRatio: { value: 0.8, observedAtMs: NOW - 30_000 },
          ttlEstimate: {
            kind: "fallback",
            ttlMs: 300_000,
            source: "generic",
            reference: "r",
            assumption: "a",
            deadlineAtMs: NOW + 10_000,
          },
        },
        status: "busy",
      }),
    );

    // The uncertain state carries no countdown: v1.4.0 dropped the estimate.
    expect(pill.show(PROPS)).toMatchObject({
      label: "TTL ~0:10 · Cache 80.00% · Partial reuse",
      tone: "warning",
    });
  });

  it("keeps the share across ticks and reports every change to the window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const fixture = baseFixture({ observed: observation({ ratio: 0.5 }) });
    const { pill, notify, fires } = createPill(fixture);

    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 50.00% · Low reuse");
    fixture.observed = observation({ ratio: 0.95 });
    notify();
    expect(fires.length).toBe(1);
    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 95.00% · Hit");
  });

  it("loads the share once for a session the observer has not seen, and stops asking", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const fixture = baseFixture();
    const { pill, observer, completeHistory, fires } = createPill(fixture);

    // No share yet: the history read 1.4.0 started is in flight.
    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(1);
    pill.show(PROPS);
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(1);

    fixture.observed = observation({ ratio: 0.25 });
    await completeHistory();
    expect(fires.length).toBe(1);
    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 25.00% · Low reuse");
    // One request per session, ever.
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(1);
  });

  it("does not read history for a session that already holds a share", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, observer } = createPill(baseFixture({ observed: observation({ ratio: 0.8 }) }));

    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 80.00% · Partial reuse");
    expect(observer.bootstrapHistory).not.toHaveBeenCalled();
  });

  it("marks a failed history read on the capsule without inventing a number", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, failHistory } = createPill();

    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    await failHistory();
    expect(pill.show(PROPS)).toEqual({
      label: "TTL — · Cache unknown",
      icon: "circle-exclamation",
      tone: "warning",
      title: "TTL — · Cache unknown",
    });
  });

  it("forgets a failed history read once a live share arrives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const fixture = baseFixture();
    const { pill, failHistory } = createPill(fixture);

    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    await failHistory();
    expect(pill.show(PROPS)).toMatchObject({
      icon: "circle-exclamation",
      tone: "warning",
    });

    // The share the observer reports is the answer the failed read was for, so
    // the read is over: v1.4.0's demand list is empty and its coordinator wrote
    // `ready` (`74e8fcfd:src/native/cache-composer-pill.tsx:600-605`), which is
    // what `hasError` reads (`…:705,:717-719`).
    fixture.observed = observation({ ratio: 0.9 });
    expect(pill.show(PROPS)).toEqual({
      label: "TTL ~4:30 · Cache 90.00% · Hit",
      icon: "archive",
      tone: "success",
      title: "TTL ~4:30 · Cache 90.00% · Hit",
    });
  });

  it("reads no history until the live connection arrives", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    // A window still connecting: v1.4.0's coordinator read only through a live
    // transport and started nothing while there was none
    // (`74e8fcfd:src/native/cache-composer-pill.tsx:562-570`).
    const fixture = baseFixture({ transport: { rpc: "connecting", hostEvents: "unverified" } });
    const { pill, observer, transportChanged } = createPill(fixture);

    expect(pill.show(PROPS).label).toBe("TTL — · Cache unknown");
    expect(observer.bootstrapHistory).not.toHaveBeenCalled();
    // A frame is not an event: nothing about the demand changed.
    expect(pill.show(PROPS).label).toBe("TTL — · Cache unknown");
    expect(observer.bootstrapHistory).not.toHaveBeenCalled();

    transportChanged({ rpc: "live", hostEvents: "observed" });
    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(1);
    expect(observer.bootstrapHistory).toHaveBeenLastCalledWith(["ses_main"], expect.anything());
  });

  it("re-asks the history after a stream gap fences the share it drew", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const fixture = baseFixture({ observed: observation({ ratio: 0.8 }) });
    const { pill, observer, gapped, completeHistory } = createPill(fixture);

    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 80.00% · Partial reuse");
    expect(observer.bootstrapHistory).not.toHaveBeenCalled();

    // A gap fences the share the runtime had drawn — its own classification for
    // one is `observation-gap` with no ratio — so 1.4.0 put the session back in
    // demand and keyed the batch on the gap (`…:390-405,:570-580`).
    fixture.observed = { color: "gray", reason: "observation-gap" };
    gapped("ses_main");
    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(1);
    expect(observer.bootstrapHistory).toHaveBeenLastCalledWith(["ses_main"], expect.anything());

    // The re-read answers: the gap is over and the fresh share is drawn.
    fixture.observed = observation({ ratio: 0.8 });
    await completeHistory();
    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 80.00% · Partial reuse");
    // One batch per demand identity: the settled read is never re-asked.
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(1);
  });

  it("queues a demanded completion behind the read that is already running", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, observer, eligible } = createPill();

    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(1);

    // The read started before the completion was persisted, so the completion
    // queues a retry rather than aborting it (`…:406-420`).
    eligible("ses_main");
    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(2);
    // The queue is drained: a second frame re-asks nothing.
    expect(pill.show(PROPS).label).toBe("TTL — · Cache · Loading…");
    expect(observer.bootstrapHistory).toHaveBeenCalledTimes(2);
  });

  it("ignores a completion for a session that already holds its share", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, observer, eligible } = createPill(
      baseFixture({ observed: observation({ ratio: 0.8 }) }),
    );

    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 80.00% · Partial reuse");
    eligible("ses_main");
    expect(pill.show(PROPS).label).toBe("TTL ~4:30 · Cache 80.00% · Partial reuse");
    expect(observer.bootstrapHistory).not.toHaveBeenCalled();
  });

  it("flashes the capsule for 180 ms when the selected model leaves the route", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const fixture = baseFixture({ observed: observation({ ratio: 0.9 }) });
    const { pill, selectionChanged } = createPill(fixture);

    expect(pill.show(PROPS).tone).toBe("success");
    // The route the cache was filled for and the model now selected differ.
    selectionChanged("ses_main", {
      status: "mismatched",
      selectedModel: { providerID: "openai", id: "gpt-5" },
      cacheRoute: { providerID: "anthropic", id: "sonnet" },
    });
    expect(pill.show(PROPS).tone).toBe("danger");

    // 1.4.0 turned the tone `warning` after 100 ms and back after 180 ms
    // (`74e8fcfd:src/native/cache-composer-pill.tsx:355-378,712-719`).
    vi.advanceTimersByTime(99);
    expect(pill.show(PROPS).tone).toBe("danger");
    vi.advanceTimersByTime(1);
    expect(pill.show(PROPS).tone).toBe("warning");
    vi.advanceTimersByTime(179);
    expect(pill.show(PROPS).tone).toBe("warning");
    vi.advanceTimersByTime(1);
    expect(pill.show(PROPS).tone).toBe("danger");
  });

  it("flashes nothing for a session the pill is not drawing, or a match", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, selectionChanged } = createPill(baseFixture({ observed: observation() }));

    // A transition for another session's route belongs to another pill.
    selectionChanged("ses_other", {
      status: "mismatched",
      selectedModel: { providerID: "openai", id: "gpt-5" },
      cacheRoute: { providerID: "anthropic", id: "sonnet" },
    });
    expect(pill.show(PROPS).tone).toBe("success");
    vi.advanceTimersByTime(2_000);
    expect(pill.show(PROPS).tone).toBe("success");

    // A selection that returns to the observed route clears any flash in flight
    // and draws no new one (`…:365-371`).
    selectionChanged("ses_main", {
      status: "matched",
      selectedModel: { providerID: "openai", id: "gpt-5" },
      cacheRoute: { providerID: "openai", id: "gpt-5" },
    });
    expect(pill.show(PROPS).tone).toBe("success");
    vi.advanceTimersByTime(2_000);
    expect(pill.show(PROPS).tone).toBe("success");
  });

  it("restarts the beat when a second mismatch lands mid-flash", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, selectionChanged } = createPill(baseFixture({ observed: observation() }));
    const mismatch: CacheObserverModelMismatch = {
      status: "mismatched",
      selectedModel: { providerID: "openai", id: "gpt-5" },
      cacheRoute: { providerID: "anthropic", id: "sonnet" },
    };

    // The pill subscribes on its first frame, so it has to have drawn once.
    expect(pill.show(PROPS).tone).toBe("success");
    // The first beat: `warning` from 100 ms to 280 ms.
    selectionChanged("ses_main", mismatch);
    vi.advanceTimersByTime(150);
    expect(pill.show(PROPS).tone).toBe("warning");

    // A second transition clears the flash in flight before it arms its own, so
    // the tone drops back to `danger` and the 100 ms waits again
    // (`74e8fcfd:src/native/cache-composer-pill.tsx:365-378`).
    selectionChanged("ses_main", mismatch);
    expect(pill.show(PROPS).tone).toBe("danger");
    vi.advanceTimersByTime(99);
    expect(pill.show(PROPS).tone).toBe("danger");
    vi.advanceTimersByTime(1);
    expect(pill.show(PROPS).tone).toBe("warning");

    // The first flash would have ended here, at 280 ms. Its timer went with it,
    // so the second beat is still lit.
    vi.advanceTimersByTime(30);
    expect(pill.show(PROPS).tone).toBe("warning");
    // And the second flash ends 180 ms after its own start, at 430 ms.
    vi.advanceTimersByTime(149);
    expect(pill.show(PROPS).tone).toBe("warning");
    vi.advanceTimersByTime(1);
    expect(pill.show(PROPS).tone).toBe("danger");
  });

  it("keeps the steady mismatch tone when the window asks for reduced motion", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const fixture = baseFixture({ observed: observation({ ratio: 0.9 }) });
    const { pill, selectionChanged } = createPill(fixture, { reducedMotion: true });

    selectionChanged("ses_main", {
      status: "mismatched",
      selectedModel: { providerID: "openai", id: "gpt-5" },
      cacheRoute: { providerID: "anthropic", id: "sonnet" },
    });
    // The tone never moves: an attention beat is motion, and the window said no
    // (`74e8fcfd:src/native/cache-composer-pill.tsx:363-371`).
    for (const elapsed of [0, 99, 1, 180, 1_000]) {
      vi.advanceTimersByTime(elapsed);
      expect(pill.show(PROPS).tone).toBe("danger");
    }
  });

  it("releases its interest on disposal", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { pill, interests } = createPill(baseFixture({ observed: observation({ ratio: 0.8 }) }));

    pill.show(PROPS);
    expect(interests()).toBe(1);
    pill.dispose();
    expect(interests()).toBe(0);
  });
});

/* The model ---------------------------------------------------------------- */

describe("the cache pill's model", () => {
  it("classifies the same reuse bands, and only a confirmed zero is a Miss", () => {
    expect(classifyCacheReuse(0)).toBe("Unknown");
    expect(classifyCacheReuse(0, true)).toBe("Miss");
    expect(classifyCacheReuse(Number.MIN_VALUE)).toBe("Low reuse");
    expect(classifyCacheReuse(0.5)).toBe("Low reuse");
    expect(classifyCacheReuse(0.5000001)).toBe("Partial reuse");
    expect(classifyCacheReuse(0.8999999)).toBe("Partial reuse");
    expect(classifyCacheReuse(0.9)).toBe("Hit");
    expect(classifyCacheReuse(1)).toBe("Hit");
    for (const bad of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, undefined, "0.5"]) {
      expect(classifyCacheReuse(bad)).toBe("Unknown");
    }
  });

  it("writes the share with two decimals and floors a positive rounding at <0.01%", () => {
    expect(formatCachePercent(0.987)).toBe("98.70%");
    expect(formatCachePercent(0)).toBe("0.00%");
    expect(formatCachePercent(0.00001)).toBe("<0.01%");
  });

  it("writes the compact clock 1.4.0 wrote, below and past an hour", () => {
    expect(ttlMetric(270_000, 0).label).toBe("TTL ~4:30");
    expect(ttlMetric(3_600_000, 0).label).toBe("TTL ~1:00:00");
    expect(ttlMetric(86_400_000, 0).label).toBe("TTL ~24:00:00");
    expect(ttlMetric(9_000, 0).spoken).toBe("TTL about 9s, estimated");
    expect(ttlMetric(270_000, 0).spoken).toBe("TTL about 4m 30s, estimated");
    expect(ttlMetric(undefined, 0)).toEqual({
      label: "TTL —",
      short: "unknown",
      spoken: "TTL unavailable",
      expired: false,
    });
    // A partial second rounds up, so the last second still reads 0:01.
    expect(ttlMetric(1, 0).label).toBe("TTL ~0:01");
    expect(ttlMetric(-1_000, 0).label).toBe("Expired ~0:01 ago");
  });

  it("moves the countdown to the next whole second, before and after the deadline", () => {
    expect(nextCountdownBoundary(270_000, 0)).toBe(1_000);
    expect(nextCountdownBoundary(270_000, 1_000)).toBe(2_000);
    // Expired: the elapsed clock keeps its own whole seconds.
    expect(nextCountdownBoundary(-1_500, 0)).toBe(500);
    expect(nextCountdownBoundary(-1_500, 500)).toBe(1_500);
  });

  it("writes wall-clock times in the caller's window zone", () => {
    // One instant in UTC+1: the same wall clock as an hour later in UTC.
    const plusOne = () => 3_600;
    const at = Date.parse("2026-01-01T13:00:00Z");
    expect(formatWallTime(at, at + 60_000, plusOne)).toBe("14:00");
    // Another day keeps its date, so a stale expiry is never read as today's.
    expect(formatWallTime(at + 24 * 3_600_000, at, plusOne)).toBe("02/01/2026, 14:00");
    expect(formatWallTime(undefined, at, plusOne)).toBeUndefined();
    expect(formatWallTime(-1, at, plusOne)).toBeUndefined();
  });

  it("names each reason the way v1.4.0 named it, and says nothing for no evidence", () => {
    expect(detailFor({ color: "red", reason: "known-invalidation" })).toBe("Invalidation observed");
    expect(detailFor({ color: "yellow", reason: "estimated-ttl-near-expiry" })).toBe(
      "Estimated near expiry",
    );
    expect(detailFor({ color: "green", reason: "estimated-within-ttl" })).toBe(
      "Estimated within retention",
    );
    expect(detailFor({ color: "gray", reason: "insufficient-evidence" })).toBeUndefined();
    expect(detailFor(undefined)).toBeUndefined();
  });

  it("keeps the popover's sentences: the source line, expiry, basis and spoken share", () => {
    // 13:00 in UTC+1 is 14:00 on the wall clock; the call completed a minute ago.
    const at = Date.parse("2026-01-01T13:00:00Z");
    const observed: CacheObserverClassification = {
      color: "green",
      reason: "estimated-reuse-within-ttl",
      primaryCacheReadTelemetry: "available",
      primaryCacheReadRatio: { value: 0.8, observedAtMs: at - 60_000 },
      ttlEstimate: {
        kind: "configured",
        ttlMs: 300_000,
        source: "Current host settings snapshot",
        reference: "test",
        assumption: "configured window",
        dispatchAtMs: at - 60_000,
        deadlineAtMs: at + 240_000,
      },
    };
    const result = presentation(observed, {
      nowMs: at,
      offsetAt: () => 3_600,
      countdownAtMs: countdownDeadline(observed),
    });

    expect(result.detail).toBe("Estimated within retention");
    expect(result.expiry).toBe("Estimated expiry 14:04");
    expect(result.basis).toBe("Basis · Current host settings snapshot (configured)");
    expect(result.source).toBe("Cache 80.00% · Partial reuse · last completed call 13:59");
    expect(result.cache.spoken).toBe("Cache 80.00%, partial reuse");
    expect(result.ttl.short).toBe("~4:00");
    expect(result.percent).toBe("80.00%");
  });

  it("reads the deadline the observer derived, and nothing else", () => {
    const base = observation({ ratio: 0.8 });
    expect(countdownDeadline(base)).toBe(base.ttlEstimate?.deadlineAtMs);
    expect(countdownDeadline({ color: "gray", reason: "route-unverified" })).toBeUndefined();
    // A non-finite deadline is no deadline: it would draw `TTL ~NaN`.
    expect(
      countdownDeadline({
        color: "green",
        reason: "estimated-within-ttl",
        ttlEstimate: {
          kind: "fallback",
          ttlMs: 300_000,
          source: "s",
          reference: "r",
          assumption: "a",
          deadlineAtMs: Number.NaN,
        },
      }),
    ).toBeUndefined();
  });
});
