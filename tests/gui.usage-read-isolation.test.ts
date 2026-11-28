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
import { createDashboardReadSource } from "../src/gui/sources.js";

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
});
