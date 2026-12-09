import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendDeltaRows,
  createSyntheticDatabase,
  DAY_MS,
  openDatabase,
} from "../scripts/analytics-benchmark-fixtures.mjs";
import {
  assertSanitized,
  BenchError,
  HTTP_OUTAGE_CONSECUTIVE_FAILURES,
  httpLivenessHeld,
  longestFailureStreak,
  safeErrorCode,
  summarizeProbes,
} from "../scripts/analytics-benchmark-harness.mjs";
import {
  openRealSourceReadOnly,
  resolveRealSource,
  selectRealSource,
} from "../scripts/analytics-benchmark-real.mjs";

const ANCHOR_MS = Date.parse("2026-10-20T12:00:00.000Z");
const SMALL_DENSE = { sessions: 60, rows: 6_000 };
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The model benchmark child measures ~0.55–3.0 s locally on the 16/32-row
// semantic fixtures. These bounds replace the previous 120 s defaults while
// leaving CI headroom for a cold pricing snapshot.
const MODEL_BENCHMARK_CHILD_TIMEOUT_MS = 20_000;
const MODEL_BENCHMARK_TEST_TIMEOUT_MS = 30_000;
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ocq-analytics-benchmark-test-"));
  roots.push(root);
  return root;
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function smallSynthetic(root: string) {
  return createSyntheticDatabase({
    profileName: "dense-30d",
    root,
    anchorMs: ANCHOR_MS,
    overrides: SMALL_DENSE,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("analytics benchmark deterministic synthetic fixtures", () => {
  it("generates the heavy history profile using its configured long span", async () => {
    const fixture = await createSyntheticDatabase({
      profileName: "heavy-history",
      root: tempRoot(),
      anchorMs: ANCHOR_MS,
      overrides: { sessions: 60, rows: 6_000 },
    });
    expect(fixture.synthetic.sessions).toBe(60);
    expect(fixture.synthetic.rows).toBe(6_000);
    expect(fixture.synthetic.spanDays).toBeGreaterThan(180);
  });

  it("produces the same fixed-seed shape and anonymous selection", async () => {
    const first = await smallSynthetic(tempRoot());
    const second = await smallSynthetic(tempRoot());

    expect(first.synthetic).toEqual(second.synthetic);
    expect(first.selection.summary).toEqual(second.selection.summary);
    expect(first.synthetic.seed).toBe(0x0d3e5e1);
    expect(first.synthetic.sessions).toBe(60);
    expect(first.synthetic.rows).toBe(6_000);
  });
});

describe("analytics benchmark delta timestamp semantics", () => {
  it("keeps current physical updates independent of two-day completion history", async () => {
    const root = tempRoot();
    const fixture = await smallSynthetic(root);
    const writeAt = ANCHOR_MS + 7_000;
    await appendDeltaRows({
      dbPath: fixture.dbPath,
      targetSessionId: fixture.selection.internal.deltaTargetSessionId,
      scenario: "twoDay",
      anchorMs: ANCHOR_MS,
      updatedAtMs: writeAt,
    });

    const db = await openDatabase(fixture.dbPath, { readOnly: true });
    try {
      const rows = db.all(
        'SELECT time_created, time_updated, data FROM "session_message" WHERE id LIKE ?',
        ["msg_bench_delta_twoDay_%"],
      );
      expect(rows).toHaveLength(400);
      expect(new Set(rows.map((row) => row.time_updated))).toEqual(new Set([writeAt]));
      const completions = rows.map((row) => JSON.parse(row.data).time.completed);
      expect(Math.min(...completions)).toBe(ANCHOR_MS - 2 * DAY_MS);
      expect(Math.max(...completions)).toBe(ANCHOR_MS);
      expect(Math.max(...completions) - Math.min(...completions)).toBe(2 * DAY_MS);
    } finally {
      db.close();
    }
  });

  it("distributes cold-resume source updates inside the aged-cursor window", async () => {
    const root = tempRoot();
    const fixture = await smallSynthetic(root);
    const agedCursorAt = ANCHOR_MS - 5 * DAY_MS;
    const updateSince = agedCursorAt + 1;
    const updateUntil = ANCHOR_MS + 7_000;
    await appendDeltaRows({
      dbPath: fixture.dbPath,
      targetSessionId: fixture.selection.internal.deltaTargetSessionId,
      scenario: "coldResume",
      anchorMs: ANCHOR_MS,
      updatedSinceMs: updateSince,
      updatedUntilMs: updateUntil,
    });

    const db = await openDatabase(fixture.dbPath, { readOnly: true });
    try {
      const rows = db.all('SELECT time_updated, data FROM "session_message" WHERE id LIKE ?', [
        "msg_bench_delta_coldResume_%",
      ]);
      expect(rows).toHaveLength(400);
      const updates = rows.map((row) => row.time_updated).sort((a, b) => a - b);
      expect(updates[0]).toBe(updateSince);
      expect(updates.at(-1)).toBe(updateUntil);
      expect(new Set(updates).size).toBe(400);
      expect(updates.every((value) => value > agedCursorAt)).toBe(true);
      expect(updates.every((value) => value >= updateSince && value <= updateUntil)).toBe(true);

      const completions = rows
        .map((row) => JSON.parse(row.data).time.completed)
        .sort((a, b) => a - b);
      expect(completions[0]).toBe(ANCHOR_MS - 2 * DAY_MS);
      expect(completions.at(-1)).toBe(ANCHOR_MS);
      expect(completions.at(-1) - completions[0]).toBe(2 * DAY_MS);
    } finally {
      db.close();
    }
  });
});

describe("analytics benchmark privacy and error boundaries", () => {
  it("rejects identifiers and private paths before output", () => {
    expect(() => assertSanitized({ counts: { sessions: 1 } })).not.toThrow();
    expect(() => assertSanitized({ id: "ses_bench_private" })).toThrowError(BenchError);
    expect(() => assertSanitized({ path: "C:\\synthetic\\private\\opencode.db" })).toThrowError(
      BenchError,
    );
  });

  it("reduces unknown errors and missing sources to fixed codes without leaking text", () => {
    expect(safeErrorCode(new BenchError("timeout"))).toBe("timeout");
    expect(safeErrorCode(new Error("C:\\synthetic\\private\\opencode.db failed"))).toBe(
      "internal-error",
    );

    const root = tempRoot();
    try {
      resolveRealSource(() => join(root, "missing.db"));
      expect.unreachable("missing source should fail");
    } catch (error) {
      expect(safeErrorCode(error)).toBe("real-source-missing");
    }
  });
});

describe("analytics benchmark HTTP liveness streaks", () => {
  /** A probe that got a 200 and recorded its latency. */
  const live = (latencyMs: number) => latencyMs;
  /** A probe that recorded a transport error or a non-200 response. */
  const missed = Number.NaN;

  it("passes an isolated failed probe among live samples", () => {
    const summary = summarizeProbes([live(1.2), live(0.8), missed, live(3.4), live(2.1)]);
    expect(summary.failures).toBe(1);
    expect(summary.maxConsecutiveFailures).toBe(1);
    expect(httpLivenessHeld([summary])).toBe(true);
  });

  it("fails three consecutive failed probes on one endpoint", () => {
    const summary = summarizeProbes([live(1.2), missed, missed, missed, live(2.1)]);
    expect(summary.failures).toBe(3);
    expect(summary.maxConsecutiveFailures).toBe(HTTP_OUTAGE_CONSECUTIVE_FAILURES);
    expect(httpLivenessHeld([summary])).toBe(false);
  });

  it("resets the streak on a live probe, so split failures pass", () => {
    const summary = summarizeProbes([missed, missed, live(1.1), missed, missed, live(0.9), missed]);
    expect(summary.failures).toBe(5);
    expect(summary.maxConsecutiveFailures).toBe(2);
    expect(httpLivenessHeld([summary, summarizeProbes([missed, missed])])).toBe(true);
  });

  it("fails the endpoint when only one measured phase had an outage run", () => {
    const steady = summarizeProbes([live(1), live(1)]);
    const outage = summarizeProbes([missed, missed, missed]);
    expect(httpLivenessHeld([steady, outage])).toBe(false);
    expect(httpLivenessHeld([outage, steady])).toBe(false);
  });

  it("treats an empty probe series as no failure run", () => {
    expect(longestFailureStreak([])).toBe(0);
    expect(httpLivenessHeld([summarizeProbes([])])).toBe(true);
  });
});

describe("analytics benchmark real-source read-only isolation", () => {
  it("verifies query_only, rejects writes, and leaves a disposable source hash unchanged", async () => {
    const root = tempRoot();
    const fixture = await smallSynthetic(root);
    const beforeHash = hashFile(fixture.dbPath);

    const opened = await openRealSourceReadOnly(fixture.dbPath);
    try {
      expect(opened.queryOnly).toBe(true);
      expect(() => opened.conn.get('CREATE TABLE "benchmark_write_probe" (id INTEGER)')).toThrow();
    } finally {
      opened.conn.close();
    }

    const selected = await selectRealSource(fixture.dbPath, ANCHOR_MS);
    expect(selected.access).toEqual({ mode: "read-only", queryOnly: true });
    expect(selected.counts.sessions).toBeGreaterThan(0);
    expect(() =>
      assertSanitized({
        counts: selected.counts,
        selected: selected.selection.summary,
      }),
    ).not.toThrow();

    expect(hashFile(fixture.dbPath)).toBe(beforeHash);
  });
});

// Canonical `pnpm verify` builds first; source-only test runs may lack the model build.
describe.skipIf(!existsSync(join(REPO_ROOT, "dist/gui/analytics-model.js")))(
  "analytics model grouped-read benchmark",
  () => {
    it(
      "compares warmed Home and grouped reads with bounded series buckets and no DB reads",
      () => {
        const child = spawnSync(
          process.execPath,
          [
            join(REPO_ROOT, "scripts/benchmark-analytics-model.mjs"),
            "--model",
            join(REPO_ROOT, "dist/gui/analytics-model.js"),
            "--sizes",
            "16,32",
            "--reads",
            "2",
            "--json",
          ],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: MODEL_BENCHMARK_CHILD_TIMEOUT_MS,
          },
        );

        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        const result = JSON.parse(child.stdout);
        expect(result.model).toBe("analytics-model");
        expect(result.method.rawDbReads).toBe(0);
        expect(result.method.rawDbReadsIsMeasured).toBe(false);
        expect(result.method.pricingSnapshotReads).toBe("possible-bundled-or-runtime");
        expect(result.method.gcExposed).toBe(true);
        expect(result.method.pairs).toBeGreaterThan(20);
        expect(result.method.readIterations).toBe(2);
        expect(result.method.readWarmup).toBeGreaterThanOrEqual(1);
        expect(result.results).toHaveLength(2);

        for (const entry of result.results) {
          expect(entry.pairs).toBe(result.method.pairs);
          expect(entry.groupedRead.rawDbReads).toBe(0);
          expect(entry.groupedRead.rawDbReadsIsMeasured).toBe(false);
          expect(entry.groupedRead.ownedStepsStable).toBe(true);
          expect(entry.groupedRead.scenarios).toHaveLength(8);
          expect(
            new Set(
              entry.groupedRead.scenarios.map(
                (scenario: { range: string; dimension: string }) =>
                  `${scenario.range}/${scenario.dimension}`,
              ),
            ).size,
          ).toBe(8);
          for (const scenario of entry.groupedRead.scenarios) {
            expect(["24h", "7d", "30d", "lifetime"]).toContain(scenario.range);
            expect(["model", "provider"]).toContain(scenario.dimension);
            expect(scenario.matchHome).toBe(true);
            expect(scenario.seriesConserved).toBe(true);
            expect(scenario.bucketSeriesMatch).toBe(true);
            // Grouped lifetime intentionally starts at owned data while Home
            // lifetime also includes older session metadata. Every grouped
            // boundary must still map Home, and the first grouped boundary must
            // equal the fixture's earliest positive owned day. Finite ranges
            // must match Home bucket-for-bucket.
            expect(scenario.bucketMatchScope).toBe(
              scenario.range === "lifetime" ? "scoped-lifetime-subset" : "exact",
            );
            if (scenario.range === "lifetime") {
              expect(scenario.homeBuckets).toBeGreaterThan(scenario.buckets);
              expect(scenario.expectedLifetimeStartMs).toEqual(expect.any(Number));
              expect(scenario.firstBucketStartMs).toBe(scenario.expectedLifetimeStartMs);
            } else {
              expect(scenario.expectedLifetimeStartMs).toBeNull();
              expect(scenario.firstBucketStartMs).toEqual(expect.any(Number));
              expect(scenario.homeBuckets).toBe(scenario.buckets);
            }
            expect(scenario.rowsWithoutBuckets).toBe(true);
            expect(scenario.home.meanMs).toBeGreaterThanOrEqual(0);
            expect(scenario.grouped.meanMs).toBeGreaterThanOrEqual(0);
            expect(scenario.bucketSlots).toBeLessThanOrEqual(6 * scenario.buckets);
            expect(scenario.homeRetainedBytes).toEqual(expect.any(Number));
            expect(scenario.groupedRetainedBytes).toEqual(expect.any(Number));
            expect(scenario.homePayloadBytes).toBeGreaterThan(0);
            expect(scenario.groupedPayloadBytes).toBeGreaterThan(0);
          }
        }
      },
      MODEL_BENCHMARK_TEST_TIMEOUT_MS,
    );

    it(
      "rejects an extra leading empty lifetime bucket",
      () => {
        const root = tempRoot();
        const modelPath = join(REPO_ROOT, "dist/gui/analytics-model.js");
        const wrapperPath = join(root, "extra-leading-bucket-model.mjs");
        writeFileSync(
          wrapperPath,
          `import { pathToFileURL } from "node:url";
const actual = await import(${JSON.stringify(pathToFileURL(modelPath).href)});
const DAY_MS = 86_400_000;
const EMPTY = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
  total: 0,
  apiEquivalentCostUsd: null,
  unpricedTokens: 0,
  unknownTokens: 0,
};
export function createAnalyticsModel(options) {
  const model = actual.createAnalyticsModel(options);
  return {
    ...model,
    groups(query, nowMs) {
      const snapshot = model.groups(query, nowMs);
      const first = snapshot.buckets[0];
      if (query.range !== "lifetime" || first === undefined) return snapshot;
      return {
        ...snapshot,
        buckets: [{ startMs: first.startMs - DAY_MS, endMs: first.startMs }, ...snapshot.buckets],
        series: snapshot.series.map((series) => ({
          ...series,
          buckets: [{ ...EMPTY }, ...series.buckets],
        })),
      };
    },
  };
}
`,
        );

        const child = spawnSync(
          process.execPath,
          [
            join(REPO_ROOT, "scripts/benchmark-analytics-model.mjs"),
            "--model",
            wrapperPath,
            "--sizes",
            "16",
            "--reads",
            "1",
            "--json",
          ],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: MODEL_BENCHMARK_CHILD_TIMEOUT_MS,
          },
        );

        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        const result = JSON.parse(child.stdout);
        const lifetimeScenarios = result.results[0].groupedRead.scenarios.filter(
          (scenario: { range: string }) => scenario.range === "lifetime",
        );
        expect(lifetimeScenarios).toHaveLength(2);
        for (const scenario of lifetimeScenarios) {
          // The extra empty bucket still maps to a Home boundary; only the
          // precise first-boundary check can reject it.
          expect(scenario.bucketSeriesMatch).toBe(true);
          expect(scenario.firstBucketStartMs).not.toBe(scenario.expectedLifetimeStartMs);
          expect(scenario.seriesConserved).toBe(false);
        }
      },
      MODEL_BENCHMARK_TEST_TIMEOUT_MS,
    );

    it(
      "supports a Home-only baseline run without grouped queries",
      () => {
        const child = spawnSync(
          process.execPath,
          [
            join(REPO_ROOT, "scripts/benchmark-analytics-model.mjs"),
            "--model",
            join(REPO_ROOT, "dist/gui/analytics-model.js"),
            "--sizes",
            "16",
            "--reads",
            "1",
            "--home-only",
            "--json",
          ],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: MODEL_BENCHMARK_CHILD_TIMEOUT_MS,
          },
        );

        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        const result = JSON.parse(child.stdout);
        expect(result.method.homeOnly).toBe(true);
        expect(result.results).toHaveLength(1);
        expect(result.results[0].groupedRead).toBeUndefined();
        expect(result.results[0].homeRead.rawDbReads).toBe(0);
        expect(result.results[0].homeRead.rawDbReadsIsMeasured).toBe(false);
        expect(result.results[0].homeRead.readSource).toBe("owned-steps");
        expect(result.results[0].homeRead.ownedStepsStable).toBe(true);
        expect(result.results[0].homeRead.scenarios.map((s: { range: string }) => s.range)).toEqual(
          ["24h", "7d", "30d", "lifetime"],
        );
        for (const scenario of result.results[0].homeRead.scenarios) {
          expect(scenario.home.meanMs).toBeGreaterThanOrEqual(0);
          expect(scenario.payloadBytes).toBeGreaterThan(0);
        }
      },
      MODEL_BENCHMARK_TEST_TIMEOUT_MS,
    );

    it(
      "reports expected fork dedup counts at semantic block sizes",
      () => {
        const child = spawnSync(
          process.execPath,
          [
            join(REPO_ROOT, "scripts/benchmark-analytics-model.mjs"),
            "--model",
            join(REPO_ROOT, "dist/gui/analytics-model.js"),
            "--sizes",
            "16,32",
            "--reads",
            "1",
            "--home-only",
            "--json",
          ],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            timeout: MODEL_BENCHMARK_CHILD_TIMEOUT_MS,
          },
        );

        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        const result = JSON.parse(child.stdout);
        // One and two 16-row fork blocks: the measured 32k/128k sizes are only
        // for the manual benchmark report and are not required to validate the
        // dedup arithmetic.
        expect(result.results.map((entry: { rows: number }) => entry.rows)).toEqual([16, 32]);
        expect(result.results.map((entry: { ownedSteps: number }) => entry.ownedSteps)).toEqual([
          13, 26,
        ]);
        for (const entry of result.results) {
          // The fixture makes 4 copies per 16-row block but only one is owned,
          // so 3 of every 16 physical rows are deduplicated.
          expect(entry.rows % 16).toBe(0);
          expect(entry.ownedSteps).toBe(entry.rows - (entry.rows / 16) * 3);
          expect(entry.removedOwnedSteps).toBe(0);
          expect(entry.homeRead.ownedSteps).toBe(entry.ownedSteps);
          expect(entry.homeRead.ownedStepsStable).toBe(true);
          const lifetime = entry.homeRead.scenarios.find(
            (scenario: { range: string }) => scenario.range === "lifetime",
          );
          // Rows span 365 days, but session metadata starts 30 days earlier,
          // so the lifetime range plans 396 daily buckets, not 365.
          expect(lifetime?.buckets).toBe(396);
        }
      },
      MODEL_BENCHMARK_TEST_TIMEOUT_MS,
    );
  },
);

