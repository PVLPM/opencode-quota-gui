import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HomeSnapshot, SessionSnapshot } from "../src/contracts/dashboard.js";
import {
  type AnalyticsState,
  compactFingerprintOf,
  decodeAnalyticsState,
  fingerprintOf,
  type Occurrence,
  rowFromFingerprint,
} from "../src/gui/analytics-state.js";
import {
  analyticsStorePathFor,
  createAnalyticsPersistDelta,
  createAnalyticsStore,
  databaseFileIdentity,
  databaseFileKey,
  heldDatabaseIdentity,
  removeCorruptDatabaseFiles,
} from "../src/gui/analytics-store.js";
import { openOpenCodeSqliteWritable } from "../src/lib/opencode-sqlite.js";
import type { OpenCodeRawAssistantRow } from "../src/lib/opencode-storage.js";
import {
  encodeAnalyticsState,
  writeLegacyAnalyticsPresentation,
  writeLegacyAnalyticsSnapshot,
} from "./helpers/legacy-analytics-files.js";

const roots: string[] = [];
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ocq-analytics-store-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const NOW = Date.parse("2026-10-19T12:00:00.000Z");

function rawRow(
  sessionID: string,
  messageID: string,
  atMs: number,
  extra: Partial<OpenCodeRawAssistantRow> = {},
): OpenCodeRawAssistantRow {
  return {
    sessionID,
    messageID,
    createdAtMs: atMs - 500,
    completedAtMs: atMs,
    tokens: { input: 100, output: 10, reasoning: 3, cacheRead: 7, cacheWrite: 1 },
    providerID: "openai",
    modelID: "gpt-5",
    cost: 0.125,
    ...extra,
  };
}

/** Builds state the way the engine does: intern + set + mark. */
function stateBuilder() {
  const state: AnalyticsState = {
    sessions: {
      ses_b: { id: "ses_b", projectID: "p1", title: "B", parentID: "ses_a", agent: "build" },
      ses_a: {
        id: "ses_a",
        projectID: "p1",
        title: null as never,
        time: { created: 1, updated: 2 },
      },
    },
    projects: {
      p1: { id: "p1", name: "One", directories: ["/a", "/b"], worktrees: ["/a"] },
      p2: { id: "p2", directories: [], worktrees: [] },
    },
    fingerprints: [],
    fingerprintIndex: new Map(),
    occurrences: new Map(),
    extent: { sinceMs: NOW - 7 * 86_400_000, untilMs: NOW },
    sourceIdentity: {
      dbPath: "/db",
      exists: true,
      status: "ok",
      realPath: "/db",
      device: "1",
      inode: "2",
      birthtimeMs: 3,
      schemaToken: "t",
    },
    frontierAtMs: NOW,
    sourceCursorAtMs: NOW - 1_000,
    lastFullRepairAtMs: NOW - 2_000,
    sourceSignature: "sig",
    futureCompletionAtMs: NOW + 5_000,
  };
  delete (state.sessions.ses_a as { title?: unknown }).title;
  const delta = createAnalyticsPersistDelta();
  return {
    state,
    delta,
    set(row: OpenCodeRawAssistantRow, updatedAtMs: number | null) {
      const key = fingerprintOf(row);
      let index = state.fingerprintIndex.get(key);
      if (index === undefined) {
        index = state.fingerprints.length;
        state.fingerprints.push(compactFingerprintOf(row));
        state.fingerprintIndex.set(key, index);
      }
      const occurrence: Occurrence = {
        fingerprintIndex: index,
        sessionID: row.sessionID,
        messageID: row.messageID,
        updatedAtMs,
      };
      if (row.variant !== undefined) occurrence.variant = row.variant;
      state.occurrences.set(row.messageID, occurrence);
      delta.markChanged(row.messageID);
    },
    remove(messageID: string) {
      state.occurrences.delete(messageID);
      delta.markRemoved(messageID);
    },
  };
}

/** Order-preserving, index-independent view of the persisted index. */
function canonical(state: AnalyticsState) {
  return {
    rows: [...state.occurrences.values()].map((occurrence) => {
      const fingerprint = state.fingerprints[occurrence.fingerprintIndex];
      if (!fingerprint) throw new Error("dangling fingerprint");
      return {
        row: rowFromFingerprint(fingerprint, occurrence),
        updatedAtMs: occurrence.updatedAtMs,
      };
    }),
    sessions: Object.entries(state.sessions),
    projects: Object.entries(state.projects),
    extent: state.extent,
    sourceIdentity: state.sourceIdentity,
    frontierAtMs: state.frontierAtMs,
    sourceCursorAtMs: state.sourceCursorAtMs,
    lastFullRepairAtMs: state.lastFullRepairAtMs,
    sourceSignature: state.sourceSignature,
    futureCompletionAtMs: state.futureCompletionAtMs,
  };
}

/** The JSON baseline's restart view of the same state. */
function jsonRoundTrip(state: AnalyticsState, savedAtMs: number): AnalyticsState {
  const decoded = decodeAnalyticsState(
    JSON.parse(JSON.stringify(encodeAnalyticsState(state, savedAtMs))) as unknown,
  );
  if (!decoded) throw new Error("json round trip failed");
  return decoded;
}

