import { describe, expect, it, vi } from "vitest";
import type {
  AnalyticsGroupQuery,
  AnalyticsGroupSnapshot,
  CostedTokens,
  DashboardEvent,
  HomeSnapshot,
  ProjectSnapshot,
  ProviderCard,
  QuotaSnapshot,
  SessionSnapshot,
} from "../src/contracts/dashboard.js";
import type { CardId, RowId } from "../src/contracts/identity.js";
import type { RangeKey } from "../src/contracts/ranges.js";
import { planRangeBuckets, rangeBucketUnit, rangeWindow } from "../src/contracts/ranges.js";
import type {
  UsageActivitySnapshot,
  UsageRangeKey,
  UsageSnapshot,
} from "../src/contracts/usage.js";
import { createGuiLogger } from "../src/gui/log.js";
import {
  createSnapshotService,
  DEFAULT_ANALYTICS_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_QUOTA_INTERVAL_MS,
  MAX_TRACKED_PAGES,
  type SnapshotService,
  type SnapshotSource,
} from "../src/gui/snapshot-service.js";

const NOW = Date.parse("2026-10-18T10:30:00.000Z");

function quiet() {
  return createGuiLogger({ sink: () => {} });
}

function costed(total: number): CostedTokens {
  return {
    input: total,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    total,
    apiEquivalentCostUsd: null,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

function countdownCard(countdown: string, percentRemaining = 50): ProviderCard {
  // SAFETY: CardId/RowId are compile-time-only string brands; the literals below
  // are the exact id texts asserted by the snapshot tests.
  return {
    cardId: "alpha#card-1" as CardId,
    providerId: "alpha",
    providerLabel: "Alpha",
    labelSource: "provider",
    rows: [
      {
        rowId: "alpha#card-1#aggregate" as RowId,
        label: "Quota",
        kind: "percent",
        resultType: "quota",
        percentRemaining,
        countdown,
      },
    ],
    errors: [],
  };
}

function usageFor(range: RangeKey, total: number): HomeSnapshot["usage"] {
  return {
    range,
    window: rangeWindow(range, NOW),
    bucketUnit: rangeBucketUnit(range),
    timeZone: "UTC",
    buckets: planRangeBuckets(range, NOW).map((bucket) => ({ ...bucket, tokens: costed(0) })),
    totals: costed(total),
    stepCount: 1,
    sessionCount: 1,
    stale: false,
  };
}

function home(
  range: RangeKey,
  variant: {
    total?: number;
    generatedAtMs?: number;
    polledAtMs?: number;
    countdown?: string;
  } = {},
): HomeSnapshot {
  const total = variant.total ?? 10;
  return {
    generatedAtMs: variant.generatedAtMs ?? NOW,
    range,
    stale: false,
    providers: {
      cards: variant.countdown === undefined ? [] : [countdownCard(variant.countdown)],
      enabledProviders: "auto",
      polledAtMs: variant.polledAtMs ?? NOW,
    },
    usage: usageFor(range, total),
    projects: [
      {
        projectId: "p1",
        name: "Project 1",
        tokens: costed(total),
        rootSessionCount: 1,
        latestActivityAtMs: NOW,
      },
    ],
  };
}

function project(range: RangeKey, projectId = "p1", total = 5): ProjectSnapshot {
  return {
    projectId,
    name: `Project ${projectId}`,
    range,
    window: rangeWindow(range, NOW),
    roots: [{ sessionId: "s1", title: "Root", tokens: costed(total), latestActivityAtMs: NOW }],
    totals: { ...costed(total), sessionCount: 1 },
    usage: usageFor(range, total),
    stale: false,
  };
}

function session(sessionId = "s1"): SessionSnapshot {
  return {
    focusSessionId: sessionId,
    projectId: "project-1",
    projectName: "Project",
    breadcrumbs: [{ sessionId, title: "Root", isFocus: true }],
    nodes: [
      {
        sessionId,
        title: "Root",
        depth: 0,
        childIds: [],
        ownTokens: costed(3),
        subtreeTokens: costed(3),
        models: [],
        stepCount: 1,
        subtreeNodeCount: 1,
        latestActivityAtMs: NOW,
      },
    ],
    steps: [
      {
        sessionId,
        messageId: "m1",
        atMs: NOW,
        branch: 0,
        stack: { input: 3, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
        contextTokens: 3,
        totalTokens: 3,
      },
    ],
    compactionMarkers: [],
    ownSummary: { ...costed(3), stepCount: 1 },
    treeTotals: costed(3),
    stepSemantics: "one completed assistant message row is one step",
  };
}

function quota(stale = false, percentRemaining = 50): QuotaSnapshot {
  return {
    generatedAtMs: NOW,
    stale,
    providers: {
      cards: [countdownCard("1m 0s", percentRemaining)],
      enabledProviders: "auto",
      polledAtMs: NOW,
    },
  };
}

function groupSnapshot(
  query: AnalyticsGroupQuery,
  variant: { total?: number; stale?: boolean } = {},
): AnalyticsGroupSnapshot {
  const total = variant.total ?? 3;
  return {
    dimension: query.dimension,
    range: query.range,
    window: rangeWindow(query.range, NOW),
    bucketUnit: rangeBucketUnit(query.range),
    timeZone: "UTC",
    ...(query.filter === undefined ? {} : { filter: query.filter }),
    buckets: planRangeBuckets(query.range, NOW).map((bucket) => ({ ...bucket })),
    totals: costed(total),
    sessionCount: 1,
    stepCount: 1,
    rows: [],
    series: [],
    stale: variant.stale ?? false,
  };
}

interface FakeSource {
  calls: { home: number; project: number; session: number; quota: number };
  source: SnapshotSource;
}

function fakeSource(overrides: Partial<SnapshotSource> = {}): FakeSource {
  const calls = { home: 0, project: 0, session: 0, quota: 0 };
  const source: SnapshotSource = {
    home: async ({ range }) => {
      calls.home += 1;
      return home(range);
    },
    quota: async () => {
      calls.quota += 1;
      return quota();
    },
    project: async ({ projectId, range }) => {
      calls.project += 1;
      return project(range, projectId);
    },
    session: async ({ sessionId }) => {
      calls.session += 1;
      return session(sessionId);
    },
    ...overrides,
  };
  return { calls, source };
}

function makeService(
  source: SnapshotSource,
  extra: { analyticsIntervalMs?: number | (() => number) } = {},
): SnapshotService {
  return createSnapshotService({ source, logger: quiet(), ...extra });
}

/** Project source that records one count per projectId. */
function countedProjectSource(): { calls: Map<string, number>; source: SnapshotSource } {
  const calls = new Map<string, number>();
  const source: SnapshotSource = {
    home: async ({ range }) => home(range),
    project: async ({ projectId, range }) => {
      calls.set(projectId, (calls.get(projectId) ?? 0) + 1);
      return project(range, projectId);
    },
    session: async ({ sessionId }) => session(sessionId),
  };
  return { calls, source };
}

describe("GUI snapshot service", () => {
  function usageSnapshot(range: UsageRangeKey): UsageSnapshot {
    return {
      generatedAtMs: NOW,
      range,
      timeZone: "UTC",
      accounts: [],
      models: [],
      imports: [],
    };
  }

  function usageActivitySnapshot(
    range: UsageRangeKey,
    state: "unavailable" | "recorded" = "unavailable",
  ): UsageActivitySnapshot {
    return {
      generatedAtMs: NOW,
      range,
      timeZone: "UTC",
      accounts: [
        state === "recorded"
          ? {
              accountKey: "anthropic:aaaaaa" as CardId,
              providerId: "anthropic",
              state: "recorded",
              scope: "provider",
              tokens: costed(10),
              stepCount: 1,
              incomplete: false,
              windows: [],
            }
          : {
              accountKey: "anthropic:aaaaaa" as CardId,
              providerId: "anthropic",
              state: "unavailable",
            },
      ],
      imports: [],
      importedActivity: [],
    };
  }

  it("delegates usage, caches per range and marks it stale after a quota poll", async () => {
    vi.useFakeTimers();
    try {
      const ranges: UsageRangeKey[] = [];
      let quotaPolls = 0;
      const { source } = fakeSource({
        usage: async ({ range }) => {
          ranges.push(range);
          return usageSnapshot(range);
        },
        quota: async () => {
          quotaPolls += 1;
          const snapshot = quota();
          snapshot.providers.polledAtMs = NOW + quotaPolls;
          return snapshot;
        },
      });
      const service = createSnapshotService({
        source,
        logger: quiet(),
        quotaIntervalMs: 10,
      });
      const events: DashboardEvent[] = [];
      const unsubscribe = service.subscribe((event) => events.push(event));
      const release = service.addViewer();

      await expect(service.usage({ range: "7d" })).resolves.toEqual(usageSnapshot("7d"));
      await expect(service.usage({ range: "7d" })).resolves.toEqual(usageSnapshot("7d"));
      expect(ranges).toEqual(["7d"]);
      expect(events).toEqual([]);

      // A quota reader registers the provider poll; the next tick observes the
      // changed snapshot and broadcasts the history refresh topic.
      await service.quota();
      await vi.advanceTimersByTimeAsync(10);
      expect(events.map((event) => event.topic)).toEqual(["quota.changed"]);

      // The provider poll fills history; its quota.changed tick makes the next
      // Usage read recompute locally instead of serving the old cached page.
      await expect(service.usage({ range: "7d" })).resolves.toEqual(usageSnapshot("7d"));
      expect(ranges).toEqual(["7d", "7d"]);

      await expect(service.usage({ range: "24h" })).resolves.toEqual(usageSnapshot("24h"));
      expect(ranges).toEqual(["7d", "7d", "24h"]);
      release();
      unsubscribe();
      service.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stales cached usage on manual refresh, settings and import completion", async () => {
    let usageReads = 0;
    const { source } = fakeSource({
      usage: async ({ range }) => {
        usageReads += 1;
        return usageSnapshot(range);
      },
    });
    const service = makeService(source);

    await service.usage({ range: "7d" });
    await service.usage({ range: "7d" });
    expect(usageReads).toBe(1);

    await service.quota({ refresh: true });
    await service.usage({ range: "7d" });
    expect(usageReads).toBe(2);

    service.notifySettingsChanged();
    await service.usage({ range: "7d" });
    expect(usageReads).toBe(3);

    service.notifyUsageChanged();
    await service.usage({ range: "7d" });
    expect(usageReads).toBe(4);
    service.close();
  });

  it("does not join or cache usage work invalidated while in flight", async () => {
    const pending: (() => void)[] = [];
    let reads = 0;
    const { source } = fakeSource({
      usage: async ({ range }) => {
        reads += 1;
        const generatedAtMs = NOW + reads;
        return new Promise((resolve) => {
          pending.push(() => resolve({ ...usageSnapshot(range), generatedAtMs }));
        });
      },
    });
    const service = makeService(source);

    const first = service.usage({ range: "7d" });
    expect(reads).toBe(1);

    // Local history changed while the first read was still computing.
    service.notifyUsageChanged();
    const second = service.usage({ range: "7d" });
    // The new read must not join work that predates the invalidation.
    expect(reads).toBe(2);

    // The pre-invalidation result must neither paint nor cache: it retries by
    // joining the newer read instead of issuing a third compute.
    pending[0]!();
    await Promise.resolve();
    expect(reads).toBe(2);

    pending[1]!();
    await expect(first).resolves.toMatchObject({ generatedAtMs: NOW + 2 });
    await expect(second).resolves.toMatchObject({ generatedAtMs: NOW + 2 });

    // Only the post-invalidation result is cached.
    await expect(service.usage({ range: "7d" })).resolves.toMatchObject({
      generatedAtMs: NOW + 2,
    });
    expect(reads).toBe(2);
    service.close();
  });

  it("does not join or cache usageActivity work invalidated while in flight", async () => {
    const pending: (() => void)[] = [];
    let reads = 0;
    const { source } = fakeSource({
      usageActivity: async ({ range }) => {
        reads += 1;
        const state = reads === 1 ? "unavailable" : "recorded";
        return new Promise((resolve) => {
          pending.push(() => resolve(usageActivitySnapshot(range, state)));
        });
      },
    });
    const service = makeService(source);

    const first = service.usageActivity({ range: "7d" });
    expect(reads).toBe(1);

    // Imported history was deleted while the first enrichment was still reading.
    service.notifyUsageChanged();
    const second = service.usageActivity({ range: "7d" });
    // The new read must not join work that predates the invalidation.
    expect(reads).toBe(2);

    pending[0]!();
    await Promise.resolve();
    // The pre-invalidation enrichment is neither painted nor cached: it retries
    // by joining the newer read instead of issuing a third compute.
    expect(reads).toBe(2);

    pending[1]!();
    const expected = { accounts: [expect.objectContaining({ state: "recorded" })] };
    await expect(first).resolves.toMatchObject(expected);
    await expect(second).resolves.toMatchObject(expected);
    // Only the post-invalidation result is cached.
    await expect(service.usageActivity({ range: "7d" })).resolves.toMatchObject(expected);
    expect(reads).toBe(2);
    service.close();
  });

  it("re-derives cached usageActivity on a generation notification while on quota", async () => {
    let generation: (() => void) | undefined;
    let reads = 0;
    const { source } = fakeSource({
      usageActivity: async ({ range }) => {
        reads += 1;
        // The worker caught up with its index: the same read now certifies.
        return usageActivitySnapshot(range, reads === 1 ? "unavailable" : "recorded");
      },
      subscribeAnalytics: (listener) => {
        generation = listener;
        return () => {
          generation = undefined;
        };
      },
    });
    const service = makeService(source);
    const events: DashboardEvent[] = [];
    const unsubscribe = service.subscribe((event) => events.push(event));
    const release = service.addViewer();
    try {
      // Usage runs with the quota view scope, so no analytics refresh runs.
      service.setViewScope("quota");
      await expect(service.usageActivity({ range: "7d" })).resolves.toMatchObject({
        accounts: [expect.objectContaining({ state: "unavailable" })],
      });
      expect(reads).toBe(1);
      expect(events).toEqual([]);

      generation?.();
      // The cached enrichment is re-derived even while no viewer wants analytics.
      await vi.waitFor(() => expect(reads).toBe(2));
      await expect(service.usageActivity({ range: "7d" })).resolves.toMatchObject({
        accounts: [expect.objectContaining({ state: "recorded" })],
      });
      // ... and the client is told so it can re-run its own enrichment read.
      await vi.waitFor(() =>
        expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]),
      );
    } finally {
      unsubscribe();
      release();
      service.close();
    }
  });

  it("serves the persisted enrichment at once and revalidates it in the background", async () => {
    const pending: (() => void)[] = [];
    const { source } = fakeSource({
      usageActivity: async ({ range }) =>
        new Promise((resolve) => {
          pending.push(() => resolve(usageActivitySnapshot(range, "recorded")));
        }),
    });
    // The owner's last visit left this range's numbers behind; this host is cold.
    const retained: UsageActivitySnapshot = {
      ...usageActivitySnapshot("7d", "unavailable"),
      stale: true,
    };
    const service = createSnapshotService({
      source,
      logger: quiet(),
      retainedActivity: { read: (range) => (range === "7d" ? retained : undefined) },
    });
    const events: DashboardEvent[] = [];
    const unsubscribe = service.subscribe((event) => events.push(event));
    const release = service.addViewer();
    try {
      // The first read answers from the file without waiting for the worker.
      const first = service.usageActivity({ range: "7d" });
      expect(pending).toHaveLength(1);
      await expect(first).resolves.toMatchObject({ stale: true, range: "7d" });

      // The retained payload is last-good, never fresh: the worker's answer
      // replaces it and the client is told to re-read.
      pending[0]!();
      await vi.waitFor(() =>
        expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]),
      );
      const fresh = await service.usageActivity({ range: "7d" });
      // The worker's own answer replaced it: no longer a revalidating payload.
      expect(fresh.stale).toBeUndefined();
      expect(fresh.accounts[0]?.state).toBe("recorded");
      // Another range has nothing retained, so it waits for its own read.
      void service.usageActivity({ range: "30d" });
      expect(pending).toHaveLength(2);
    } finally {
      unsubscribe();
      release();
      service.close();
    }
  });

  it("never caches a background derivation that read imported activity before a delete", async () => {
    let generation: (() => void) | undefined;
    let reads = 0;
    const pending: (() => void)[] = [];
    const { source } = fakeSource({
      usageActivity: async ({ range }) => {
        reads += 1;
        if (reads === 1) return usageActivitySnapshot(range, "unavailable");
        if (reads === 2) {
          // The generation derivation read the imported rows the delete removes
          // and only settles afterwards.
          return await new Promise((resolve) => {
            pending.push(() => resolve(usageActivitySnapshot(range, "recorded")));
          });
        }
        return usageActivitySnapshot(range, "unavailable");
      },
      subscribeAnalytics: (listener) => {
        generation = listener;
        return () => {
          generation = undefined;
        };
      },
    });
    const service = makeService(source);
    const release = service.addViewer();
    try {
      service.setViewScope("analytics");
      await expect(service.usageActivity({ range: "7d" })).resolves.toMatchObject({
        accounts: [expect.objectContaining({ state: "unavailable" })],
      });
      generation?.();
      await vi.waitFor(() => expect(reads).toBe(2));

      // Imported history is deleted while the derivation is still reading.
      service.notifyUsageChanged();
      pending[0]!();
      await new Promise((resolve) => setTimeout(resolve, 0));

      // The pre-deletion result is neither cached nor published as fresh: the
      // next read recomputes instead of serving the deleted rows.
      await expect(service.usageActivity({ range: "7d" })).resolves.toMatchObject({
        accounts: [expect.objectContaining({ state: "unavailable" })],
      });
      expect(reads).toBe(3);
    } finally {
      release();
      service.close();
    }
  });

  it("never serves a usage payload cached before the last history invalidation as fallback", async () => {
    let fail = false;
    let reads = 0;
    const pending: (() => void)[] = [];
    const { source } = fakeSource({
      usage: async ({ range }) => {
        reads += 1;
        if (!fail) return usageSnapshot(range);
        return await new Promise((_resolve, reject) => {
          pending.push(() => reject(new Error("history read failed")));
        });
      },
    });
    const service = makeService(source);
    await service.usage({ range: "7d" });
    expect(reads).toBe(1);

    // Imported history is deleted, then the replacement read fails.
    service.notifyUsageChanged();
    fail = true;
    const second = service.usage({ range: "7d" });
    service.notifyUsageChanged();
    pending[0]!();

    // A payload stored before the delete is older than the current history
    // version, so the failure surfaces instead of painting deleted data.
    await expect(second).rejects.toThrow("history read failed");
    service.close();
  });

  it("keeps the pending derivation scope when a generation notification outlives a busy tick", async () => {
    vi.useFakeTimers();
    let generation: (() => void) | undefined;
    let activityReads = 0;
    let homeReads = 0;
    const pendingHome: (() => void)[] = [];
    const { source } = fakeSource({
      home: async ({ range }) => {
        homeReads += 1;
        if (homeReads === 1) return home(range);
        return await new Promise((resolve) => {
          pendingHome.push(() => resolve(home(range)));
        });
      },
      usageActivity: async ({ range }) => {
        activityReads += 1;
        return usageActivitySnapshot(range, activityReads === 1 ? "unavailable" : "recorded");
      },
      subscribeAnalytics: (listener) => {
        generation = listener;
        return () => {
          generation = undefined;
        };
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 1_000 });
    const release = service.addViewer();
    const settle = async (): Promise<void> => {
      for (let hop = 0; hop < 20; hop += 1) await Promise.resolve();
    };
    try {
      service.setViewScope("analytics");
      await service.home({ range: "7d" });

      // The periodic analytics tick blocks on its home read.
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(pendingHome).toHaveLength(1);

      // The Usage enrichment loads while that tick is still busy, and every
      // remaining viewer moves to Quota.
      await service.usageActivity({ range: "7d" });
      expect(activityReads).toBe(1);
      service.setViewScope("quota");
      generation?.();
      await settle();

      pendingHome[0]!();
      await settle();

      // The notification's derivation scope survives the retry, so the
      // enrichment is re-derived even though no viewer wants analytics.
      expect(activityReads).toBe(2);
      await expect(service.usageActivity({ range: "7d" })).resolves.toMatchObject({
        accounts: [expect.objectContaining({ state: "recorded" })],
      });
      // The post-retry read is served from the cache that derivation refreshed.
      expect(activityReads).toBe(2);
    } finally {
      release();
      service.close();
      vi.useRealTimers();
    }
  });

  it("answers a controlled unavailable error when the source has no usage read", async () => {
    const { source } = fakeSource();
    const service = makeService(source);
    await expect(service.usage({ range: "7d" })).rejects.toThrow("Usage source unavailable");
    service.close();
  });

  it("retries a recoverable quota poll once before the normal cadence", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { source } = fakeSource({
      quota: async () => {
        calls += 1;
        const snapshot = quota(true);
        snapshot.providers.cards[0]!.errors = [
          { label: "Provider", message: "unavailable", failureCategory: "provider_api" },
        ];
        return snapshot;
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 60_000 });
    await service.quota();
    const release = service.addViewer();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
    release();
    service.close();
    vi.useRealTimers();
  });

  it.each([
    { name: "credentials", error: { failureCategory: "credentials" as const } },
    { name: "unknown category", error: {} },
    {
      name: "intentional filter",
      error: { failureCategory: "provider_api" as const, kind: "intentional-filter" as const },
    },
    {
      name: "future cooldown",
      error: { failureCategory: "provider_api" as const, retryAtMs: NOW + 500_000 },
    },
    {
      name: "retryable Claude Agent 429 backoff",
      error: {
        label: "Claude Agent",
        message: "Claude quota request failed.",
        failureCategory: "provider_api" as const,
        retryable: true,
        retryAtMs: NOW + 500_000,
      },
    },
    {
      // The retained shape: the rows stay while the deadline withholds any earlier request.
      name: "retained Claude Agent 429 backoff",
      error: {
        label: "Claude Agent",
        message: "Claude quota request failed.",
        failureCategory: "provider_api" as const,
        attemptOutcome: "transient" as const,
        retryable: true,
        retryAtMs: NOW + 500_000,
      },
    },
  ])("does not schedule an early retry for $name", async ({ error }) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let calls = 0;
    const { source } = fakeSource({
      quota: async () => {
        calls += 1;
        const snapshot = quota(true);
        snapshot.providers.cards[0]!.errors = [{ label: "Provider", message: "failed", ...error }];
        return snapshot;
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 60_000 });
    await service.quota();
    const release = service.addViewer();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(calls).toBe(2);
    release();
    service.close();
    vi.useRealTimers();
  });

  it("arms another early retry only after a poll verifies recovery", async () => {
    vi.useFakeTimers();
    let failed = true;
    let calls = 0;
    const { source } = fakeSource({
      quota: async () => {
        calls += 1;
        const snapshot = quota(failed);
        if (failed)
          snapshot.providers.cards[0]!.errors = [
            { label: "Provider", message: "failed", failureCategory: "provider_api" },
          ];
        return snapshot;
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 60_000 });
    await service.quota();
    const release = service.addViewer();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(calls).toBe(3);
    failed = false;
    await vi.advanceTimersByTimeAsync(50_000);
    failed = true;
    await vi.advanceTimersByTimeAsync(70_000);
    expect(calls).toBe(6);
    release();
    service.close();
    vi.useRealTimers();
  });

  it("does not duplicate a normal tick when the quota interval is under ten seconds", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { source } = fakeSource({
      quota: async () => {
        calls += 1;
        const snapshot = quota(true);
        snapshot.providers.cards[0]!.errors = [
          { label: "Provider", message: "failed", failureCategory: "provider_api" },
        ];
        return snapshot;
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 5_000 });
    await service.quota();
    const release = service.addViewer();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toBe(3);
    release();
    service.close();
    vi.useRealTimers();
  });

  it("skips a pending early retry while manual Retry is in flight", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let resolveRetry!: (value: QuotaSnapshot) => void;
    const { source } = fakeSource({
      quota: (input) => {
        calls += 1;
        if (input?.refresh)
          return new Promise((resolve) => {
            resolveRetry = resolve;
          });
        const snapshot = quota(true);
        snapshot.providers.cards[0]!.errors = [
          { label: "Provider", message: "failed", failureCategory: "provider_api" },
        ];
        return Promise.resolve(snapshot);
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 60_000 });
    await service.quota();
    const release = service.addViewer();
    await vi.advanceTimersByTimeAsync(60_000);
    const retry = service.quota({ refresh: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(3);
    resolveRetry(quota());
    await retry;
    release();
    service.close();
    vi.useRealTimers();
  });

  it("does not schedule a retry from a poll completed after a poller restart", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let finish!: (snapshot: QuotaSnapshot) => void;
    const { source } = fakeSource({
      quota: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(quota());
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 60_000 });
    await service.quota();
    const release = service.addViewer();
    await vi.advanceTimersByTimeAsync(60_000);
    service.notifySettingsChanged();
    const failed = quota(true);
    failed.providers.cards[0]!.errors = [
      { label: "Provider", message: "failed", failureCategory: "provider_api" },
    ];
    finish(failed);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(2);
    release();
    service.close();
    vi.useRealTimers();
  });

  it.each([
    "release",
    "close",
    "sourceChanged",
    "restart",
  ] as const)("cancels a pending early retry on %s", async (action) => {
    vi.useFakeTimers();
    let calls = 0;
    const { source } = fakeSource({
      quota: async () => {
        calls += 1;
        const snapshot = quota(true);
        snapshot.providers.cards[0]!.errors = [
          { label: "Provider", message: "failed", failureCategory: "provider_api" },
        ];
        return snapshot;
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 60_000 });
    await service.quota();
    const release = service.addViewer();
    await vi.advanceTimersByTimeAsync(60_000);
    if (action === "release") release();
    if (action === "close") service.close();
    if (action === "sourceChanged") service.sourceChanged();
    if (action === "restart") service.notifySettingsChanged();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(2);
    release();
    service.close();
    vi.useRealTimers();
  });
  it("shares one in-flight computation per cache key", async () => {
    let release!: (value: HomeSnapshot) => void;
    const pending = new Promise<HomeSnapshot>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { source } = fakeSource({
      home: () => {
        calls += 1;
        return pending;
      },
    });
    const service = makeService(source);

    const first = service.home({ range: "7d" });
    const second = service.home({ range: "7d" });
    expect(calls).toBe(1);

    release(home("7d"));
    await expect(first).resolves.toEqual(home("7d"));
    await expect(second).resolves.toEqual(home("7d"));
    expect(calls).toBe(1);

    await expect(service.home({ range: "7d" })).resolves.toEqual(home("7d"));
    expect(calls).toBe(1);
  });

  it("invalidates cached pages and broadcasts both topics when the active source changes", async () => {
    const { calls, source } = fakeSource();
    const service = makeService(source);

    await service.home({ range: "7d" });
    expect(calls.home).toBe(1);

    const events: DashboardEvent[] = [];
    const unsubscribe = service.subscribe((event) => events.push(event));
    service.sourceChanged();
    expect(events).toEqual([
      { topic: "quota.changed", at: expect.any(Number) },
      { topic: "sessions.changed", at: expect.any(Number) },
    ]);

    await service.home({ range: "7d" });
    expect(calls.home).toBe(2);
    unsubscribe();
    service.close();
  });

  it("does not let an in-flight pre-handoff load freshen the cache after a source change", async () => {
    let release!: (value: HomeSnapshot) => void;
    const pending = new Promise<HomeSnapshot>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { source } = fakeSource({
      home: () => {
        calls += 1;
        if (calls === 1) return pending;
        return Promise.resolve(home("7d", { total: 99 }));
      },
    });
    const service = makeService(source);

    const preHandoff = service.home({ range: "7d" });
    service.sourceChanged();
    release(home("7d", { total: 11 }));
    // The caller may keep its result, but never as fresh data from the old
    // source: the stale marker is the only contract-safe representation.
    await expect(preHandoff).resolves.toMatchObject({
      stale: true,
      usage: { totals: { total: 11 } },
    });

    await expect(service.home({ range: "7d" })).resolves.toMatchObject({
      stale: false,
      usage: { totals: { total: 99 } },
    });
    expect(calls).toBe(2);
    service.close();
  });

  it("rejects a pre-handoff in-flight session result because it has no stale marker", async () => {
    let release!: (value: SessionSnapshot) => void;
    const pending = new Promise<SessionSnapshot>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const { source } = fakeSource({
      session: () => {
        calls += 1;
        return calls === 1 ? pending : Promise.resolve(session());
      },
    });
    const service = makeService(source);

    const preHandoff = service.session({ sessionId: "s1" });
    service.sourceChanged();
    release(session("s1"));

    await expect(preHandoff).rejects.toThrow(
      "Snapshot source changed before the snapshot completed",
    );
    // A later post-handoff read uses the new source normally.
    await expect(service.session({ sessionId: "s1" })).resolves.toMatchObject({
      focusSessionId: "s1",
    });
    expect(calls).toBe(2);
    service.close();
  });

  it("does not serve a previous-owner session snapshot as last-good after a handoff", async () => {
    let calls = 0;
    const { source } = fakeSource({
      session: async () => {
        calls += 1;
        if (calls === 1) return session("s1");
        throw new Error("new owner unavailable");
      },
    });
    const service = makeService(source);

    await expect(service.session({ sessionId: "s1" })).resolves.toMatchObject({
      focusSessionId: "s1",
    });
    service.sourceChanged();

    // SessionSnapshot has no stale field, so the old owner's payload must not
    // be returned unmarked: surface the post-handoff failure instead.
    await expect(service.session({ sessionId: "s1" })).rejects.toThrow("new owner unavailable");
    expect(calls).toBe(2);
    service.close();
  });

  it("still serves a stale last-good home page after a handoff failure", async () => {
    let calls = 0;
    const { source } = fakeSource({
      home: async ({ range }) => {
        calls += 1;
        if (calls === 1) return home(range, { total: 11 });
        throw new Error("new owner unavailable");
      },
    });
    const service = makeService(source);

    await expect(service.home({ range: "7d" })).resolves.toMatchObject({
      stale: false,
      usage: { totals: { total: 11 } },
    });
    service.sourceChanged();

    await expect(service.home({ range: "7d" })).resolves.toMatchObject({
      stale: true,
      usage: { totals: { total: 11 } },
    });
    expect(calls).toBe(2);
    service.close();
  });

  it("keys the cache by kind, resource id and range", async () => {
    const { calls, source } = fakeSource();
    const service = makeService(source);

    await service.home({ range: "7d" });
    await service.home({ range: "7d" });
    expect(calls.home).toBe(1);
    await service.home({ range: "24h" });
    expect(calls.home).toBe(2);

    await service.project({ projectId: "p1", range: "7d" });
    await service.project({ projectId: "p1", range: "7d" });
    expect(calls.project).toBe(1);
    await service.project({ projectId: "p2", range: "7d" });
    expect(calls.project).toBe(2);
    await service.project({ projectId: "p1", range: "24h" });
    expect(calls.project).toBe(3);

    await service.session({ sessionId: "s1" });
    await service.session({ sessionId: "s1" });
    expect(calls.session).toBe(1);
    await service.session({ sessionId: "s2" });
    expect(calls.session).toBe(2);
  });

  it("keys grouped caches by dimension, range and exact tagged identity", async () => {
    let calls = 0;
    const { source } = fakeSource({
      groups: async (query) => {
        calls += 1;
        return groupSnapshot(query);
      },
    });
    const service = makeService(source);
    const unfiltered: AnalyticsGroupQuery = { range: "7d", dimension: "model" };

    await service.groups(unfiltered);
    await service.groups({ ...unfiltered });
    expect(calls).toBe(1);

    await service.groups({ ...unfiltered, dimension: "provider" });
    await service.groups({ ...unfiltered, range: "24h" });
    await service.groups({
      ...unfiltered,
      filter: { dimension: "model", identity: { kind: "unknown" } },
    });
    await service.groups({
      ...unfiltered,
      filter: { dimension: "model", identity: { kind: "known", id: "" } },
    });
    await service.groups({
      ...unfiltered,
      filter: { dimension: "model", identity: { kind: "known", id: "unknown" } },
    });
    expect(calls).toBe(6);

    // The exact empty id, the literal `unknown` id and the missing identity
    // never share a cached group.
    await expect(
      service.groups({
        ...unfiltered,
        filter: { dimension: "model", identity: { kind: "known", id: "" } },
      }),
    ).resolves.toMatchObject({ filter: { identity: { kind: "known", id: "" } } });
    expect(calls).toBe(6);
  });

  it("polls grouped views on the analytics tick and broadcasts sessions.changed", async () => {
    vi.useFakeTimers();
    let total = 3;
    let groupCalls = 0;
    let refreshCalls = 0;
    const { source } = fakeSource({
      groups: async (query) => {
        groupCalls += 1;
        return groupSnapshot(query, { total });
      },
      refreshAnalytics: async () => {
        refreshCalls += 1;
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    const query: AnalyticsGroupQuery = {
      range: "7d",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "known", id: "gpt-5" } },
    };
    expect((await service.groups(query)).totals.total).toBe(3);
    const viewer = service.addViewer();

    total = 8;
    await vi.advanceTimersByTimeAsync(60);
    expect(refreshCalls).toBe(1);
    expect(groupCalls).toBe(2);
    expect((await service.groups(query)).totals.total).toBe(8);
    expect(groupCalls).toBe(2);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]);
    viewer();
  });

  it("revalidates a grouped payload the source reports stale", async () => {
    let sourceStale = true;
    let calls = 0;
    const { source } = fakeSource({
      groups: async (query) => {
        calls += 1;
        return groupSnapshot(query, { stale: sourceStale });
      },
    });
    const service = makeService(source);
    const query: AnalyticsGroupQuery = { range: "24h", dimension: "model" };

    expect((await service.groups(query)).stale).toBe(true);
    expect(calls).toBe(1);
    sourceStale = false;
    expect((await service.groups(query)).stale).toBe(true);
    await vi.waitFor(async () => expect((await service.groups(query)).stale).toBe(false));
    expect(calls).toBe(2);
    await service.groups(query);
    expect(calls).toBe(2);
  });

  it("revalidates a payload the source reports stale instead of caching it as fresh", async () => {
    let sourceStale = true;
    let calls = 0;
    const { source } = fakeSource({
      home: async ({ range }) => {
        calls += 1;
        const snapshot = home(range);
        return sourceStale ? { ...snapshot, stale: true } : snapshot;
      },
    });
    const service = makeService(source);

    const first = await service.home({ range: "7d" });
    expect(first.stale).toBe(true);
    expect(calls).toBe(1);

    // The stale payload was not cached as fresh: the next read calls the source
    // again while immediately returning the stale result.
    sourceStale = false;
    const second = await service.home({ range: "7d" });
    expect(calls).toBe(2);
    expect(second.stale).toBe(true);

    // That fresh result is cached again: no unnecessary third source call.
    await vi.waitFor(async () => expect((await service.home({ range: "7d" })).stale).toBe(false));
    expect(calls).toBe(2);
  });

  it("revalidates stale quota payloads returned by scheduled polls until recovery", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let stale = false;
    const { source } = fakeSource({
      quota: async () => {
        calls += 1;
        return quota(stale, stale ? 40 : 50);
      },
    });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    const release = service.addViewer();
    await service.quota();
    stale = true;
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(3);
    expect(events.map((event) => event.topic)).toEqual(["quota.changed"]);
    expect((await service.quota()).stale).toBe(true);
    expect(calls).toBe(3);
    stale = false;
    await vi.advanceTimersByTimeAsync(50);
    expect((await service.quota()).stale).toBe(false);
    expect(calls).toBe(4);
    await service.quota();
    expect(calls).toBe(4);
    release();
  });

  it("invalidates quota when an otherwise unchanged stale poll recovers", async () => {
    vi.useFakeTimers();
    let stale = true;
    const { source } = fakeSource({ quota: async () => quota(stale) });
    const service = createSnapshotService({ source, logger: quiet(), quotaIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    const release = service.addViewer();
    expect((await service.quota()).stale).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(events).toEqual([]);
    stale = false;
    await vi.advanceTimersByTimeAsync(50);
    expect(events.map((event) => event.topic)).toEqual(["quota.changed"]);
    expect((await service.quota()).stale).toBe(false);
    release();
  });

  it("treats a project payload whose usage reports stale as stale", async () => {
    let usageStale = true;
    let calls = 0;
    const { source } = fakeSource({
      project: async ({ projectId, range }) => {
        calls += 1;
        const snapshot = project(range, projectId);
        return usageStale ? { ...snapshot, usage: { ...snapshot.usage, stale: true } } : snapshot;
      },
    });
    const service = makeService(source);

    await service.project({ projectId: "p1", range: "7d" });
    expect(calls).toBe(1);

    usageStale = false;
    expect((await service.project({ projectId: "p1", range: "7d" })).stale).toBe(true);
    await vi.waitFor(async () =>
      expect(await service.project({ projectId: "p1", range: "7d" })).toEqual(project("7d")),
    );
    expect(calls).toBe(2);
  });

  it("uses the cache for a fresh payload without a second source call", async () => {
    const { calls, source } = fakeSource();
    const service = makeService(source);

    const first = await service.home({ range: "7d" });
    const second = await service.home({ range: "7d" });

    expect(second).toBe(first);
    expect(calls.home).toBe(1);
  });

  it("polls only the bounded most recently loaded pages after churn", async () => {
    vi.useFakeTimers();
    const { calls, source } = countedProjectSource();
    const service = makeService(source, { analyticsIntervalMs: 50 });
    const pageCount = MAX_TRACKED_PAGES + 3;
    for (let index = 0; index < pageCount; index += 1) {
      await service.project({ projectId: `p${index}`, range: "7d" });
    }

    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);
    for (let index = 0; index < 3; index += 1) {
      expect(calls.get(`p${index}`)).toBe(1);
    }
    for (let index = 3; index < pageCount; index += 1) {
      expect(calls.get(`p${index}`)).toBe(2);
    }

    // Another tick does not change which keys are registered.
    await vi.advanceTimersByTimeAsync(60);
    expect(calls.get("p0")).toBe(1);
    expect(calls.get(`p${pageCount - 1}`)).toBe(3);
    viewer();
  });

  it("refreshes a revisited page and keeps it in the bounded poll set", async () => {
    vi.useFakeTimers();
    const { calls, source } = countedProjectSource();
    const service = makeService(source, { analyticsIntervalMs: 50 });
    for (let index = 0; index <= MAX_TRACKED_PAGES; index += 1) {
      await service.project({ projectId: `p${index}`, range: "7d" });
    }
    expect(calls.get("p0")).toBe(1);

    // p0 was evicted by the churn above: revisiting it is a real load again.
    await service.project({ projectId: "p0", range: "7d" });
    expect(calls.get("p0")).toBe(2);
    await service.project({ projectId: `p${MAX_TRACKED_PAGES + 1}`, range: "7d" });

    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);
    expect(calls.get("p0")).toBe(3);
    expect(calls.get("p1")).toBe(1);
    expect(calls.get(`p${MAX_TRACKED_PAGES + 1}`)).toBe(2);
    viewer();
  });

  it("resolves an evicted in-flight request without caching or re-registering it", async () => {
    vi.useFakeTimers();
    let resolveTarget!: (value: ProjectSnapshot) => void;
    let targetCalls = 0;
    let otherCalls = 0;
    const source: SnapshotSource = {
      home: async ({ range }) => home(range),
      project: ({ projectId, range }) => {
        if (projectId === "target") {
          targetCalls += 1;
          if (targetCalls === 1) {
            return new Promise<ProjectSnapshot>((resolve) => {
              resolveTarget = resolve;
            });
          }
          return Promise.resolve(project(range, projectId));
        }
        otherCalls += 1;
        return Promise.resolve(project(range, projectId));
      },
      session: async ({ sessionId }) => session(sessionId),
    };
    const service = makeService(source, { analyticsIntervalMs: 50 });

    const target = service.project({ projectId: "target", range: "7d" });
    expect(targetCalls).toBe(1);
    for (let index = 0; index < MAX_TRACKED_PAGES; index += 1) {
      await service.project({ projectId: `p${index}`, range: "7d" });
    }
    expect(otherCalls).toBe(MAX_TRACKED_PAGES);

    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);
    expect(targetCalls).toBe(1);
    expect(otherCalls).toBe(MAX_TRACKED_PAGES * 2);

    resolveTarget(project("7d", "target", 77));
    await expect(target).resolves.toEqual(project("7d", "target", 77));

    // The late completion is not polled...
    await vi.advanceTimersByTimeAsync(60);
    expect(targetCalls).toBe(1);

    // ...and it did not reinsert a cache entry: a fresh load recomputes.
    await expect(service.project({ projectId: "target", range: "7d" })).resolves.toEqual(
      project("7d", "target"),
    );
    expect(targetCalls).toBe(2);

    await vi.advanceTimersByTimeAsync(60);
    expect(targetCalls).toBe(3);
    viewer();
  });

  it("drops a late poll result for a page evicted mid-poll", async () => {
    vi.useFakeTimers();
    let deferPoll = false;
    let resolveSlow!: (value: ProjectSnapshot) => void;
    const counts = new Map<string, number>();
    const source: SnapshotSource = {
      home: async ({ range }) => home(range),
      project: ({ projectId, range }) => {
        counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
        if (projectId === "slow" && deferPoll) {
          deferPoll = false;
          return new Promise<ProjectSnapshot>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return Promise.resolve(project(range, projectId));
      },
      session: async ({ sessionId }) => session(sessionId),
    };
    const service = makeService(source, { analyticsIntervalMs: 50 });
    await service.project({ projectId: "slow", range: "7d" });
    for (let index = 0; index < MAX_TRACKED_PAGES - 1; index += 1) {
      await service.project({ projectId: `old${index}`, range: "7d" });
    }

    deferPoll = true;
    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);
    expect(counts.get("slow")).toBe(2);

    // Evict `slow` (and every page loaded before it) while its poll is pending.
    for (let index = 0; index < MAX_TRACKED_PAGES; index += 1) {
      await service.project({ projectId: `new${index}`, range: "7d" });
    }

    resolveSlow(project("7d", "slow", 99));
    await vi.advanceTimersByTimeAsync(0);

    // The late poll result neither cached nor re-registered the evicted pages.
    await vi.advanceTimersByTimeAsync(60);
    expect(counts.get("slow")).toBe(2);
    expect(counts.get("old0")).toBe(1);
    await service.project({ projectId: "slow", range: "7d" });
    expect(counts.get("slow")).toBe(3);
    viewer();
  });

  it("clears registrations on the last viewer disconnect and re-arms only loaded pages", async () => {
    vi.useFakeTimers();
    const { calls, source } = fakeSource();
    const service = makeService(source, { analyticsIntervalMs: 50 });
    await service.home({ range: "7d" });
    await service.project({ projectId: "p1", range: "7d" });

    let viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);
    expect(calls.home).toBe(2);
    expect(calls.project).toBe(2);

    viewer();
    viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(120);
    expect(calls.home).toBe(2);
    expect(calls.project).toBe(2);

    // A reconnect polls only what is loaded again; retained cache stays dirty.
    await service.home({ range: "7d" });
    expect(calls.home).toBe(3);
    await vi.advanceTimersByTimeAsync(60);
    expect(calls.home).toBe(4);
    expect(calls.project).toBe(2);
    viewer();
  });

  it("abandons an in-flight tick when the last viewer disconnects", async () => {
    vi.useFakeTimers();
    let firstCalls = 0;
    let secondCalls = 0;
    let resolveFirstPoll!: (value: ProjectSnapshot) => void;
    const source: SnapshotSource = {
      home: async ({ range }) => home(range),
      project: ({ projectId, range }) => {
        if (projectId === "first") {
          firstCalls += 1;
          if (firstCalls === 2) {
            return new Promise<ProjectSnapshot>((resolve) => {
              resolveFirstPoll = resolve;
            });
          }
          return Promise.resolve(project(range, projectId, firstCalls === 1 ? 10 : 20));
        }
        secondCalls += 1;
        return Promise.resolve(project(range, projectId, 5));
      },
      session: async ({ sessionId }) => session(sessionId),
    };
    const service = makeService(source, { analyticsIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.project({ projectId: "first", range: "7d" });
    await service.project({ projectId: "second", range: "7d" });

    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);
    expect(firstCalls).toBe(2);

    // The viewer leaves while the first poll of the tick is still pending.
    viewer();

    resolveFirstPoll(project("7d", "first", 99));
    await vi.advanceTimersByTimeAsync(120);

    // No late snapshot accepted, no invalidation, and no next key polled.
    expect(events).toEqual([]);
    expect(firstCalls).toBe(2);
    expect(secondCalls).toBe(1);

    // A reconnect polls nothing until a page is loaded again; the still-dirty
    // retained entry recomputes instead of serving the abandoned late result.
    const reconnected = service.addViewer();
    await vi.advanceTimersByTimeAsync(120);
    expect(firstCalls).toBe(2);
    expect(secondCalls).toBe(1);

    const refreshed = await service.project({ projectId: "first", range: "7d" });
    expect(refreshed.totals.total).toBe(10);
    expect(firstCalls).toBe(3);
    await vi.advanceTimersByTimeAsync(0);
    expect((await service.project({ projectId: "first", range: "7d" })).totals.total).toBe(20);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]);
    reconnected();
  });

  it("does not let a pre-disconnect load re-freshen a dirtied page", async () => {
    let calls = 0;
    let deferred = false;
    let resolveOld!: (value: HomeSnapshot) => void;
    let total = 10;
    const { source } = fakeSource({
      home: ({ range }) => {
        calls += 1;
        if (deferred) {
          deferred = false;
          return new Promise<HomeSnapshot>((resolve) => {
            resolveOld = resolve;
          });
        }
        return Promise.resolve(home(range, { total }));
      },
    });
    const service = makeService(source);

    const viewer = service.addViewer();
    deferred = true;
    const old = service.home({ range: "7d" });
    expect(calls).toBe(1);

    // The viewer leaves (dirtying retained entries) before the load settles.
    viewer();
    total = 20;
    resolveOld(home("7d", { total: 10 }));
    await expect(old).resolves.toEqual(home("7d", { total: 10 }));

    // The reconnect load recomputes and caches within the new viewer epoch.
    const refreshed = await service.home({ range: "7d" });
    expect(refreshed.stale).toBe(false);
    expect(refreshed.usage.totals.total).toBe(20);
    expect(calls).toBe(2);

    await service.home({ range: "7d" });
    expect(calls).toBe(2);
  });

  it("runs a fresh compute when a reconnect load finds a pre-disconnect task pending", async () => {
    let calls = 0;
    let resolveOld!: (value: HomeSnapshot) => void;
    let resolveNew!: (value: HomeSnapshot) => void;
    const { source } = fakeSource({
      home: () =>
        new Promise<HomeSnapshot>((resolve) => {
          calls += 1;
          if (calls === 1) resolveOld = resolve;
          else resolveNew = resolve;
        }),
    });
    const service = makeService(source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    const viewer = service.addViewer();
    const old = service.home({ range: "7d" });
    viewer();

    // The reconnect request must not join the pre-disconnect task.
    const fresh = service.home({ range: "7d" });
    expect(calls).toBe(2);

    // The newer result completes first and commits.
    resolveNew(home("7d", { total: 20 }));
    await expect(fresh).resolves.toEqual(home("7d", { total: 20 }));

    // The late old result still resolves its caller but cannot overwrite it.
    resolveOld(home("7d", { total: 10 }));
    await expect(old).resolves.toEqual(home("7d", { total: 10 }));

    const cached = await service.home({ range: "7d" });
    expect(cached.usage.totals.total).toBe(20);
    expect(calls).toBe(2);
    expect(events).toEqual([]);
  });

  it("keeps the reconnect task intact when the old pending load settles first", async () => {
    let calls = 0;
    let resolveOld!: (value: HomeSnapshot) => void;
    let resolveNew!: (value: HomeSnapshot) => void;
    const { source } = fakeSource({
      home: () =>
        new Promise<HomeSnapshot>((resolve) => {
          calls += 1;
          if (calls === 1) resolveOld = resolve;
          else resolveNew = resolve;
        }),
    });
    const service = makeService(source);

    const viewer = service.addViewer();
    const old = service.home({ range: "7d" });
    viewer();
    const fresh = service.home({ range: "7d" });
    expect(calls).toBe(2);

    // The old task settles first; it must not delete the current inflight task.
    resolveOld(home("7d", { total: 10 }));
    await expect(old).resolves.toEqual(home("7d", { total: 10 }));

    const joined = service.home({ range: "7d" });
    expect(calls).toBe(2);

    resolveNew(home("7d", { total: 20 }));
    await expect(fresh).resolves.toEqual(home("7d", { total: 20 }));
    await expect(joined).resolves.toEqual(home("7d", { total: 20 }));

    const cached = await service.home({ range: "7d" });
    expect(cached.usage.totals.total).toBe(20);
    expect(calls).toBe(2);
  });

  it("cleans up on close while a pending result still resolves its caller", async () => {
    vi.useFakeTimers();
    let release!: (value: HomeSnapshot) => void;
    let calls = 0;
    const { source } = fakeSource({
      home: ({ range }) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<HomeSnapshot>((resolve) => {
            release = resolve;
          });
        }
        return Promise.resolve(home(range));
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 25 });
    const pending = service.home({ range: "7d" });
    service.addViewer();
    service.close();
    await vi.advanceTimersByTimeAsync(50);
    expect(calls).toBe(1);

    release(home("7d"));
    await expect(pending).resolves.toEqual(home("7d"));

    // close() dropped cached state: a probe load recomputes instead of
    // resurfacing the pre-close computation.
    await service.home({ range: "7d" });
    expect(calls).toBe(2);
  });

  it("serves the retained last-good snapshot as stale when polling fails", async () => {
    vi.useFakeTimers();
    let failing = false;
    let homeCalls = 0;
    const { source } = fakeSource({
      home: async ({ range }) => {
        homeCalls += 1;
        if (failing) throw new Error("probe failed");
        return home(range, { total: 21 });
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 50 });
    await service.home({ range: "7d" });
    for (let index = 0; index < MAX_TRACKED_PAGES - 1; index += 1) {
      await service.project({ projectId: `p${index}`, range: "7d" });
    }

    const viewer = service.addViewer();
    failing = true;
    await vi.advanceTimersByTimeAsync(60);
    expect(homeCalls).toBe(2);

    const stale = await service.home({ range: "7d" });
    expect(stale.stale).toBe(true);
    expect(stale.usage.totals.total).toBe(21);
    expect(homeCalls).toBe(3);
    viewer();
  });

  it("serves refreshed data from polls and recomputes after settings invalidation", async () => {
    vi.useFakeTimers();
    let total = 10;
    let calls = 0;
    const { source } = fakeSource({
      home: async ({ range }) => {
        calls += 1;
        return home(range, { total });
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(10);
    const viewer = service.addViewer();

    total = 20;
    await vi.advanceTimersByTimeAsync(60);
    expect(calls).toBe(2);
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(20);
    expect(calls).toBe(2);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]);

    total = 30;
    service.notifySettingsChanged();
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(20);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(0);
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(30);
    expect(events.map((event) => event.topic)).toEqual([
      "sessions.changed",
      "settings.changed",
      "sessions.changed",
    ]);
    viewer();
  });

  it("serves the last good snapshot marked stale when a recompute fails", async () => {
    let failing = false;
    const { calls, source } = fakeSource({
      home: async ({ range }) => {
        calls.home += 1;
        if (failing) throw new Error("probe failed");
        return home(range, { total: 21 });
      },
    });
    const service = makeService(source);

    const fresh = await service.home({ range: "7d" });
    expect(fresh.stale).toBe(false);

    failing = true;
    service.notifySettingsChanged();
    const stale = await service.home({ range: "7d" });
    expect(stale.stale).toBe(true);
    expect(stale.usage.totals.total).toBe(21);
    expect(calls.home).toBe(2);
  });

  it("rejects a failed first computation when no previous snapshot exists", async () => {
    const { source } = fakeSource({
      home: async () => {
        throw new Error("database unavailable");
      },
    });
    const service = makeService(source);

    await expect(service.home({ range: "7d" })).rejects.toThrow("database unavailable");
  });

  it("polls only while a viewer is connected, with no extra floor, and dirties on the last disconnect", async () => {
    vi.useFakeTimers();
    const { calls, source } = fakeSource();
    const service = makeService(source, { analyticsIntervalMs: 25 });

    await service.home({ range: "7d" });
    expect(calls.home).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.home).toBe(1);

    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(24);
    expect(calls.home).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.home).toBe(2);

    viewer();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.home).toBe(2);

    await service.home({ range: "7d" });
    expect(calls.home).toBe(3);
  });

  it("serializes ticks so a running recompute makes the next tick skip", async () => {
    vi.useFakeTimers();
    let deferred = false;
    let release!: (value: HomeSnapshot) => void;
    const { calls, source } = fakeSource({
      home: ({ range }) => {
        calls.home += 1;
        if (!deferred) return Promise.resolve(home(range));
        return new Promise<HomeSnapshot>((resolve) => {
          release = resolve;
        });
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 100 });

    await service.home({ range: "7d" });
    expect(calls.home).toBe(1);
    const viewer = service.addViewer();

    deferred = true;
    await vi.advanceTimersByTimeAsync(120);
    expect(calls.home).toBe(2);
    await vi.advanceTimersByTimeAsync(120);
    expect(calls.home).toBe(2);

    deferred = false;
    release(home("7d"));
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(120);
    expect(calls.home).toBe(3);
    viewer();
  });

  it("broadcasts only substantive changes, ignoring generatedAtMs, polledAtMs and countdown text", async () => {
    vi.useFakeTimers();
    let current = home("7d", { total: 42, countdown: "1m 0s" });
    const { source } = fakeSource({ home: async () => current });
    const service = makeService(source, { analyticsIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.home({ range: "7d" });
    service.addViewer();

    current = home("7d", {
      total: 42,
      countdown: "0m 59s",
      generatedAtMs: NOW + 1000,
      polledAtMs: NOW + 1000,
    });
    await vi.advanceTimersByTimeAsync(60);
    expect(events).toEqual([]);

    current = home("7d", { total: 52, countdown: "0m 58s", generatedAtMs: NOW + 2000 });
    await vi.advanceTimersByTimeAsync(60);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]);
    expect(events[0]?.at).toBeTypeOf("number");
  });

  it("ignores advancing clock boundaries in windows and clipped buckets without token or row changes", async () => {
    vi.useFakeTimers();
    const HOUR_MS = 3_600_000;
    let clock = NOW;
    let total = 10;
    let rows = 1;
    let bucketTrim = 0;

    const source: SnapshotSource = {
      home: async ({ range }) => {
        const snapshot = home(range, { total, generatedAtMs: clock, polledAtMs: clock });
        // A real source reads the clock per snapshot: window edges and clipped
        // bucket boundaries advance while the token data stays identical.
        snapshot.usage.window = rangeWindow(range, clock);
        const planned = planRangeBuckets(range, clock);
        snapshot.usage.buckets = planned
          .slice(0, planned.length - bucketTrim)
          .map((bucket, index) => ({ ...bucket, tokens: index === 0 ? costed(total) : costed(0) }));
        snapshot.projects = Array.from({ length: rows }, (_, index) => ({
          projectId: `p${index + 1}`,
          name: `Project ${index + 1}`,
          tokens: costed(total),
          rootSessionCount: 1,
          latestActivityAtMs: NOW,
        }));
        return snapshot;
      },
      project: async ({ projectId, range }) => project(range, projectId),
      session: async ({ sessionId }) => session(sessionId),
    };

    const service = makeService(source, { analyticsIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.home({ range: "7d" });
    service.addViewer();

    // Clock-only drift: no event.
    clock = NOW + HOUR_MS;
    await vi.advanceTimersByTimeAsync(60);
    expect(events).toEqual([]);

    // A token value change is substantive: exactly one home (sessions) event.
    total = 25;
    clock = NOW + 2 * HOUR_MS;
    await vi.advanceTimersByTimeAsync(60);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]);
    expect(events[0]?.scope).toBeUndefined();

    // Row-set changes stay substantive.
    rows = 2;
    clock = NOW + 3 * HOUR_MS;
    await vi.advanceTimersByTimeAsync(60);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed", "sessions.changed"]);

    // Bucket-count changes stay substantive too.
    bucketTrim = 1;
    clock = NOW + 4 * HOUR_MS;
    await vi.advanceTimersByTimeAsync(60);
    expect(events.map((event) => event.topic)).toEqual([
      "sessions.changed",
      "sessions.changed",
      "sessions.changed",
    ]);
  });

  it("broadcasts sessions.changed for project aggregates and re-broadcasts a recovered poll", async () => {
    vi.useFakeTimers();
    let failing = false;
    let current = project("7d", "p1", 5);
    const { source } = fakeSource({
      project: async () => {
        if (failing) throw new Error("project aggregation failed");
        return current;
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 50 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.project({ projectId: "p1", range: "7d" });
    service.addViewer();

    current = project("7d", "p1", 9);
    await vi.advanceTimersByTimeAsync(60);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]);

    failing = true;
    await vi.advanceTimersByTimeAsync(60);
    expect(events).toHaveLength(1);

    failing = false;
    await vi.advanceTimersByTimeAsync(60);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed", "sessions.changed"]);
  });

  it("invalidates home and project on settings writes, visibility broadcasts only", async () => {
    const { calls, source } = fakeSource();
    const service = makeService(source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.home({ range: "7d" });
    await service.project({ projectId: "p1", range: "7d" });
    await service.session({ sessionId: "s1" });

    service.notifySettingsChanged({ scope: "visibility" });
    expect(events).toEqual([
      { topic: "settings.changed", at: expect.any(Number), scope: "visibility" },
    ]);

    await service.home({ range: "7d" });
    await service.project({ projectId: "p1", range: "7d" });
    await service.session({ sessionId: "s1" });
    expect(calls.home).toBe(1);
    expect(calls.project).toBe(1);
    expect(calls.session).toBe(1);

    service.notifySettingsChanged();
    expect(events).toHaveLength(2);
    expect(events[1]?.scope).toBeUndefined();

    await service.home({ range: "7d" });
    await service.project({ projectId: "p1", range: "7d" });
    await service.session({ sessionId: "s1" });
    expect(calls.home).toBe(2);
    expect(calls.project).toBe(2);
    expect(calls.session).toBe(1);
  });

  it("re-reads an analytics interval getter when settings change", async () => {
    vi.useFakeTimers();
    let interval = 60_000;
    const { calls, source } = fakeSource();
    const service = makeService(source, { analyticsIntervalMs: () => interval });

    await service.home({ range: "7d" });
    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.home).toBe(1);

    interval = 25;
    service.notifySettingsChanged();
    await vi.advanceTimersByTimeAsync(25);
    expect(calls.home).toBe(2);
    viewer();
  });

  it("falls back to the default intervals when a getter yields a non-positive value", async () => {
    vi.useFakeTimers();
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_QUOTA_INTERVAL_MS).toBe(60_000);
    expect(DEFAULT_ANALYTICS_INTERVAL_MS).toBe(600_000);

    const { calls, source } = fakeSource();
    const service = makeService(source, { analyticsIntervalMs: () => 0 });
    await service.home({ range: "7d" });
    service.addViewer();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.home).toBe(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_ANALYTICS_INTERVAL_MS);
    expect(calls.home).toBe(2);
  });

  it("stops polling and emitting after close()", async () => {
    vi.useFakeTimers();
    const { calls, source } = fakeSource();
    const service = makeService(source, { analyticsIntervalMs: 25 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.home({ range: "7d" });
    service.addViewer();
    await vi.advanceTimersByTimeAsync(30);
    expect(calls.home).toBe(2);

    service.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls.home).toBe(2);
    expect(events).toEqual([]);
  });

  it("polls quota and analytics independently with their own intervals and topics", async () => {
    vi.useFakeTimers();
    let percent = 50;
    let homeTotal = 10;
    const { calls, source } = fakeSource({
      quota: async () => {
        calls.quota += 1;
        return quota(false, percent);
      },
      home: async ({ range }) => {
        calls.home += 1;
        return home(range, { total: homeTotal });
      },
    });
    const service = makeService(source, { quotaIntervalMs: 25, analyticsIntervalMs: 60 });
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.quota();
    await service.home({ range: "7d" });
    expect(calls.quota).toBe(1);
    expect(calls.home).toBe(1);

    percent = 40;
    homeTotal = 20;

    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(30);
    // Only the quota timer fired.
    expect(calls.quota).toBe(2);
    expect(calls.home).toBe(1);
    expect(events.map((event) => event.topic)).toEqual(["quota.changed"]);

    await vi.advanceTimersByTimeAsync(40);
    // The analytics timer fired without another quota cycle at 60ms.
    expect(calls.home).toBe(2);
    expect(events.map((event) => event.topic)).toEqual(["quota.changed", "sessions.changed"]);
    viewer();
  });

  it("starts no analytics work when only quota is loaded", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { calls, source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { quotaIntervalMs: 25, analyticsIntervalMs: 30 });

    await service.quota();
    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(100);
    viewer();

    expect(calls.quota).toBeGreaterThan(1);
    expect(calls.home).toBe(0);
    expect(calls.project).toBe(0);
    expect(calls.session).toBe(0);
    expect(refreshes).toBe(0);
  });

  it("performs one shared analytics refresh per tick across loaded pages", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { calls, source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 50 });

    await service.home({ range: "7d" });
    await service.project({ projectId: "p1", range: "7d" });
    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);

    expect(refreshes).toBe(1);
    expect(calls.home).toBe(2);
    expect(calls.project).toBe(2);
    expect(calls.quota).toBe(0);
    viewer();
  });

  it("keeps the quota poll registration protected from analytics page churn", async () => {
    vi.useFakeTimers();
    const { calls, source } = fakeSource();
    const service = makeService(source, { quotaIntervalMs: 50, analyticsIntervalMs: 50 });
    await service.quota();
    for (let index = 0; index < MAX_TRACKED_PAGES + 3; index += 1) {
      await service.project({ projectId: `p${index}`, range: "7d" });
    }
    expect(calls.quota).toBe(1);

    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(60);
    // The independent quota registration survived the analytics LRU churn and
    // is still polled alongside the bounded analytics set.
    expect(calls.quota).toBe(2);
    expect(calls.project).toBeGreaterThan(0);
    viewer();
  });

  it("skips analytics refresh on the quota view scope and resumes on analytics", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { calls, source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { quotaIntervalMs: 25, analyticsIntervalMs: 25 });
    await service.home({ range: "7d" });
    await service.quota();
    const viewer = service.addViewer();

    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(1);
    expect(calls.home).toBe(2);

    // Visited-once analytics is not an active interest while Quota is shown.
    service.setViewScope("quota");
    const quotaCallsAfterSwitch = calls.quota;
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(1);
    expect(calls.home).toBe(2);
    expect(calls.quota).toBeGreaterThan(quotaCallsAfterSwitch);

    service.setViewScope("analytics");
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(2);
    expect(calls.home).toBe(3);
    viewer();
  });

  it("lets an explicit view signal outrank read inference and resets it per viewer session", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { calls, source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 25 });

    await service.home({ range: "7d" });
    let viewer = service.addViewer();
    service.setViewScope("quota");
    service.setViewScope("analytics", "request");
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(0);
    expect(calls.home).toBe(1);
    viewer();

    // The signal is viewer-scoped: a reconnect is back to the default scope.
    viewer = service.addViewer();
    await service.home({ range: "7d" }); // reconnect reload: calls.home 2
    await vi.advanceTimersByTimeAsync(30); // tick re-derives: calls.home 3
    expect(refreshes).toBe(1);
    expect(calls.home).toBe(3);
    viewer();
  });

  it("stops analytics refresh after the last viewer disconnects", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 25 });
    await service.home({ range: "7d" });
    const viewer = service.addViewer();
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(1);

    viewer();
    await vi.advanceTimersByTimeAsync(120);
    expect(refreshes).toBe(1);
  });

  it("sends an explicit refresh through a cached quota snapshot", async () => {
    const reads: unknown[] = [];
    const { source } = fakeSource({
      quota: async (input?: { refresh?: boolean }) => {
        reads.push(input);
        return quota();
      },
    });
    const service = makeService(source);
    await service.quota();
    await service.quota({ refresh: true });
    expect(reads).toEqual([undefined, { refresh: true }]);
  });

  it("serializes a forced retry behind an in-flight quota poll and keeps the refreshed cache", async () => {
    vi.useFakeTimers();
    let finishPoll!: (value: QuotaSnapshot) => void;
    const calls: boolean[] = [];
    const { source } = fakeSource({
      quota: (input?: { refresh?: boolean }) => {
        calls.push(input?.refresh === true);
        if (calls.length === 2) {
          return new Promise((resolve) => {
            finishPoll = resolve;
          });
        }
        return Promise.resolve({ ...quota(), generatedAtMs: calls.length });
      },
    });
    const service = makeService(source, { quotaIntervalMs: 50 });
    const viewer = service.addViewer();
    await service.quota();
    await vi.advanceTimersByTimeAsync(50);
    const retry = service.quota({ refresh: true });
    await Promise.resolve();
    expect(calls).toEqual([false, false]);
    finishPoll({ ...quota(), generatedAtMs: 2 });
    const refreshed = await retry;
    expect(calls).toEqual([false, false, true]);
    expect(refreshed.generatedAtMs).toBe(3);
    expect((await service.quota()).generatedAtMs).toBe(3);
    viewer();
  });

  it("skips poll ticks during retry and exposes a failed refresh as stale without events", async () => {
    vi.useFakeTimers();
    let rejectRefresh!: (reason: Error) => void;
    let calls = 0;
    let failed = false;
    const { source } = fakeSource({
      quota: (input?: { refresh?: boolean }) => {
        calls++;
        if (input?.refresh) {
          return new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          });
        }
        return failed ? Promise.reject(new Error("provider failed")) : Promise.resolve(quota());
      },
    });
    const service = makeService(source, { quotaIntervalMs: 50 });
    const viewer = service.addViewer();
    await service.quota();
    const retry = service.quota({ refresh: true });
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toBe(2);
    failed = true;
    rejectRefresh(new Error("provider failed"));
    expect((await retry).stale).toBe(true);
    expect((await service.quota()).stale).toBe(true);
    viewer();
  });

  it("coalesces concurrent manual quota refreshes", async () => {
    let complete!: (value: QuotaSnapshot) => void;
    const reads: unknown[] = [];
    const { source } = fakeSource({
      quota: async (input?: { refresh?: boolean }) => {
        reads.push(input);
        return input?.refresh
          ? new Promise((resolve) => {
              complete = resolve;
            })
          : quota();
      },
    });
    const service = makeService(source);
    await service.quota();
    const first = service.quota({ refresh: true });
    const second = service.quota({ refresh: true });
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    complete(quota());
    await Promise.all([first, second]);
    expect(reads).toEqual([undefined, { refresh: true }]);
  });

  it("restores ordinary polling after an initial forced refresh throws", async () => {
    vi.useFakeTimers();
    const calls: unknown[] = [];
    const { source } = fakeSource({
      quota: async (input?: { refresh?: boolean }) => {
        calls.push(input);
        if (input?.refresh) throw new Error("refresh failed");
        return quota();
      },
    });
    const service = makeService(source, { quotaIntervalMs: 50 });
    const viewer = service.addViewer();
    await expect(service.quota({ refresh: true })).rejects.toThrow("refresh failed");
    await vi.advanceTimersByTimeAsync(60);
    expect(calls).toEqual([{ refresh: true }, undefined]);
    viewer();
  });

  it("serves a stale quota snapshot on ordinary reads until the next poll", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { source } = fakeSource({
      quota: async () => {
        calls++;
        return { ...quota(), stale: true };
      },
    });
    const service = makeService(source, { quotaIntervalMs: 50 });
    const viewer = service.addViewer();
    expect((await service.quota()).stale).toBe(true);
    expect((await service.quota()).stale).toBe(true);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(60);
    expect(calls).toBe(2);
    viewer();
  });

  it("serves the last good quota snapshot as stale when a whole cycle fails", async () => {
    let failing = false;
    const { source } = fakeSource({
      quota: async () => {
        if (failing) throw new Error("quota cycle failed");
        return quota();
      },
    });
    const service = makeService(source);

    const fresh = await service.quota();
    expect(fresh.stale).toBe(false);
    expect(fresh.providers.cards).toHaveLength(1);

    failing = true;
    service.notifySettingsChanged();
    const stale = await service.quota();
    expect(stale.stale).toBe(true);
    expect(stale.providers.cards).toHaveLength(1);
  });

  it("aggregates concurrent viewer scopes and keeps analytics active while one viewer needs it", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { calls, source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 25 });
    await service.home({ range: "7d" });

    const quotaViewer = service.addScopedViewer("quota");
    const analyticsViewer = service.addScopedViewer("analytics");
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(1);
    expect(calls.home).toBe(2);

    // One viewer leaving must not suppress the remaining analytics viewer's
    // refresh, and the quota viewer alone then suppresses it.
    quotaViewer.release();
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(2);
    expect(calls.home).toBe(3);

    analyticsViewer.release();
    await vi.advanceTimersByTimeAsync(90);
    expect(refreshes).toBe(2);

    // A reconnect registers the page again; a quota-only viewer starts the
    // poller but still performs no analytics refresh.
    await service.home({ range: "7d" });
    const quotaOnly = service.addScopedViewer("quota");
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(2);
    expect(calls.home).toBe(4);
    quotaOnly.release();
  });

  it("lets an analytics scoped viewer outrank a legacy quota signal", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { analyticsIntervalMs: 25 });
    await service.home({ range: "7d" });

    const webViewer = service.addViewer();
    service.setViewScope("quota");
    const nativeViewer = service.addScopedViewer("analytics");
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(1);

    nativeViewer.release();
    await vi.advanceTimersByTimeAsync(30);
    expect(refreshes).toBe(1);

    webViewer();
  });

  it("keeps the host quota monitor alone without analytics work", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { calls, source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { quotaIntervalMs: 25, analyticsIntervalMs: 25 });
    const monitor = service.addScopedViewer("quota");
    await service.quota();
    await vi.advanceTimersByTimeAsync(90);

    expect(calls.quota).toBeGreaterThan(1);
    expect(calls.home + calls.project + calls.session).toBe(0);
    expect(refreshes).toBe(0);

    monitor.release();
    service.close();
  });

  it("retains global analytics pages across a 2 to 1 to 2 window transition", async () => {
    vi.useFakeTimers();
    let refreshes = 0;
    const { calls, source } = fakeSource({
      refreshAnalytics: async () => {
        refreshes += 1;
      },
    });
    const service = makeService(source, { quotaIntervalMs: 25, analyticsIntervalMs: 25 });
    const monitor = service.addScopedViewer("quota");
    await service.quota();
    const analytics = service.addScopedViewer("analytics");
    const quotaWindow = service.addScopedViewer("quota");
    await service.home({ range: "7d" });
    await vi.advanceTimersByTimeAsync(30);
    expect(calls.home).toBe(2);
    const activeRefreshes = refreshes;

    // Closing the concurrent quota window leaves analytics polling untouched.
    quotaWindow.release();
    await vi.advanceTimersByTimeAsync(30);
    expect(calls.home).toBeGreaterThan(2);
    expect(refreshes).toBeGreaterThan(activeRefreshes);

    // Closing the analytics window leaves only the host monitor. The global
    // page stops being polled but stays cached and fresh: a direct read is
    // served without a source call (no dirty, no compute clearing).
    analytics.release();
    const closedHome = calls.home;
    const closedRefreshes = refreshes;
    await vi.advanceTimersByTimeAsync(90);
    expect(calls.home).toBe(closedHome);
    expect(refreshes).toBe(closedRefreshes);
    const retained = await service.home({ range: "7d" });
    expect(retained.stale).toBe(false);
    expect(calls.home).toBe(closedHome);

    // Reopening on analytics resumes polling for the same global page without a
    // refetch on attach.
    const reopened = service.addScopedViewer("analytics");
    expect(calls.home).toBe(closedHome);
    await vi.advanceTimersByTimeAsync(30);
    expect(calls.home).toBeGreaterThan(closedHome);
    expect(refreshes).toBeGreaterThan(closedRefreshes);

    reopened.release();
    monitor.release();
    service.close();
  });
});