// Canonical `pnpm verify` builds first; source-only test runs may lack the CLI worker.
describe.skipIf(!existsSync(join(REPO_ROOT, "dist/gui/analytics-worker.js")))(
  "analytics benchmark CLI liveness (built worker)",
  () => {
    it("keeps a fresh child alive through cold resume and writes its JSON artifact", () => {
      const root = tempRoot();
      const outPath = join(root, "after-deep.json");
      const child = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, "scripts/benchmark-analytics.mjs"),
          "--profile",
          "deep-session-tree",
          "--json-out",
          outPath,
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            ANALYTICS_BENCH_SUITE_TIMEOUT_MS: "120000",
            OCQ_BENCH_TMP_DIR: join(root, "bench-tmp"),
          },
          encoding: "utf8",
          timeout: 180_000,
        },
      );

      expect(child.error).toBeUndefined();
      expect(child.status === 0 || child.status === 1).toBe(true);
      expect(existsSync(outPath)).toBe(true);
      const result = JSON.parse(readFileSync(outPath, "utf8"));
      assertSanitized(result);
      const profile = result.profiles[0];
      expect(profile.name).toBe("deep-session-tree");
      expect(profile.deltas.scenarios.add100.observedStepDelta).toBe(100);
      expect(profile.deltas.scenarios.add1000.observedStepDelta).toBe(1000);
      expect(profile.deltas.scenarios.twoDay.observedStepDelta).toBe(400);
      expect(profile.coldResume.status).toBe("applied");
      expect(profile.coldResume.passed).toBe(true);
      expect(profile.coldResume.scopeFallback).toBe(false);
      expect(profile.coldResume.updateWindowBounded).toBe(true);
      expect(profile.coldResume.updateMinMs).toBe(profile.coldResume.updateLowerBoundMs);
      expect(profile.coldResume.updateMaxMs).toBe(profile.coldResume.updateUpperBoundMs);
      expect(profile.coldResume.updateMinMs).toBeLessThan(profile.coldResume.updateMaxMs);
      expect(profile.coldResume.clockSimulation.cursorProof).toBe("aged-source-cursor");
      expect(profile.coldResume.secondRefreshStepDelta).toBe(0);
      expect(profile.durationsMs.coldResumeHomeAfterRestart).toEqual(expect.any(Number));
      expect(profile.checks.coldResumeDeltaPassed).toBe(true);
      expect(profile.checks.coldResumeSecondRefreshPassed).toBe(true);
      expect(profile.checks.coldResumeUpdateWindowBounded).toBe(true);
      expect(profile.persistence.snapshotWritten).toBe(true);
      expect(profile.checks.workerRetainedBounded).toBe(
        profile.memory.host.postDrainRssDeltaMiB <= profile.memory.worker.capTargetMiB,
      );
      expect(profile.memory.host.postDrainRssMiB).toEqual(expect.any(Number));
      const failed = Object.entries(profile.checks)
        .filter(([, value]) => value === false)
        .map(([name]) => name);
      if (child.status === 1) expect(failed).toEqual(["workerRetainedBounded"]);
      else expect(failed).toEqual([]);
    }, 120_000);

    it("keeps sequential live deltas exact with current two-day update timestamps", () => {
      const root = tempRoot();
      const outPath = join(root, "after-dense-small.json");
      const child = spawnSync(
        process.execPath,
        [
          join(REPO_ROOT, "scripts/benchmark-analytics.mjs"),
          "--profile",
          "dense-30d",
          "--json-out",
          outPath,
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            ANALYTICS_BENCH_DENSE_SESSIONS: "60",
            ANALYTICS_BENCH_DENSE_ROWS: "6000",
            ANALYTICS_BENCH_SUITE_TIMEOUT_MS: "120000",
            OCQ_BENCH_TMP_DIR: join(root, "bench-tmp"),
          },
          encoding: "utf8",
          timeout: 180_000,
        },
      );

      expect(child.error).toBeUndefined();
      expect(child.status === 0 || child.status === 1).toBe(true);
      expect(existsSync(outPath)).toBe(true);
      const result = JSON.parse(readFileSync(outPath, "utf8"));
      assertSanitized(result);
      const profile = result.profiles[0];
      expect(profile.name).toBe("dense-30d");
      expect(profile.deltas.scenarios.add100.observedStepDelta).toBe(100);
      expect(profile.deltas.scenarios.add1000.observedStepDelta).toBe(1000);
      expect(profile.deltas.scenarios.twoDay.observedStepDelta).toBe(400);
      expect(profile.deltas.scenarios.twoDay.semantics).toBe(
        "current-write-with-historical-completions",
      );
      expect(profile.deltas.scenarios.twoDay.completionSpanDays).toBe(2);
      expect(profile.coldResume.status).toBe("applied");
      expect(profile.coldResume.observedStepDelta).toBe(400);
      expect(profile.coldResume.scopeFallback).toBe(false);
      expect(profile.coldResume.updateWindowBounded).toBe(true);
      expect(profile.coldResume.updateMinMs).toBe(profile.coldResume.updateLowerBoundMs);
      expect(profile.coldResume.updateMaxMs).toBe(profile.coldResume.updateUpperBoundMs);
      expect(profile.coldResume.updateMinMs).toBeLessThan(profile.coldResume.updateMaxMs);
      expect(profile.coldResume.clockSimulation.cursorProof).toBe("aged-source-cursor");
      expect(profile.coldResume.secondRefreshStepDelta).toBe(0);
      expect(profile.checks.coldResumeDeltaPassed).toBe(true);
      expect(profile.checks.coldResumeSecondRefreshPassed).toBe(true);
      expect(profile.checks.coldResumeUpdateWindowBounded).toBe(true);
      const failed = Object.entries(profile.checks)
        .filter(([, value]) => value === false)
        .map(([name]) => name);
      if (child.status === 1) expect(failed).toEqual(["workerRetainedBounded"]);
      else expect(failed).toEqual([]);
    }, 120_000);
  },
);