function seed(builder: ReturnType<typeof stateBuilder>): void {
  builder.set(rawRow("ses_a", "m1", NOW - 10_000), NOW - 10_000);
  // Fork copy: identical contribution, another session; shares one fingerprint.
  builder.set(rawRow("ses_b", "m1_fork", NOW - 10_000), NOW - 9_000);
  builder.set(
    rawRow("ses_a", "m2", NOW - 5_000, {
      variant: "high",
      cacheReadMissing: true,
      cacheWriteMissing: true,
      tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    null,
  );
  builder.set(rawRow("ses_b", "m3", NOW - 1_000, { cost: undefined, providerID: undefined }), 7);
  builder.set(
    rawRow("ses_b", "m4", NOW - 500, {
      modelID: undefined,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    NOW,
  );
}

describe("analytics SQLite store", () => {
  it("round-trips the index exactly as the JSON baseline restores it", async () => {
    const root = tempRoot();
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath: join(root, "analytics-v3.json") });
    expect(await store.saveSnapshot(builder.state, NOW + 1, builder.delta)).toBe(true);
    store.close();

    const reopened = createAnalyticsStore({ snapshotPath: join(root, "analytics-v3.json") });
    const loaded = await reopened.loadSnapshot();
    reopened.close();
    expect(loaded).toBeDefined();
    const expected = jsonRoundTrip(builder.state, NOW + 1);
    expect(canonical(loaded as AnalyticsState)).toEqual(canonical(expected));
    expect((loaded as AnalyticsState).savedAtMs).toBe(NOW + 1);
    // Fork copies still share one interned contribution after the reload.
    const reloaded = loaded as AnalyticsState;
    expect(reloaded.occurrences.get("m1")?.fingerprintIndex).toBe(
      reloaded.occurrences.get("m1_fork")?.fingerprintIndex,
    );
    expect(reloaded.occurrences.get("m2")?.variant).toBe("high");
    expect(existsSync(join(root, "analytics.sqlite"))).toBe(true);
  });

  it("writes only changed occurrences and keeps the in-memory order", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath });
    await store.saveSnapshot(builder.state, NOW, builder.delta);
    expect(store.lastWrite()).toEqual({ rows: 5, mode: "full" });

    // In-place revision (keeps position), removal, re-add (moves to the end),
    // and a new row added between the removal and the re-add.
    builder.set(
      rawRow("ses_a", "m1", NOW - 10_000, {
        tokens: { input: 999, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      }),
      NOW + 5,
    );
    builder.remove("m2");
    builder.remove("m3");
    builder.set(rawRow("ses_a", "m5", NOW + 10), NOW + 10);
    builder.set(rawRow("ses_b", "m3", NOW - 1_000, { variant: "low" }), NOW + 11);
    // Metadata churn: an added session, a removed session and a removed project.
    builder.state.sessions.ses_c = { id: "ses_c", projectID: "p2" };
    delete builder.state.sessions.ses_a;
    delete builder.state.projects.p2;
    builder.state.sourceCursorAtMs = NOW + 11;
    await store.saveSnapshot(builder.state, NOW + 20, builder.delta);
    expect(store.lastWrite()).toEqual({ rows: 4, mode: "delta" });
    store.close();

    const reopened = createAnalyticsStore({ snapshotPath });
    const loaded = await reopened.loadSnapshot();
    reopened.close();
    expect(canonical(loaded as AnalyticsState)).toEqual(
      canonical(jsonRoundTrip(builder.state, NOW + 20)),
    );
    expect([...(loaded as AnalyticsState).occurrences.keys()]).toEqual([
      "m1",
      "m1_fork",
      "m4",
      "m5",
      "m3",
    ]);
  });

  it("restores a failed delta so the next write still carries it", async () => {
    const delta = createAnalyticsPersistDelta();
    delta.markChanged("a");
    delta.markRemoved("b");
    const taken = delta.take();
    delta.markChanged("c");
    delta.markChanged("b");
    delta.restore(taken);
    const merged = delta.take();
    expect([...merged.dirty]).toEqual(["a", "c", "b"]);
    expect([...merged.removed]).toEqual(["b"]);
    delta.markReplaced();
    delta.markChanged("x");
    const replaced = delta.take();
    expect(replaced.full).toBe(true);
    expect([...replaced.dirty]).toEqual([]);
  });

  it("moves a re-added occurrence to the end once, not on later updates", () => {
    // Map: [a, b] -> remove a, re-add a, add c, update a -> [b, a, c].
    const delta = createAnalyticsPersistDelta();
    delta.markRemoved("a");
    delta.markChanged("a");
    delta.markChanged("c");
    delta.markChanged("a");
    expect([...delta.take().dirty]).toEqual(["a", "c"]);

    // The same marks split by a failed write: the retry keeps the order.
    delta.markRemoved("a");
    delta.markChanged("a");
    const failed = delta.take();
    delta.markChanged("c");
    delta.markChanged("a");
    delta.restore(failed);
    expect([...delta.take().dirty]).toEqual(["a", "c"]);

    // Removed in the failed batch and re-added after it: it now sits last.
    delta.markRemoved("a");
    const removed = delta.take();
    delta.markChanged("c");
    delta.markChanged("a");
    delta.markChanged("c");
    delta.restore(removed);
    expect([...delta.take().dirty]).toEqual(["c", "a"]);
  });

  it("keeps Map order across a re-add, a later update and a failed write", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath });
    await store.saveSnapshot(builder.state, NOW, builder.delta);

    builder.remove("m1");
    builder.set(rawRow("ses_a", "m1", NOW - 10_000), NOW + 1);
    builder.set(rawRow("ses_a", "m9", NOW + 1), NOW + 1);
    const broken = builder.state.occurrences.get("m9");
    if (!broken) throw new Error("expected m9");
    const goodIndex = broken.fingerprintIndex;
    broken.fingerprintIndex = 10_000;
    expect(await store.saveSnapshot(builder.state, NOW + 1, builder.delta)).toBe(false);
    broken.fingerprintIndex = goodIndex;
    builder.set(rawRow("ses_a", "m5", NOW + 2), NOW + 2);
    builder.set(rawRow("ses_a", "m1", NOW - 10_000, { variant: "high" }), NOW + 3);
    expect(await store.saveSnapshot(builder.state, NOW + 3, builder.delta)).toBe(true);
    store.close();

    const reopened = createAnalyticsStore({ snapshotPath });
    const loaded = await reopened.loadSnapshot();
    reopened.close();
    expect([...(loaded as AnalyticsState).occurrences.keys()]).toEqual([
      ...builder.state.occurrences.keys(),
    ]);
    expect([...builder.state.occurrences.keys()]).toEqual([
      "m1_fork",
      "m2",
      "m3",
      "m4",
      "m1",
      "m9",
      "m5",
    ]);
  });

  it("fences a stale writer into a reconciling write (last writer wins, never a mix)", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const base = stateBuilder();
    seed(base);
    const writer = createAnalyticsStore({ snapshotPath });
    await writer.saveSnapshot(base.state, NOW, base.delta);
    writer.close();

    const first = createAnalyticsStore({ snapshotPath });
    const second = createAnalyticsStore({ snapshotPath });
    const a = await first.loadSnapshot();
    const b = await second.loadSnapshot();
    if (!a || !b) throw new Error("expected loaded states");

    const deltaA = createAnalyticsPersistDelta();
    a.occurrences.delete("m4");
    deltaA.markRemoved("m4");
    a.sourceCursorAtMs = NOW + 100;
    await first.saveSnapshot(a, NOW + 100, deltaA);
    expect(first.lastWrite()?.mode).toBe("delta");

    // B never saw A's revision: its delta alone would leave A's removal under
    // B's older cursor. It must make the stored rows equal its own state.
    const deltaB = createAnalyticsPersistDelta();
    const occurrence = b.occurrences.get("m1");
    if (!occurrence) throw new Error("expected m1");
    occurrence.updatedAtMs = NOW + 50;
    deltaB.markChanged("m1");
    await second.saveSnapshot(b, NOW + 50, deltaB);
    // Only m1 (changed here) and m4 (removed there) differ from the stored rows.
    expect(second.lastWrite()).toEqual({ rows: 2, mode: "reconcile" });
    first.close();
    second.close();

    const check = createAnalyticsStore({ snapshotPath });
    const loaded = await check.loadSnapshot();
    check.close();
    expect(canonical(loaded as AnalyticsState)).toEqual(canonical(jsonRoundTrip(b, NOW + 50)));
  });

  it("reconciles another writer's rows and order to this writer's exact state", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const base = stateBuilder();
    seed(base);
    const writer = createAnalyticsStore({ snapshotPath });
    await writer.saveSnapshot(base.state, NOW, base.delta);
    writer.close();

    const first = createAnalyticsStore({ snapshotPath });
    const second = createAnalyticsStore({ snapshotPath });
    const a = await first.loadSnapshot();
    const b = await second.loadSnapshot();
    if (!a || !b) throw new Error("expected loaded states");
    const intern = (state: AnalyticsState, row: OpenCodeRawAssistantRow) => {
      const key = fingerprintOf(row);
      let index = state.fingerprintIndex.get(key);
      if (index === undefined) {
        index = state.fingerprints.length;
        state.fingerprints.push(compactFingerprintOf(row));
        state.fingerprintIndex.set(key, index);
      }
      state.occurrences.set(row.messageID, {
        fingerprintIndex: index,
        sessionID: row.sessionID,
        messageID: row.messageID,
        updatedAtMs: row.completedAtMs,
      });
    };

    // A: drops m2, then appends mA and mX.
    const deltaA = createAnalyticsPersistDelta();
    a.occurrences.delete("m2");
    deltaA.markRemoved("m2");
    for (const id of ["mA", "mX"]) {
      intern(a, rawRow("ses_a", id, NOW + 1));
      deltaA.markChanged(id);
    }
    await first.saveSnapshot(a, NOW + 1, deltaA);
    expect(first.lastWrite()?.mode).toBe("delta");

    // B: still has m2, revised m1, and appended mX before mB (never saw mA).
    const deltaB = createAnalyticsPersistDelta();
    const m1 = b.occurrences.get("m1");
    if (!m1) throw new Error("expected m1");
    m1.updatedAtMs = NOW + 2;
    deltaB.markChanged("m1");
    for (const id of ["mX", "mB"]) {
      intern(b, rawRow("ses_b", id, NOW + 2));
      deltaB.markChanged(id);
    }
    await second.saveSnapshot(b, NOW + 2, deltaB);
    // m1 in place; from m2's missing position on, the four later stored rows
    // are replaced by B's five, in B's order.
    expect(second.lastWrite()).toEqual({ rows: 10, mode: "reconcile" });

    // B's next checkpoint is a plain delta again.
    const m4 = b.occurrences.get("m4");
    if (!m4) throw new Error("expected m4");
    m4.updatedAtMs = NOW + 3;
    deltaB.markChanged("m4");
    await second.saveSnapshot(b, NOW + 3, deltaB);
    expect(second.lastWrite()).toEqual({ rows: 1, mode: "delta" });
    first.close();
    second.close();

    const check = createAnalyticsStore({ snapshotPath });
    const loaded = await check.loadSnapshot();
    check.close();
    expect(canonical(loaded as AnalyticsState)).toEqual(canonical(jsonRoundTrip(b, NOW + 3)));
    expect([...(loaded as AnalyticsState).occurrences.keys()]).toEqual([
      "m1",
      "m1_fork",
      "m2",
      "m3",
      "m4",
      "mX",
      "mB",
    ]);
  });

  it("deletes rows only another writer had without rewriting the rest", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const base = stateBuilder();
    seed(base);
    const writer = createAnalyticsStore({ snapshotPath });
    await writer.saveSnapshot(base.state, NOW, base.delta);
    writer.close();

    const first = createAnalyticsStore({ snapshotPath });
    const second = createAnalyticsStore({ snapshotPath });
    const a = await first.loadSnapshot();
    const b = await second.loadSnapshot();
    if (!a || !b) throw new Error("expected loaded states");
    // A: m2 is gone from its source view; B still has it but lost m3.
    a.occurrences.delete("m2");
    const deltaA = createAnalyticsPersistDelta();
    deltaA.markRemoved("m2");
    await first.saveSnapshot(a, NOW + 1, deltaA);
    b.occurrences.delete("m3");
    b.sourceCursorAtMs = NOW + 2;
    await second.saveSnapshot(b, NOW + 2, createAnalyticsPersistDelta());
    // m3 is deleted in place; m2 must come back at its own position, so the
    // tail from there is rewritten: m4 deleted, m2 and m4 inserted.
    expect(second.lastWrite()).toEqual({ rows: 4, mode: "reconcile" });
    first.close();
    second.close();

    const check = createAnalyticsStore({ snapshotPath });
    const loaded = await check.loadSnapshot();
    check.close();
    expect(canonical(loaded as AnalyticsState)).toEqual(canonical(jsonRoundTrip(b, NOW + 2)));
  });

  it("reconciles only real differences after its own failed write", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const base = stateBuilder();
    seed(base);
    const writer = createAnalyticsStore({ snapshotPath });
    await writer.saveSnapshot(base.state, NOW, base.delta);
    writer.close();

    const first = createAnalyticsStore({ snapshotPath });
    const second = createAnalyticsStore({ snapshotPath });
    const a = await first.loadSnapshot();
    const b = await second.loadSnapshot();
    if (!a || !b) throw new Error("expected loaded states");
    a.sourceCursorAtMs = NOW + 1;
    await first.saveSnapshot(a, NOW + 1, createAnalyticsPersistDelta());

    // A rolled-back write drops this handle's dictionary cache.
    const m4 = b.occurrences.get("m4");
    if (!m4) throw new Error("expected m4");
    const goodIndex = m4.fingerprintIndex;
    m4.fingerprintIndex = 10_000;
    const deltaB = createAnalyticsPersistDelta();
    deltaB.markChanged("m4");
    expect(await second.saveSnapshot(b, NOW + 2, deltaB)).toBe(false);
    m4.fingerprintIndex = goodIndex;
    m4.updatedAtMs = NOW + 2;
    expect(await second.saveSnapshot(b, NOW + 2, deltaB)).toBe(true);
    expect(second.lastWrite()).toEqual({ rows: 1, mode: "reconcile" });
    first.close();
    second.close();
  });

  it("never waits on another reader to checkpoint a large WAL", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath });
    await store.saveSnapshot(builder.state, NOW, builder.delta);

    // Another process holds a read snapshot across the next write.
    const reader = await openOpenCodeSqliteWritable(store.path, { deferJournalMode: true });
    reader.exec("BEGIN");
    reader.get("SELECT count(*) AS n FROM analytics_occurrence");
    // About 12 MiB of metadata pushes the WAL past the journal size limit.
    for (let index = 0; index < 120; index += 1) {
      builder.state.sessions[`ses_big_${index}`] = {
        id: `ses_big_${index}`,
        title: "x".repeat(100_000),
      };
    }
    builder.delta.markReplaced();
    const startedAt = performance.now();
    expect(await store.saveSnapshot(builder.state, NOW + 1, builder.delta)).toBe(true);
    // A TRUNCATE checkpoint behind the reader would wait the 3 s busy timeout.
    expect(performance.now() - startedAt).toBeLessThan(2_500);
    expect(statSync(`${store.path}-wal`).size).toBeGreaterThan(8 * 1024 * 1024);
    reader.exec("ROLLBACK");
    reader.close();

    // Without the reader, the next write brings the WAL back under the limit.
    builder.state.sourceCursorAtMs = NOW + 2;
    expect(await store.saveSnapshot(builder.state, NOW + 2, builder.delta)).toBe(true);
    expect(statSync(`${store.path}-wal`).size).toBeLessThanOrEqual(8 * 1024 * 1024);
    store.close();
  });

  it("never removes a database another process rebuilt after the corruption", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const path = analyticsStorePathFor(snapshotPath);
    writeFileSync(path, "this is not a database at all".repeat(200));
    const corrupt = databaseFileIdentity(path);

    // Another process removes the corrupt file and rebuilds before this one acts.
    rmSync(path);
    const other = createAnalyticsStore({ snapshotPath });
    const builder = stateBuilder();
    seed(builder);
    expect(await other.saveSnapshot(builder.state, NOW, builder.delta)).toBe(true);
    other.close();

    expect(await removeCorruptDatabaseFiles(path, corrupt)).toBe("replaced");
    const check = createAnalyticsStore({ snapshotPath });
    expect((await check.loadSnapshot())?.occurrences.size).toBe(5);
    check.close();

    // The file that was found corrupt is still removed with its journals.
    rmSync(path);
    writeFileSync(path, "this is not a database at all".repeat(200));
    writeFileSync(`${path}-wal`, "stale");
    expect(await removeCorruptDatabaseFiles(path, databaseFileIdentity(path))).toBe("removed");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  it("never takes a replacement's identity for the file a connection found corrupt", () => {
    const root = tempRoot();
    const path = join(root, "analytics.sqlite");
    writeFileSync(path, "held by a connection");
    const held = databaseFileKey(path);

    // Another process moves the held file away and rebuilds at the path.
    renameSync(path, `${path}.old`);
    writeFileSync(path, "another process's rebuild");
    expect(heldDatabaseIdentity(path, held)).toBeUndefined();
    expect(heldDatabaseIdentity(path, undefined)).toBeUndefined();

    // Still the held file: its full identity authorizes the removal.
    expect(heldDatabaseIdentity(path, databaseFileKey(path))).toBe(databaseFileIdentity(path));
  });

  it("migrates a valid legacy JSON index and sidecar once, then removes them", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    seed(builder);
    builder.state.presentation = {
      home: { "7d": { projects: [], usage: { timeZone: "UTC" } } as unknown as HomeSnapshot },
      project: [],
    };
    expect(await writeLegacyAnalyticsSnapshot(snapshotPath, builder.state, NOW - 60_000)).toBe(
      true,
    );
    expect(
      await writeLegacyAnalyticsPresentation(
        `${snapshotPath}.presentation.json`,
        builder.state,
        NOW,
      ),
    ).toBe(true);

    const store = createAnalyticsStore({ snapshotPath });
    const warm = await store.loadPresentation();
    expect(warm?.home["7d"]).toBeDefined();
    expect(warm?.savedAtMs).toBe(NOW);
    const loaded = await store.loadSnapshot();
    store.close();
    expect(canonical(loaded as AnalyticsState)).toEqual(
      canonical(jsonRoundTrip(builder.state, NOW - 60_000)),
    );
    // The original save time survives: it orders the index against the sidecar.
    expect(loaded?.savedAtMs).toBe(NOW - 60_000);
    expect(existsSync(snapshotPath)).toBe(false);
    expect(existsSync(`${snapshotPath}.presentation.json`)).toBe(false);

    const again = createAnalyticsStore({ snapshotPath });
    expect((await again.loadPresentation())?.savedAtMs).toBe(NOW);
    expect(canonical((await again.loadSnapshot()) as AnalyticsState)).toEqual(
      canonical(loaded as AnalyticsState),
    );
    again.close();
  });

  it("imports the legacy sidecar before removing it when the index migrates first", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const sidecar = `${snapshotPath}.presentation.json`;
    const builder = stateBuilder();
    seed(builder);
    builder.state.presentation = {
      home: { "7d": { projects: [], usage: { timeZone: "UTC" } } as unknown as HomeSnapshot },
      project: [],
    };
    expect(await writeLegacyAnalyticsSnapshot(snapshotPath, builder.state, NOW - 60_000)).toBe(
      true,
    );
    expect(await writeLegacyAnalyticsPresentation(sidecar, builder.state, NOW)).toBe(true);

    const store = createAnalyticsStore({ snapshotPath });
    expect((await store.loadSnapshot())?.occurrences.size).toBe(5);
    store.close();
    expect(existsSync(snapshotPath)).toBe(false);
    expect(existsSync(sidecar)).toBe(false);
    const again = createAnalyticsStore({ snapshotPath });
    const warm = await again.loadPresentation();
    again.close();
    expect(warm?.home["7d"]).toBeDefined();
    expect(warm?.savedAtMs).toBe(NOW);
  });

  it("keeps both legacy files while a sidecar cannot be read", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const sidecar = `${snapshotPath}.presentation.json`;
    const builder = stateBuilder();
    seed(builder);
    expect(await writeLegacyAnalyticsSnapshot(snapshotPath, builder.state, NOW - 60_000)).toBe(
      true,
    );
    // A read error (here: a directory) is not proof the sidecar is invalid.
    mkdirSync(sidecar);

    const store = createAnalyticsStore({ snapshotPath });
    expect((await store.loadSnapshot())?.occurrences.size).toBe(5);
    store.close();
    expect(existsSync(snapshotPath)).toBe(true);
    expect(existsSync(sidecar)).toBe(true);
  });

  it("keeps an unsupported legacy file until a SQLite index has committed", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    writeFileSync(snapshotPath, JSON.stringify({ version: 4, schema: "ocq-analytics-state" }));
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.loadSnapshot()).toBeUndefined();
    expect(existsSync(snapshotPath)).toBe(true);
    const builder = stateBuilder();
    seed(builder);
    expect(await store.saveSnapshot(builder.state, NOW, builder.delta)).toBe(true);
    store.close();
    expect(existsSync(snapshotPath)).toBe(false);
  });

  it("rolls an interrupted write back completely and retries it idempotently", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath });
    await store.saveSnapshot(builder.state, NOW, builder.delta);

    // A dangling fingerprint aborts the transaction after some rows were
    // written, including a never-seen dictionary string that rolls back too.
    builder.set(rawRow("ses_new", "m8", NOW + 1, { providerID: "new-provider" }), NOW + 1);
    builder.set(rawRow("ses_a", "m9", NOW + 1), NOW + 1);
    const broken = builder.state.occurrences.get("m9");
    if (!broken) throw new Error("expected m9");
    const goodIndex = broken.fingerprintIndex;
    broken.fingerprintIndex = 10_000;
    builder.state.sourceCursorAtMs = NOW + 1;
    expect(await store.saveSnapshot(builder.state, NOW + 1, builder.delta)).toBe(false);
    const peek = createAnalyticsStore({ snapshotPath });
    const before = await peek.loadSnapshot();
    peek.close();
    expect(before?.occurrences.has("m8")).toBe(false);
    expect(before?.occurrences.has("m9")).toBe(false);
    expect(before?.sourceCursorAtMs).toBe(NOW - 1_000);

    broken.fingerprintIndex = goodIndex;
    expect(await store.saveSnapshot(builder.state, NOW + 2, builder.delta)).toBe(true);
    expect(store.lastWrite()).toEqual({ rows: 2, mode: "delta" });
    store.close();
    const after = createAnalyticsStore({ snapshotPath });
    expect(canonical((await after.loadSnapshot()) as AnalyticsState)).toEqual(
      canonical(jsonRoundTrip(builder.state, NOW + 2)),
    );
    after.close();
  });

  it("rebuilds a corrupt analytics database without touching usage history", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const historyPath = join(root, "usage-history.sqlite");
    const history = await openOpenCodeSqliteWritable(historyPath);
    history.exec("CREATE TABLE observation (id INTEGER PRIMARY KEY, value TEXT)");
    history.run("INSERT INTO observation (value) VALUES (?)", ["irreplaceable"]);
    history.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    history.close();
    const historyBytes = readFileSync(historyPath);

    writeFileSync(analyticsStorePathFor(snapshotPath), "this is not a database at all".repeat(200));
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.loadSnapshot()).toBeUndefined();
    const builder = stateBuilder();
    seed(builder);
    expect(await store.saveSnapshot(builder.state, NOW, builder.delta)).toBe(true);
    store.close();
    const reopened = createAnalyticsStore({ snapshotPath });
    expect((await reopened.loadSnapshot())?.occurrences.size).toBe(5);
    reopened.close();
    expect(readFileSync(historyPath).equals(historyBytes)).toBe(true);
  });

  it("never rebuilds or writes a database owned by a newer schema", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const path = analyticsStorePathFor(snapshotPath);
    const conn = await openOpenCodeSqliteWritable(path);
    conn.exec("CREATE TABLE analytics_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    conn.run("INSERT INTO analytics_meta (key, value) VALUES ('schema_version', '99')");
    conn.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    // The journal mode is part of the file: opening it must not switch it to WAL.
    conn.exec("PRAGMA journal_mode = DELETE");
    conn.close();
    const bytes = readFileSync(path);

    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.loadSnapshot()).toBeUndefined();
    const builder = stateBuilder();
    seed(builder);
    expect(await store.saveSnapshot(builder.state, NOW, builder.delta)).toBe(false);
    expect(await store.savePresentation(builder.state, NOW)).toBe(false);
    store.close();
    expect(readFileSync(path).equals(bytes)).toBe(true);
  });

  it("reopens before writing when the schema was replaced under an open handle", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.saveSnapshot(builder.state, NOW, builder.delta)).toBe(true);
    const other = await openOpenCodeSqliteWritable(analyticsStorePathFor(snapshotPath));
    other.run("UPDATE analytics_meta SET value = '0' WHERE key = 'schema_version'");
    other.close();

    builder.set(rawRow("ses_a", "m5", NOW + 1), NOW + 1);
    // Refused on the stale handle; the retry reopens, rebuilds the schema and
    // rewrites the whole index.
    expect(await store.saveSnapshot(builder.state, NOW + 1, builder.delta)).toBe(false);
    expect(await store.saveSnapshot(builder.state, NOW + 2, builder.delta)).toBe(true);
    expect(store.lastWrite()).toEqual({ rows: 6, mode: "full" });
    store.close();
  });

  it("stops writing when another process upgrades the schema under an open handle", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.saveSnapshot(builder.state, NOW, builder.delta)).toBe(true);
    expect(await store.savePresentation(builder.state, NOW)).toBe(true);

    const other = await openOpenCodeSqliteWritable(analyticsStorePathFor(snapshotPath));
    other.run("UPDATE analytics_meta SET value = '99' WHERE key = 'schema_version'");
    other.run("UPDATE analytics_meta SET value = 'newer-epoch' WHERE key = 'store.epoch'");
    const meta = () =>
      other.all<{ key: string; value: string }>("SELECT key, value FROM analytics_meta");
    const before = meta();

    builder.set(rawRow("ses_a", "m5", NOW + 1), NOW + 1);
    expect(await store.saveSnapshot(builder.state, NOW + 1, builder.delta)).toBe(false);
    expect(await store.savePresentation(builder.state, NOW + 1)).toBe(false);
    expect(await store.loadSnapshot()).toBeUndefined();
    store.close();
    expect(meta()).toEqual(before);
    other.close();
  });

  it("removes a Project slot of one range without touching the other range", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    const project = (marker: string) => ({ roots: [], usage: { marker } }) as never;
    builder.state.presentation = {
      home: {},
      project: [
        ["p1", "7d", project("seven")],
        ["p1", "30d", project("thirty")],
      ],
    };
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.savePresentation(builder.state, NOW)).toBe(true);
    builder.state.presentation = { home: {}, project: [["p1", "7d", project("seven")]] };
    expect(await store.savePresentation(builder.state, NOW + 1)).toBe(true);
    store.close();

    const conn = await openOpenCodeSqliteWritable(analyticsStorePathFor(snapshotPath));
    expect(conn.get<{ n: number }>("SELECT count(*) AS n FROM analytics_presentation")?.n).toBe(1);
    // A key from an earlier candidate build, with a NUL separator.
    conn.run(
      "INSERT INTO analytics_presentation (slot, ord, hash, payload) VALUES (?, 5, 'h', ?)",
      ["project:p1\u000030d", JSON.stringify(["p1", "30d", project("stale")])],
    );
    conn.close();

    const reopened = createAnalyticsStore({ snapshotPath });
    expect(await reopened.savePresentation(builder.state, NOW + 2)).toBe(true);
    const warm = await reopened.loadPresentation();
    reopened.close();
    expect(warm?.project.map(([id, range]) => `${id}:${range}`)).toEqual(["p1:7d"]);
  });

  it("counts the presentation budget in UTF-8 bytes", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    // 600K CJK characters: 0.6M UTF-16 units, 1.8 MB of UTF-8 each.
    const session = (id: string): [string, SessionSnapshot] => [
      id,
      { focusSessionId: id, stepSemantics: "界".repeat(600_000) } as unknown as SessionSnapshot,
    ];
    builder.state.presentation = {
      home: {},
      project: [],
      session: [session("s1"), session("s2"), session("s3")],
    };
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.savePresentation(builder.state, NOW)).toBe(true);
    store.close();
    const conn = await openOpenCodeSqliteWritable(analyticsStorePathFor(snapshotPath));
    const slots = conn.all<{ slot: string }>(
      "SELECT slot FROM analytics_presentation ORDER BY ord",
    );
    conn.close();
    expect(slots.map((row) => row.slot)).toEqual(["session:s2", "session:s3"]);
  });

  it("stores the warm presentation per slot and keeps its certification fields", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    const session = (id: string, size: number): SessionSnapshot =>
      ({
        focusSessionId: id,
        projectId: "p1",
        projectName: "One",
        breadcrumbs: [],
        nodes: [],
        steps: [],
        compactionMarkers: [],
        ownSummary: {},
        treeTotals: {},
        stepSemantics: "x".repeat(size),
        timeZone: "UTC",
      }) as unknown as SessionSnapshot;
    builder.state.presentation = {
      home: { "24h": { projects: [], usage: {} } as unknown as HomeSnapshot },
      project: [["p1", "7d", { roots: [], usage: {} } as never]],
      // Oldest first; together they exceed the 4 MiB budget by one entry.
      session: [session("s1", 1_500_000), session("s2", 1_500_000), session("s3", 1_500_000)].map(
        (snapshot) => [snapshot.focusSessionId, snapshot] as [string, SessionSnapshot],
      ),
    };
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.savePresentation(builder.state, NOW)).toBe(true);
    const warm = await store.loadPresentation();
    expect(warm?.home["24h"]).toBeDefined();
    expect(warm?.project.map(([id, range]) => `${id}:${range}`)).toEqual(["p1:7d"]);
    expect(warm?.session?.map(([id]) => id)).toEqual(["s2", "s3"]);
    expect(warm?.sourceIdentity).toEqual(builder.state.sourceIdentity);
    expect(warm?.coverage).toEqual(builder.state.extent);
    expect(warm?.frontierAtMs).toBe(NOW);
    expect(warm?.savedAtMs).toBe(NOW);

    // An uncertified write (the index checkpoint is behind) keeps no coverage.
    const uncertified = { ...builder.state, frontierAtMs: 0 };
    delete uncertified.extent;
    await store.savePresentation(uncertified, NOW + 1);
    const after = await store.loadPresentation();
    expect(after?.coverage).toBeUndefined();
    expect(after?.frontierAtMs).toBe(0);
    store.close();
  });

  it("never opens a database file that is a link to another file", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const victim = join(root, "usage-history.sqlite");
    writeFileSync(victim, "not an analytics database");
    linkSync(victim, join(root, "analytics.sqlite"));
    const builder = stateBuilder();
    seed(builder);
    const store = createAnalyticsStore({ snapshotPath });
    expect(await store.saveSnapshot(builder.state, NOW, builder.delta)).toBe(false);
    expect(await store.savePresentation(builder.state, NOW)).toBe(false);
    store.close();
    // Neither written through nor removed by corruption recovery.
    expect(readFileSync(victim, "utf8")).toBe("not an analytics database");
    expect(existsSync(join(root, "analytics.sqlite"))).toBe(true);
  });

  it("imports only the sidecar contract's fields from a legacy sidecar", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    builder.state.presentation = {
      home: { "7d": { projects: [], usage: { timeZone: "UTC" } } as unknown as HomeSnapshot },
      project: [],
    };
    const sidecar = `${snapshotPath}.presentation.json`;
    expect(await writeLegacyAnalyticsPresentation(sidecar, builder.state, NOW)).toBe(true);
    const legacy = JSON.parse(readFileSync(sidecar, "utf8")) as Record<string, unknown>;
    legacy.unexpected = "legacy-only-value";
    (legacy.presentation as Record<string, unknown>).unexpected = "legacy-only-value";
    writeFileSync(sidecar, JSON.stringify(legacy));

    const store = createAnalyticsStore({ snapshotPath });
    expect((await store.loadPresentation())?.home["7d"]).toBeDefined();
    store.close();
    const conn = await openOpenCodeSqliteWritable(join(root, "analytics.sqlite"));
    const stored = conn
      .all<{ value: string }>("SELECT value FROM analytics_meta")
      .concat(conn.all<{ value: string }>("SELECT payload AS value FROM analytics_presentation"));
    conn.close();
    expect(stored.some((row) => row.value.includes("legacy-only-value"))).toBe(false);
  });

  it("yields during a large load and serializes writes queued behind it", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    for (let index = 0; index < 40_000; index += 1) {
      builder.set(rawRow(index % 2 ? "ses_a" : "ses_b", `bulk_${index}`, NOW - index), index);
    }
    const writer = createAnalyticsStore({ snapshotPath });
    await writer.saveSnapshot(builder.state, NOW, builder.delta);
    writer.close();

    const store = createAnalyticsStore({ snapshotPath });
    // The scan hands the event loop back only once its slice clock reports the
    // 50 ms slice spent, so a fast machine reads the whole index in one turn and
    // never suspends: the longest stall then is the load itself, and its ratio
    // to the load's duration moves with the CPU and with machine load. A clock
    // that passes the deadline on every reading ends each 1024-row chunk
    // instead, so the load suspends at a real slice boundary at any speed, and
    // the turns it grants can be counted rather than timed.
    let sliceClock = 0;
    let clockReads = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => {
      clockReads += 1;
      sliceClock += 60;
      return sliceClock;
    });
    let loaded: AnalyticsState | undefined;
    let save: Promise<boolean> | undefined;
    let pendingTurns = 0;
    let readsAtFirstScanTurn = -1;
    let savePendingMidLoad = false;
    try {
      let loadSettled = false;
      let saveSettled = false;
      const load = store.loadSnapshot().finally(() => {
        loadSettled = true;
      });
      // Issued mid-load: it waits for the read transaction instead of failing.
      builder.state.presentation = {
        home: { "24h": { projects: [], usage: {} } as unknown as HomeSnapshot },
        project: [],
      };
      save = store.savePresentation(builder.state, NOW + 1).finally(() => {
        saveSettled = true;
      });
      // Count the turns that run while the load is pending, and record how far
      // the scan had got at the first turn that found it working: the clock is
      // read once at a chunk's start and once at its 1024-row boundary, so a
      // count above zero but below the scan's whole count is a turn between two
      // slices. A scan that never suspends reads every row - and the clock -
      // before the first turn, so there is no such reading.
      pendingTurns = await new Promise<number>((resolve) => {
        let turns = 0;
        const tick = () => {
          if (loadSettled) return resolve(turns);
          turns += 1;
          if (readsAtFirstScanTurn < 0 && clockReads > 0) {
            readsAtFirstScanTurn = clockReads;
            savePendingMidLoad = !saveSettled;
          }
          setImmediate(tick);
        };
        setImmediate(tick);
      });
      loaded = await load;
    } finally {
      clock.mockRestore();
    }
    // The loop got turns while the load was pending, and the first of them saw
    // the scan partway through: an unfinished scan means it had yielded.
    expect(pendingTurns).toBeGreaterThan(0);
    expect(readsAtFirstScanTurn).toBeGreaterThan(0);
    expect(readsAtFirstScanTurn).toBeLessThan(clockReads);
    // That turn came while the save was still queued behind the read.
    expect(savePendingMidLoad).toBe(true);
    expect(await save).toBe(true);
    expect(loaded?.occurrences.size).toBe(40_000);
    expect([...(loaded?.occurrences.keys() ?? [])].slice(0, 2)).toEqual(["bulk_0", "bulk_1"]);
    expect((await store.loadPresentation())?.home["24h"]).toBeDefined();
    store.close();
  });

  it("closes mid-load without failing and then releases the file", async () => {
    const root = tempRoot();
    const snapshotPath = join(root, "analytics-v3.json");
    const builder = stateBuilder();
    for (let index = 0; index < 20_000; index += 1) {
      builder.set(rawRow("ses_a", `bulk_${index}`, NOW - index), index);
    }
    const writer = createAnalyticsStore({ snapshotPath });
    await writer.saveSnapshot(builder.state, NOW, builder.delta);
    writer.close();

    const store = createAnalyticsStore({ snapshotPath });
    // The scan hands the event loop back only once its slice clock reports the
    // 50 ms slice spent, so a fast runner reads every row in one turn and never
    // suspends: close() would land after the load resolved, with the snapshot.
    // A clock that passes the deadline on every reading ends each 1024-row
    // chunk, so the load is suspended at a real yield with its read transaction
    // still open - the only point a caller can close it mid-load.
    let clockReads = 0;
    let sliceClock = 0;
    let atScanStart: () => void = () => undefined;
    const scanStarted = new Promise<void>((resolve) => {
      atScanStart = resolve;
    });
    const clock = vi.spyOn(performance, "now").mockImplementation(() => {
      clockReads += 1;
      sliceClock += 60;
      if (clockReads === 1) atScanStart();
      return sliceClock;
    });
    let settled = false;
    const load = store.loadSnapshot().finally(() => {
      settled = true;
    });
    try {
      await scanStarted;
      // A chunk is read and the load is between slices: it has not settled, so
      // the close lands while the scan is in flight.
      expect(settled).toBe(false);
      // The chunk's deadline and its 1024-row boundary.
      expect(clockReads).toBeGreaterThanOrEqual(2);
      store.close();
      expect(await load).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    expect(await store.saveSnapshot(builder.state, NOW + 1, undefined)).toBe(false);
    rmSync(join(root, "analytics.sqlite"));
    expect(existsSync(join(root, "analytics.sqlite"))).toBe(false);
  });
});