describe("GUI snapshot service stale-while-revalidate", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("serves a provisional response and publishes one exact replacement", async () => {
    const gate = deferred<HomeSnapshot>();
    const homeSource = vi.fn(async ({ range, exact }: { range: RangeKey; exact?: boolean }) =>
      exact
        ? gate.promise
        : { ...home(range, { total: 10 }), stale: true, provisional: true as const },
    );
    const { source } = fakeSource({ home: homeSource });
    const service = makeService(source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    const initial = await service.home({ range: "7d" });
    expect(initial).toMatchObject({ stale: true, provisional: true });
    await vi.waitFor(() => expect(homeSource).toHaveBeenCalledTimes(2));
    expect(homeSource).toHaveBeenNthCalledWith(2, { range: "7d", exact: true, background: true });
    expect((await service.home({ range: "7d" })).stale).toBe(true);
    gate.resolve(home("7d", { total: 25 }));
    await vi.waitFor(() =>
      expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]),
    );
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(25);
    service.close();
  });

  it("announces an exact replacement whose numbers equal the provisional paint", async () => {
    const gate = deferred<HomeSnapshot>();
    const homeSource = vi.fn(async ({ range, exact }: { range: RangeKey; exact?: boolean }) =>
      exact
        ? gate.promise
        : { ...home(range, { total: 10 }), stale: true, provisional: true as const },
    );
    const { source } = fakeSource({ home: homeSource });
    const service = makeService(source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    await service.home({ range: "7d" });
    await vi.waitFor(() => expect(homeSource).toHaveBeenCalledTimes(2));
    gate.resolve(home("7d", { total: 10 }));
    await vi.waitFor(() =>
      expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]),
    );
    // The marker is gone and the equal exact payload is now the served one.
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(10);
    expect(await service.home({ range: "7d" })).not.toHaveProperty("provisional");
    service.close();
  });

  it("surfaces a terminal exact failure on the provisional payload and retries exactly", async () => {
    const exact = vi
      .fn<() => Promise<HomeSnapshot>>()
      .mockRejectedValueOnce(new Error("worker stopped"))
      .mockResolvedValue(home("7d", { total: 40 }));
    const { source } = fakeSource({
      home: async ({ range, exact: isExact }: { range: RangeKey; exact?: boolean }) =>
        isExact
          ? exact()
          : { ...home(range, { total: 10 }), stale: true, provisional: true as const },
    });
    const service = makeService(source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    expect(await service.home({ range: "7d" })).toMatchObject({ provisional: true });

    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    const failed = await service.home({ range: "7d" });
    expect(failed.exactError).toBeDefined();
    expect(failed.provisional).toBe(true);
    expect(failed.usage.totals.total).toBe(10);
    expect(events.map((event) => event.topic)).toContain("sessions.changed");

    // A manual exact retry forces a fresh compute even while the failed marker
    // is still a cache hit, then clears the marker.
    const retried = await service.home({ range: "7d", exact: true });
    expect(retried).not.toHaveProperty("exactError");
    expect(retried.usage.totals.total).toBe(40);
    expect(exact).toHaveBeenCalledTimes(2);
    service.close();
  });

  it("joins a just-settled failed read instead of starting a second compute", async () => {
    vi.useFakeTimers();
    const homeSource = vi
      .fn<() => Promise<HomeSnapshot>>()
      .mockRejectedValue(new Error("worker died"));
    const { source } = fakeSource({ home: homeSource });
    const service = makeService(source);
    await expect(service.home({ range: "7d" })).rejects.toThrow("worker died");
    // The host's final probe lands in the same tick: join the terminal outcome.
    await expect(service.home({ range: "7d" })).rejects.toThrow("worker died");
    expect(homeSource).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_001);
    await expect(service.home({ range: "7d" })).rejects.toThrow("worker died");
    expect(homeSource).toHaveBeenCalledTimes(2);
    service.close();
    vi.useRealTimers();
  });

  it("serves a just-settled successful read from its cache", async () => {
    const homeSource = vi.fn(async ({ range }: { range: RangeKey }) => home(range, { total: 12 }));
    const { source } = fakeSource({ home: homeSource });
    const service = makeService(source);
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(12);
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(12);
    expect(homeSource).toHaveBeenCalledTimes(1);
    service.close();
  });

  it("passes background priority to the analytics source", async () => {
    const homeSource = vi.fn(async ({ range }: { range: RangeKey }) => home(range));
    const { source } = fakeSource({ home: homeSource });
    const service = makeService(source);
    await service.home({ range: "30d", background: true });
    expect(homeSource).toHaveBeenCalledWith({ range: "30d", background: true });
    service.close();
  });

  /** Home source whose later calls park behind a busy worker until released. */
  function busyWorkerSource() {
    const parked: Array<ReturnType<typeof deferred<HomeSnapshot>>> = [];
    let busy = false;
    let calls = 0;
    const { source } = fakeSource({
      home: async ({ range }) => {
        calls += 1;
        if (!busy) return home(range, { total: 10 });
        const gate = deferred<HomeSnapshot>();
        parked.push(gate);
        return gate.promise;
      },
    });
    return {
      source,
      parked,
      setBusy: (value: boolean) => {
        busy = value;
      },
      calls: () => calls,
    };
  }

  /** A service with a loaded 7d DTO, then a busy worker and an invalidated cache. */
  async function staleWithBusyWorker() {
    vi.useFakeTimers();
    const worker = busyWorkerSource();
    const service = makeService(worker.source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    await service.home({ range: "7d" });
    worker.setBusy(true);
    service.notifySettingsChanged();
    events.length = 0;
    return { worker, service, events };
  }

  it("serves the stale cached DTO immediately while the worker refresh is in flight", async () => {
    const { worker, service, events } = await staleWithBusyWorker();
    const first = service.home({ range: "7d" });
    await vi.advanceTimersByTimeAsync(0);
    let firstSettled = false;
    void first.then(() => {
      firstSettled = true;
    });
    await Promise.resolve();
    expect(firstSettled).toBe(true);
    expect(await first).toMatchObject({ stale: true, usage: { totals: { total: 10 } } });

    // A second request joins the same in-flight refresh and also returns immediately.
    const second = service.home({ range: "7d" });
    expect((await second).stale).toBe(true);
    // Both callers joined one in-flight refresh.
    expect(worker.calls()).toBe(2);

    // The refresh lands later, replaces the stale DTO and tells clients once.
    worker.parked[0]!.resolve(home("7d", { total: 25 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(events.map((event) => event.topic)).toEqual(["sessions.changed"]);
    const fresh = await service.home({ range: "7d" });
    expect(fresh.stale).toBe(false);
    expect(fresh.usage.totals.total).toBe(25);
    service.close();
    vi.useRealTimers();
  });

  it("emits nothing when the refresh lands with unchanged content", async () => {
    const { worker, service, events } = await staleWithBusyWorker();
    const first = service.home({ range: "7d" });
    await first;
    worker.parked[0]!.resolve(home("7d", { total: 10 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    service.close();
    vi.useRealTimers();
  });

  it("lets a range without a cached DTO simply await its compute", async () => {
    vi.useFakeTimers();
    const worker = busyWorkerSource();
    const service = makeService(worker.source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    worker.setBusy(true);

    let settled = false;
    const pending = service.home({ range: "30d" }).then((value) => {
      settled = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(settled).toBe(false);
    expect(worker.calls()).toBe(1);

    worker.parked[0]!.resolve(home("30d", { total: 7 }));
    expect((await pending).usage.totals.total).toBe(7);
    expect(events).toEqual([]);
    service.close();
    vi.useRealTimers();
  });

  it("keeps the stale DTO and emits no event when the in-flight refresh fails", async () => {
    const { worker, service, events } = await staleWithBusyWorker();
    const first = service.home({ range: "7d" });
    expect((await first).stale).toBe(true);

    worker.parked[0]!.reject(new Error("refresh failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([]);
    const after = service.home({ range: "7d" });
    const kept = await after;
    expect(kept.stale).toBe(true);
    expect(kept.usage.totals.total).toBe(10);
    service.close();
    vi.useRealTimers();
  });
});

describe("a credential event", () => {
  function quotaService() {
    const quota = vi.fn<NonNullable<SnapshotSource["quota"]>>(async () => ({
      generatedAtMs: NOW,
      stale: false,
      providers: { polledAtMs: NOW, cards: [] },
    }));
    // SAFETY: these tests read quota only.
    const source = { quota } as never;
    const service = createSnapshotService({ source, logger: quiet() });
    return { quota, service };
  }

  it("only marks quota stale while nobody is viewing", async () => {
    const { quota, service } = quotaService();
    await service.quota();
    service.credentialsChanged();
    await Promise.resolve();
    expect(quota).toHaveBeenCalledTimes(1);
    await service.quota();
    expect(quota).toHaveBeenCalledTimes(2);
    service.close();
  });

  it("forces one refresh while somebody is viewing", async () => {
    const { quota, service } = quotaService();
    const release = service.addViewer();
    await service.quota();
    service.credentialsChanged();
    service.credentialsChanged();
    await vi.waitFor(() => expect(quota).toHaveBeenLastCalledWith({ refresh: true }));
    expect(quota).toHaveBeenCalledTimes(2);
    release();
    service.close();
  });
});

describe("the forced analytics sync", () => {
  /** A sync the test ends by hand. */
  function heldSync() {
    let end: (error?: Error) => void = () => {};
    const refreshAnalytics = vi.fn(
      (_range?: RangeKey) =>
        new Promise<void>((resolve, reject) => {
          end = (error) => (error ? reject(error) : resolve());
        }),
    );
    return { refreshAnalytics, end: (error?: Error) => end(error) };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("answers while the sync runs, and runs one for two callers", async () => {
    const held = heldSync();
    const service = makeService(fakeSource({ refreshAnalytics: held.refreshAnalytics }).source);

    expect(await service.analyticsRefresh({})).toEqual({ state: "idle" });
    expect(await service.analyticsRefresh({ range: "30d" })).toEqual({ state: "running" });
    expect(await service.analyticsRefresh({ range: "7d", manual: true })).toEqual({
      state: "running",
    });
    expect(held.refreshAnalytics).toHaveBeenCalledExactlyOnceWith("30d");

    held.end();
    await settled();

    expect(await service.analyticsRefresh({})).toEqual({ state: "done" });
    service.close();
  });

  it("computes loaded pages again after the sync, and tells other windows", async () => {
    const held = heldSync();
    let synced = false;
    let release: () => void = () => {};
    let holdNext = false;
    const service = makeService(
      fakeSource({
        refreshAnalytics: held.refreshAnalytics,
        home: async ({ range }) => {
          const total = synced ? 2 : 1;
          if (holdNext) {
            holdNext = false;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return home(range, { total });
        },
      }).source,
    );
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));
    expect((await service.home({ range: "30d" })).usage.totals.total).toBe(1);

    await service.analyticsRefresh({ range: "30d" });
    // A read computed before the sync ended must not come back afterwards.
    holdNext = true;
    void service.home({ range: "7d" });
    synced = true;
    held.end();
    await settled();
    release();
    await settled();

    expect((await service.home({ range: "30d" })).usage.totals.total).toBe(2);
    expect((await service.home({ range: "7d" })).usage.totals.total).toBe(2);
    expect(events.filter((event) => event.topic === "sessions.changed")).not.toHaveLength(0);
    service.close();
  });

  it("falls back to last-known data when the read after the sync fails", async () => {
    const held = heldSync();
    let broken = false;
    const service = makeService(
      fakeSource({
        refreshAnalytics: held.refreshAnalytics,
        home: async ({ range }) => {
          if (broken) throw new Error("source is locked");
          return home(range, { total: 7 });
        },
      }).source,
    );
    await service.home({ range: "30d" });
    await service.analyticsRefresh({ range: "30d" });
    held.end();
    await settled();
    broken = true;

    const after = await service.home({ range: "30d" });

    expect(after.usage.totals.total).toBe(7);
    expect(after.stale).toBe(true);
    service.close();
  });

  it("repeats a failed sync only when a person asks", async () => {
    const refreshAnalytics = vi.fn(async () => {
      throw new Error("source is locked");
    });
    const service = makeService(fakeSource({ refreshAnalytics }).source);
    const events: DashboardEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.analyticsRefresh({ range: "30d" });
    await settled();
    expect(await service.analyticsRefresh({})).toEqual({ state: "failed" });
    expect(await service.analyticsRefresh({ range: "30d" })).toEqual({ state: "failed" });
    expect(refreshAnalytics).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);

    expect(await service.analyticsRefresh({ range: "30d", manual: true })).toEqual({
      state: "running",
    });
    expect(refreshAnalytics).toHaveBeenCalledTimes(2);
    service.close();
  });

  it("does not call it done when the source cannot sync", async () => {
    const service = makeService(fakeSource().source);

    await service.analyticsRefresh({ range: "30d", manual: true });
    await settled();

    expect(await service.analyticsRefresh({})).toEqual({ state: "failed" });
    service.close();
  });
});
