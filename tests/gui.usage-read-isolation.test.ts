/**
 * Opening Usage must never start or wait for the analytics worker.
 *
 * v1.4.0 shipped a Usage snapshot that joined analytics activity (model
 * attribution). On a real 7.6 GB OpenCode database the worker's cold index scan
 * outlived the 60 s host RPC timeout, so the read timed out and the client
 * re-joined. Attribution is deferred to v1.5.0 (D7.2), so the read is quota
 * history only.
 *
 * This test pins the wiring, not just the builder: the analytics service factory
 * never settles, so any read that awaited it fails the deadline.
 *
 * Recorded tokens and API-equivalent cost are served by a second read (D13).
 * That read is allowed to start the worker; the chart read is not, and neither
 * read carries the other's work.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { isUsageSnapshot } from "../src/contracts/dto-guards.js";
import {
  USAGE_RANGE_KEYS,
  type UsageRangeKey,
  type UsageSnapshot,
} from "../src/contracts/usage.js";
import type { UsageActivityQuery } from "../src/contracts/usage-activity.js";
import { createDashboardReadSource } from "../src/gui/sources.js";
import { openUsageStore } from "../src/lib/usage-store.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A read that never settles proves the wait happened; the deadline reports it. */
async function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not resolve`)), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("usage read isolation from analytics", () => {
  it("resolves every range without creating or awaiting the analytics service", async () => {
    const root = await mkdtemp(join(tmpdir(), "ocq-usage-isolation-"));
    roots.push(root);
    let analyticsCreations = 0;
    const source = createDashboardReadSource({
      client: {} as never,
      workspaceRoot: root,
      usageStorePath: join(root, "absent-usage-history.sqlite"),
      createAnalyticsService: () => {
        analyticsCreations += 1;
        return new Promise<never>(() => {});
      },
    });
    // `usage` is optional on the read surface; it is present in production.
    const usage = source.usage as (query: { range: UsageRangeKey }) => Promise<UsageSnapshot>;
    expect(usage).toBeTypeOf("function");

    const snapshots: UsageSnapshot[] = [];
    for (const range of USAGE_RANGE_KEYS) {
      const snapshot = await withDeadline(usage({ range }), `usage(${range})`);
      expect(isUsageSnapshot(snapshot)).toBe(true);
      expect(snapshot.range).toBe(range);
      // Deferred attribution is not a failed read.
      expect(snapshot.activityUnavailable).toBeUndefined();
      expect(snapshot.models).toEqual([]);
      snapshots.push(snapshot);
    }

    expect(snapshots).toHaveLength(USAGE_RANGE_KEYS.length);
    expect(analyticsCreations).toBe(0);
    // The host-only activity read stays part of the source contract; only the
    // Usage snapshot stops using it.
    expect(source.activity).toBeTypeOf("function");
    await source.close?.();
  });

  it("serves the enrichment from its own read, which is the only one that starts analytics", async () => {
    const root = await mkdtemp(join(tmpdir(), "ocq-usage-isolation-"));
    roots.push(root);
    // One stored account, so the enrichment has something to scope and asks the
    // worker; the chart read must still answer without it.
    const storePath = join(root, "usage-history.sqlite");
    const store = await openUsageStore(storePath);
    const nowMs = Date.now();
    try {
      store.recordCycle({
        collectorRunId: "run-1",
        collectorSessionId: "session-1",
        intervalMs: 60_000,
        observedCards: [{ cardId: "anthropic:aaaaaa", providerId: "anthropic", atMs: nowMs }],
        providerIds: ["anthropic"],
        samples: [
          {
            series: {
              rowId: "anthropic:aaaaaa#window:five_hour|quota:percent",
              cardId: "anthropic:aaaaaa",
              rowKey: "window:five_hour|quota:percent",
              providerId: "anthropic",
              providerLabel: "Anthropic",
              label: "5h",
              metricJson: JSON.stringify({ kind: "window", window: "five_hour" }),
              measurement: "provider-observed",
              source: "opencode-poll",
            },
            remainingPercent: 70,
            measuredAtMs: nowMs,
          },
        ],
        interruptions: [],
        nowMs,
      });
    } finally {
      store.close();
    }
    let analyticsCreations = 0;
    const activityQueries: UsageActivityQuery[] = [];
    const source = createDashboardReadSource({
      client: {} as never,
      workspaceRoot: root,
      usageStorePath: storePath,
      createAnalyticsService: () => {
        analyticsCreations += 1;
        return {
          home: async () => {
            throw new Error("unused");
          },
          project: async () => {
            throw new Error("unused");
          },
          session: async () => {
            throw new Error("unused");
          },
          groups: async () => {
            throw new Error("unused");
          },
          activity: async (query: UsageActivityQuery) => {
            activityQueries.push(query);
            return {
              intervals: query.intervals.map((interval) => ({
                startMs: interval.startMs,
                endMs: interval.endMs,
                entries: [],
                incomplete: false,
                unpricedTokens: 0,
                unknownTokens: 0,
              })),
              coverage: { complete: true, stale: false },
            };
          },
          refresh: async () => {},
          subscribe: () => () => {},
          close: async () => {},
        } as never;
      },
    });

    const usage = source.usage as (query: { range: UsageRangeKey }) => Promise<UsageSnapshot>;
    const usageActivity = source.usageActivity as (query: { range: UsageRangeKey }) => Promise<{
      range: UsageRangeKey;
      accounts: unknown[];
      importedActivity: unknown[];
    }>;
    expect(usageActivity).toBeTypeOf("function");

    // The chart read never creates the analytics service, whichever comes first.
    await withDeadline(usage({ range: "24h" }), "usage(24h)");
    expect(analyticsCreations).toBe(0);

    const enrichment = await withDeadline(usageActivity({ range: "24h" }), "usageActivity(24h)");
    expect(enrichment.range).toBe("24h");
    expect(analyticsCreations).toBe(1);
    // The scoped account asks the worker once for its segments.
    expect(activityQueries).toHaveLength(1);
    expect(activityQueries[0]?.providerIds).toEqual(["anthropic"]);

    // Still no analytics creation from a second chart read.
    await withDeadline(usage({ range: "7d" }), "usage(7d)");
    expect(analyticsCreations).toBe(1);
    await source.close?.();
  });
});
