import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  AnalyticsGroupQuery,
  CostedTokens,
  HomeSnapshot,
  SessionSnapshot,
} from "../src/contracts/dashboard.js";
import { startOfZonedUnit } from "../src/contracts/time-zone.js";
import { createUsageAnalytics, type UsageAnalyticsDataset } from "../src/gui/aggregation.js";
import {
  ANALYTICS_FULL_REPAIR_INTERVAL_MS,
  ANALYTICS_SOURCE_CURSOR_OVERLAP_MS,
  createAnalyticsEngine,
} from "../src/gui/analytics-engine.js";
import type { AnalyticsReader } from "../src/gui/analytics-reader.js";
import {
  ANALYTICS_PRESENTATION_SESSION_LIMIT,
  ANALYTICS_PRESENTATION_VERSION,
  type AnalyticsState,
  decodeAnalyticsPresentation,
  decodeAnalyticsState,
  encodeAnalyticsPresentation,
  loadAnalyticsSnapshot,
  type PersistedAnalyticsState,
  rowKey,
  type WarmAnalyticsPresentation,
} from "../src/gui/analytics-state.js";
import {
  type AnalyticsPersistDelta,
  type AnalyticsStore,
  createAnalyticsStore,
} from "../src/gui/analytics-store.js";
import { resolveHostTimeZone } from "../src/gui/time-zone.js";
import {
  __resetTemporalSnapshotForTests,
  normalizeTemporalSnapshot,
  setTemporalSnapshotForTests,
} from "../src/lib/modelsdev-temporal.js";
import type {
  OpenCodeCompactionMarker,
  OpenCodeMessageRevision,
  OpenCodeProjectInfo,
  OpenCodeRawAssistantRow,
  OpenCodeSessionInfo,
  OpenCodeSourceIdentity,
  OpenCodeStorageSnapshot,
  OpenCodeStorageSnapshotResult,
} from "../src/lib/opencode-storage.js";
import {
  encodeAnalyticsState,
  readLegacyAnalyticsPresentation,
  writeLegacyAnalyticsPresentation,
  writeLegacyAnalyticsSnapshot,
} from "./helpers/legacy-analytics-files.js";

const capturedDatasets = vi.hoisted((): UsageAnalyticsDataset[] => []);

/**
 * Production analytics always runs in the host calendar zone, so every fixture
 * that must be accepted by the engine's cache has to carry that same zone.
 */
const HOST_ZONE = resolveHostTimeZone();
const analytics = (dataset: UsageAnalyticsDataset) =>
  createUsageAnalytics(dataset, { timeZone: HOST_ZONE });

vi.mock("../src/gui/aggregation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/gui/aggregation.js")>();
  return {
    ...actual,
    createUsageAnalytics: (dataset: UsageAnalyticsDataset, options?: { timeZone?: string }) => {
      capturedDatasets.push(dataset);
      return actual.createUsageAnalytics(dataset, options);
    },
  };
});

const NOW = Date.parse("2026-10-19T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const INTERVAL = 600_000;

interface ReaderCall {
  method:
    | "withSnapshot"
    | "loadSessions"
    | "loadProjects"
    | "loadRevisions"
    | "loadRevisionFrontier"
    | "loadCompletedRows"
    | "loadCompactions";
  params?: Record<string, unknown>;
}

interface FakeDb {
  sessions: Record<string, OpenCodeSessionInfo>;
  projects: Record<string, OpenCodeProjectInfo>;
  rows: OpenCodeRawAssistantRow[];
  updatedAt: Map<string, number | null>;
  revisionOverrides: Map<string, Partial<OpenCodeMessageRevision>>;
  extraRevisions: OpenCodeMessageRevision[];
  /** Assistant reply linkage exposed through the revision projection. */
  parentIDs: Map<string, string>;
  compactions: OpenCodeCompactionMarker[];
  identity: OpenCodeSourceIdentity;
  status: "ok" | "missing" | "unreadable";
  updatedAtAvailable: boolean;
  /** Optional cheap source signature; absent keeps legacy scan behavior. */
  changeSignature?: string;
}

function session(
  id: string,
  projectID: string,
  extra: Partial<OpenCodeSessionInfo> = {},
): OpenCodeSessionInfo {
  return {
    id,
    projectID,
    title: id,
    time: { created: NOW - 2 * HOUR, updated: NOW - HOUR },
    ...extra,
  };
}

function row(
  sessionID: string,
  messageID: string,
  atMs: number,
  tokens: { input?: number; output?: number; cacheRead?: number } = {},
  extra: Partial<OpenCodeRawAssistantRow> = {},
): OpenCodeRawAssistantRow {
  return {
    sessionID,
    messageID,
    createdAtMs: atMs,
    completedAtMs: atMs,
    tokens: {
      input: tokens.input ?? 100,
      output: tokens.output ?? 10,
      reasoning: 0,
      cacheRead: tokens.cacheRead ?? 0,
      cacheWrite: 0,
    },
    providerID: "openai",
    modelID: "gpt-5",
    cost: 1,
    ...extra,
  };
}

function identity(overrides: Partial<OpenCodeSourceIdentity> = {}): OpenCodeSourceIdentity {
  return {
    dbPath: "/db",
    exists: true,
    status: "ok",
    realPath: "/db",
    device: "1",
    inode: "10",
    birthtimeMs: 200,
    schemaToken: "session_v2(a)|session_message(a)",
    sizeBytes: 100,
    mtimeMs: 100,
    ...overrides,
  };
}

function baseDb(): FakeDb {
  const rows = [
    row("ses_root", "msg_a", NOW - HOUR, { input: 100 }),
    row("ses_child", "msg_a_fork", NOW - HOUR, { input: 100 }),
    row("ses_root", "msg_b", NOW - HOUR, { input: 200 }),
    row("ses_other", "msg_o", NOW - HOUR, { input: 400 }),
    row("ses_other", "msg_old", NOW - 2 * DAY, { input: 800 }),
  ];
  const updatedAt = new Map<string, number | null>();
  for (const entry of rows)
    updatedAt.set(rowKey(entry.sessionID, entry.messageID), entry.completedAtMs);
  return {
    sessions: {
      ses_root: session("ses_root", "p1"),
      ses_child: session("ses_child", "p1", { parentID: "ses_root" }),
      ses_other: session("ses_other", "p2"),
    },
    projects: {
      p1: { id: "p1", name: "Project One", directories: [], worktrees: [] },
      p2: { id: "p2", name: "Project Two", directories: [], worktrees: [] },
    },
    rows,
    updatedAt,
    revisionOverrides: new Map(),
    extraRevisions: [],
    parentIDs: new Map(),
    compactions: [{ sessionId: "ses_root", atMs: NOW - HOUR, messageId: "msg_c" }],
    identity: identity(),
    status: "ok",
    updatedAtAvailable: true,
  };
}

function createFakeReader(db: FakeDb, calls: ReaderCall[]): AnalyticsReader {
  const revisionsFor = (
    sessionIds?: readonly string[],
    messageIds?: readonly string[],
  ): OpenCodeMessageRevision[] => {
    const revisions: OpenCodeMessageRevision[] = [];
    for (const entry of db.rows) {
      const key = rowKey(entry.sessionID, entry.messageID);
      const revision: OpenCodeMessageRevision = {
        messageID: entry.messageID,
        sessionID: entry.sessionID,
        type: "assistant",
        createdAtMs: entry.createdAtMs,
        updatedAtMs: db.updatedAt.get(key) ?? null,
        completedAtMs: entry.completedAtMs,
        ...db.revisionOverrides.get(entry.messageID),
      };
      if (db.parentIDs.has(entry.messageID)) {
        revision.parentID = db.parentIDs.get(entry.messageID);
      }
      revisions.push(revision);
    }
    revisions.push(...db.extraRevisions);
    let filtered = revisions;
    if (sessionIds !== undefined) {
      const set = new Set(sessionIds);
      filtered = filtered.filter((revision) => set.has(revision.sessionID));
    }
    if (messageIds !== undefined) {
      const set = new Set(messageIds);
      filtered = filtered.filter((revision) => set.has(revision.messageID));
    }
    return filtered;
  };

  function completedRows(params: {
    createdSinceMs?: number;
    completedSinceMs?: number;
    completedUntilMs?: number;
    completedAtTimes?: readonly number[];
    sessionIDs?: readonly string[];
    messageIDs?: readonly string[];
  }): OpenCodeRawAssistantRow[] {
    let rows = [...db.rows];
    if (params.createdSinceMs !== undefined) {
      rows = rows.filter((entry) => entry.createdAtMs >= params.createdSinceMs!);
    }
    if (params.messageIDs) {
      const ids = new Set(params.messageIDs);
      rows = rows.filter((entry) => ids.has(entry.messageID));
    }
    if (params.sessionIDs) {
      const ids = new Set(params.sessionIDs);
      rows = rows.filter((entry) => ids.has(entry.sessionID));
    }
    const atTimes = params.completedAtTimes;
    if (atTimes) {
      const times = new Set(atTimes);
      rows = rows.filter((entry) => times.has(entry.completedAtMs));
    }
    const sinceMs = params.completedSinceMs;
    if (sinceMs !== undefined) {
      rows = rows.filter((entry) => entry.completedAtMs >= sinceMs);
    }
    const untilMs = params.completedUntilMs;
    if (untilMs !== undefined) {
      rows = rows.filter((entry) => entry.completedAtMs <= untilMs);
    }
    rows.sort(
      (a, b) => a.completedAtMs - b.completedAtMs || a.messageID.localeCompare(b.messageID),
    );
    return rows.map((entry) => ({
      ...entry,
      ...(db.updatedAtAvailable
        ? { updatedAtMs: db.updatedAt.get(rowKey(entry.sessionID, entry.messageID)) ?? null }
        : {}),
    }));
  }

  return {
    async withSnapshot<T>(
      read: (snapshot: OpenCodeStorageSnapshot) => T | Promise<T>,
    ): Promise<OpenCodeStorageSnapshotResult<T>> {
      calls.push({ method: "withSnapshot" });
      if (db.status !== "ok") return { status: db.status };
      const snapshot: OpenCodeStorageSnapshot = {
        dbPath: db.identity.dbPath,
        identity: structuredClone(db.identity),
        changeSignature: db.changeSignature,
        readAllSessionsIndex: () => {
          calls.push({ method: "loadSessions" });
          return structuredClone(db.sessions);
        },
        readProjectsIndex: () => {
          calls.push({ method: "loadProjects" });
          return structuredClone(db.projects);
        },
        readCompletedAssistantRows: (params = {}) => {
          calls.push({
            method: "loadCompletedRows",
            params: {
              ...(params.messageIDs === undefined ? {} : { messageIDs: [...params.messageIDs] }),
              ...(params.sessionIDs === undefined ? {} : { sessionIDs: [...params.sessionIDs] }),
              ...(params.completedSinceMs === undefined
                ? {}
                : { sinceMs: params.completedSinceMs }),
              ...(params.completedUntilMs === undefined
                ? {}
                : { untilMs: params.completedUntilMs }),
              ...(params.completedAtTimes === undefined
                ? {}
                : { completedAtTimes: [...params.completedAtTimes] }),
            },
          });
          return completedRows(params);
        },
        readCompactionMarkers: (params = {}) => {
          calls.push({
            method: "loadCompactions",
            params: { sessionIds: [...(params.sessionIDs ?? [])] },
          });
          const ids = new Set(params.sessionIDs ?? []);
          return db.compactions.filter((marker) => ids.has(marker.sessionId));
        },
        readMessageRevisions: (params = {}) => {
          calls.push({
            method: "loadRevisions",
            params: {
              ...(params.sessionIDs === undefined ? {} : { sessionIDs: params.sessionIDs }),
              ...(params.messageIDs === undefined ? {} : { messageIDs: params.messageIDs }),
              ...(params.updatedSinceMs === undefined
                ? {}
                : { updatedSinceMs: params.updatedSinceMs }),
            },
          });
          let revisions = revisionsFor(params.sessionIDs, params.messageIDs);
          const updatedSinceMs = params.updatedSinceMs;
          if (db.updatedAtAvailable && updatedSinceMs !== undefined) {
            revisions = revisions.filter(
              (revision) => revision.updatedAtMs === null || revision.updatedAtMs >= updatedSinceMs,
            );
          }
          return {
            available: true,
            updatedAtAvailable: db.updatedAtAvailable,
            completedAtAvailable: true,
            revisions,
          };
        },
        readMessageRevisionFrontier: () => {
          calls.push({ method: "loadRevisionFrontier" });
          if (!db.updatedAtAvailable) {
            return { available: true, updatedAtAvailable: false, maxUpdatedAtMs: null };
          }
          let maxUpdatedAtMs: number | null = null;
          for (const revision of revisionsFor()) {
            if (
              revision.updatedAtMs !== null &&
              (maxUpdatedAtMs === null || revision.updatedAtMs > maxUpdatedAtMs)
            ) {
              maxUpdatedAtMs = revision.updatedAtMs;
            }
          }
          return { available: true, updatedAtAvailable: true, maxUpdatedAtMs };
        },
      };
      return { status: "ok", value: await read(snapshot) };
    },
  };
}

interface Harness {
  engine: ReturnType<typeof createAnalyticsEngine>;
  calls: ReaderCall[];
  db: FakeDb;
  setNow(value: number): void;
  savedStates: AnalyticsState[];
  savedPresentations: WarmAnalyticsPresentation[];
  generations: number[];
}

function harness(
  db: FakeDb,
  overrides: {
    now?: number;
    reader?: AnalyticsReader;
    loadSnapshot?: () => Promise<AnalyticsState | undefined>;
    saveSnapshot?: (path: string, state: AnalyticsState, savedAtMs: number) => Promise<boolean>;
    loadPresentation?: () => Promise<WarmAnalyticsPresentation | undefined>;
    savePresentation?: (path: string, state: AnalyticsState, savedAtMs: number) => Promise<boolean>;
    fullRepairIntervalMs?: number;
  } = {},
): Harness {
  const calls: ReaderCall[] = [];
  const reader = overrides.reader ?? createFakeReader(db, calls);
  let nowMs = overrides.now ?? NOW;
  const savedStates: AnalyticsState[] = [];
  const savedPresentations: WarmAnalyticsPresentation[] = [];
  const generations: number[] = [];
  const engine = createAnalyticsEngine({
    reader,
    now: () => nowMs,
    refreshIntervalMs: INTERVAL,
    ...(overrides.fullRepairIntervalMs === undefined
      ? {}
      : { fullRepairIntervalMs: overrides.fullRepairIntervalMs }),
    snapshotPath: "memory.json",
    onGeneration: (value) => generations.push(value),
    loadSnapshot: overrides.loadSnapshot ?? (async () => undefined),
    saveSnapshot:
      overrides.saveSnapshot ??
      (async (_path, state) => {
        savedStates.push(cloneState(state));
        return true;
      }),
    loadPresentation: overrides.loadPresentation ?? (async () => undefined),
    savePresentation:
      overrides.savePresentation ??
      (async (_path, state, savedAtMs) => {
        if (state.presentation) {
          savedPresentations.push({
            ...structuredClone(state.presentation),
            ...(state.sourceIdentity
              ? { sourceIdentity: structuredClone(state.sourceIdentity) }
              : {}),
            savedAtMs,
            frontierAtMs: state.frontierAtMs,
            ...(state.extent ? { coverage: { ...state.extent } } : {}),
          });
        }
        return true;
      }),
  });
  return {
    engine,
    calls,
    db,
    setNow: (value) => {
      nowMs = value;
    },
    savedStates,
    savedPresentations,
    generations,
  };
}

const sessionAgentCases = ["session-authority", undefined];
it.each(
  sessionAgentCases,
)("keeps node agents through cold, sidecar and compact reload (%s)", async (sessionAgent) => {
  const db = baseDb();
  db.sessions.ses_root!.agent = sessionAgent;
  const expectedRootAgent = sessionAgent ?? "message-fallback";
  db.rows.find((entry) => entry.messageID === "msg_b")!.agent = "message-fallback";
  db.rows.push(row("ses_child", "msg_child", NOW - 1000, { input: 7 }, { agent: "child-agent" }));
  const first = harness(db);
  const cold = await first.engine.session("ses_root");
  expect(cold.nodes.map((node) => node.agent)).toEqual([expectedRootAgent, "child-agent"]);
  expect((await first.engine.session("ses_child")).nodes[0]?.agent).toBe("child-agent");
  await first.engine.close();
  const persisted = decodeAnalyticsState(
    JSON.parse(JSON.stringify(encodeAnalyticsState(first.savedStates.at(-1)!, NOW))),
  )!;
  const warm = decodeAnalyticsPresentation(
    JSON.parse(
      JSON.stringify(
        encodeAnalyticsPresentation(
          { ...persisted, presentation: first.savedPresentations.at(-1)! },
          NOW,
        ),
      ),
    ),
  )!;
  const second = harness(db, {
    loadSnapshot: async () => structuredClone(persisted),
    loadPresentation: async () => structuredClone(warm),
  });
  const cached = await second.engine.session("ses_root");
  expect(cached.nodes.map((node) => node.agent)).toEqual([expectedRootAgent, "child-agent"]);
  expect(cached.treeTotals).toEqual(cold.treeTotals);
  await second.engine.close();
  const third = harness(db, { loadSnapshot: async () => structuredClone(persisted) });
  const rebuilt = await third.engine.session("ses_root");
  expect(rebuilt.nodes.map((node) => node.agent)).toEqual([expectedRootAgent, "child-agent"]);
  expect(rebuilt.treeTotals).toEqual(cold.treeTotals);
  // Agent-only metadata edits must invalidate DTOs even without timestamp churn.
  db.sessions.ses_root!.agent = "new-authority";
  third.setNow(NOW + INTERVAL + 1);
  await third.engine.refresh();
  expect((await third.engine.session("ses_root")).nodes[0]?.agent).toBe("new-authority");
  await third.engine.close();
});

class TrackingMap<K, V> extends Map<K, V> {
  valuesReads = 0;
  keysReads = 0;
  entriesReads = 0;
  iteratorReads = 0;

  reset(): void {
    this.valuesReads = 0;
    this.keysReads = 0;
    this.entriesReads = 0;
    this.iteratorReads = 0;
  }

  override values() {
    this.valuesReads += 1;
    return super.values();
  }

  override keys() {
    this.keysReads += 1;
    return super.keys();
  }

  override entries() {
    this.entriesReads += 1;
    return super.entries();
  }

  override [Symbol.iterator]() {
    this.iteratorReads += 1;
    return super[Symbol.iterator]();
  }
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Produces a persisted index with 705 tokens and an older warm DTO with 700,
 * both from the same synthetic source identity. Tests can then change/remove
 * the sidecar token to exercise restart reattachment.
 */
async function warmRestartFixture(): Promise<{
  db: FakeDb;
  persisted: AnalyticsState;
  warm: WarmAnalyticsPresentation;
}> {
  const db = baseDb();
  const first = harness(db);
  await first.engine.home("24h");
  await flushAsync();
  const presentation = first.savedPresentations[first.savedPresentations.length - 1];
  if (!presentation) throw new Error("expected a warm presentation");
  const warm: WarmAnalyticsPresentation = {
    ...structuredClone(presentation),
    sourceIdentity: db.identity,
  };
  db.rows.push(row("ses_root", "msg_restart", NOW - 30 * 60_000, { input: 5 }));
  // Make the persisted index newer than the sidecar.
  first.setNow(NOW + 60_000);
  await first.engine.refresh();
  await flushAsync();
  const saved = first.savedStates[first.savedStates.length - 1];
  if (!saved) throw new Error("expected a persisted state");
  const persisted = cloneState(saved);
  await first.engine.close();
  return { db, persisted, warm };
}

function cloneState(state: AnalyticsState): AnalyticsState {
  const encoded = encodeAnalyticsState(state, state.frontierAtMs);
  const decoded = decodeAnalyticsState(JSON.parse(JSON.stringify(encoded)) as unknown);
  if (!decoded) throw new Error("state clone failed");
  return decoded;
}

function datasetOf(db: FakeDb): UsageAnalyticsDataset {
  return {
    sessions: structuredClone(db.sessions),
    projects: structuredClone(db.projects),
    messages: [...db.rows],
    compactions: [...db.compactions],
  };
}

function homeFromDataset(db: FakeDb, range: "24h" | "7d" | "30d"): HomeSnapshot {
  const evaluation = analytics(datasetOf(db)).home(range, NOW);
  return {
    generatedAtMs: NOW,
    range,
    stale: false,
    providers: { cards: [], enabledProviders: [], polledAtMs: NOW },
    usage: { ...evaluation.usage, stale: false },
    projects: evaluation.projects,
  };
}

function sidecarSession(sessionId: string): SessionSnapshot {
  const tokens = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    apiEquivalentCostUsd: null,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
  return {
    focusSessionId: sessionId,
    timeZone: HOST_ZONE,
    projectId: "p1",
    projectName: "Project One",
    breadcrumbs: [{ sessionId, title: sessionId, isFocus: true }],
    nodes: [],
    steps: [],
    compactionMarkers: [],
    ownSummary: { ...tokens, stepCount: 0 },
    treeTotals: tokens,
    stepSemantics: "test",
  };
}

function fullReads(calls: ReaderCall[], afterIndex = 0): ReaderCall[] {
  return calls
    .slice(afterIndex)
    .filter(
      (call) =>
        call.method === "loadCompletedRows" &&
        call.params?.messageIDs === undefined &&
        call.params?.sessionIDs === undefined &&
        call.params?.completedAtTimes === undefined,
    );
}

describe("analytics engine: rollup views and coverage", () => {
  it("returns provisional 7d, then replaces it after the exact build without certifying the provisional", async () => {
    const db = baseDb();
    db.rows.push(
      row("ses_root", "msg_cross", NOW - 8 * DAY, { input: 33 }, { completedAtMs: NOW - HOUR }),
    );
    const calls: ReaderCall[] = [];
    const base = createFakeReader(db, calls);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    const reader: AnalyticsReader = {
      withSnapshot: async (read) => {
        reads += 1;
        if (reads > 1) await gate;
        return base.withSnapshot(read);
      },
    };
    const { engine, savedStates, savedPresentations, generations } = harness(db, { reader });
    const provisional = await engine.home("7d");
    expect(provisional.stale).toBe(true);
    expect(provisional.usage.stale).toBe(true);
    expect(provisional.usage.totals.input).toBe(1500);
    expect(savedStates).toHaveLength(0);
    expect(savedPresentations).toHaveLength(0);
    const exactPromise = engine.home("7d", true);
    release();
    const exact = await exactPromise;
    expect(generations.length).toBeGreaterThan(0);
    expect(exact.stale).toBe(false);
    expect(exact.usage.totals.input).toBe(1533);
    await engine.close();
  });

  it("rebuilds provisional 7d after restart before any exact result is persisted", async () => {
    const db = baseDb();
    const first = harness(db);
    expect((await first.engine.home("7d")).provisional).toBe(true);
    await first.engine.close();
    expect(first.savedStates).toHaveLength(0);
    expect(first.savedPresentations).toHaveLength(0);
    const restarted = harness(db);
    expect((await restarted.engine.home("7d")).provisional).toBe(true);
    expect((await restarted.engine.home("7d", true)).stale).toBe(false);
    await restarted.engine.close();
  });
  it("returns an empty-provider HomeSnapshot and exact bucket sums", async () => {
    const db = baseDb();
    db.rows.push(row("ses_root", "msg_edge", NOW - DAY, { input: 1_000 }));
    db.rows.push(row("ses_root", "msg_before", NOW - DAY - 1, { input: 9_999 }));
    const { engine, calls } = harness(db);

    const home = await engine.home("24h");

    expect(home.providers).toEqual({ cards: [], enabledProviders: [], polledAtMs: NOW });
    expect(home.range).toBe("24h");
    expect(home.usage.totals.input).toBe(1_700);
    expect(home.usage.stepCount).toBe(4);
    const bucketSum = home.usage.buckets.reduce((total, bucket) => total + bucket.tokens.input, 0);
    expect(bucketSum).toBe(home.usage.totals.input);
    // One source transaction per refresh; all reads are inside it.
    expect(calls.filter((call) => call.method === "withSnapshot")).toHaveLength(1);
  });

  it("does not reset or reread everything when only size/mtime change", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    const baseline = calls.length;

    db.identity = identity({ sizeBytes: 999_999, mtimeMs: 999_999 });
    const target = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!target) throw new Error("msg_o missing");
    target.tokens.input = 401;
    db.updatedAt.set(rowKey("ses_other", "msg_o"), NOW);
    await engine.refresh();
    const home = await engine.home("24h");

    expect(home.usage.totals.input).toBe(701);
    expect(fullReads(calls, baseline)).toHaveLength(0);
    const idFetch = calls
      .slice(baseline)
      .find((call) => call.method === "loadCompletedRows" && call.params?.messageIDs);
    expect(idFetch?.params?.messageIDs).toEqual(["msg_o"]);
  });

  it("extends historical extent without rereading covered parts", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);

    await engine.home("24h");
    const afterFirst = calls.length;
    await engine.home("7d");

    const reads = calls
      .slice(afterFirst)
      .filter(
        (call) =>
          call.method === "loadCompletedRows" &&
          call.params?.messageIDs === undefined &&
          call.params?.sessionIDs === undefined,
      );
    expect(reads).toHaveLength(1);
    expect(reads[0]?.params).toMatchObject({ sinceMs: NOW - 7 * DAY, untilMs: NOW - DAY });
  });

  it("does not reread covered bounded ranges after a lifetime extent", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db);

    await engine.home("lifetime");
    const baseline = calls.length;
    // Force real refreshes (not just DTO derivation) for bounded ranges while
    // the stored extent already reaches the beginning of history.
    setNow(NOW + INTERVAL + 1);
    await engine.home("24h");
    await engine.home("7d");
    await engine.home("30d");
    await engine.refresh();

    expect(
      calls.slice(baseline).filter((call) => call.method === "loadCompletedRows"),
    ).toHaveLength(0);
  });

  it("reads lifetime only when requested", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    const home = await engine.home("lifetime");
    expect(home.usage.totals.input).toBe(1_500);
    const reads = calls.filter((call) => call.method === "loadCompletedRows");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.params).not.toHaveProperty("sinceMs");
  });

  /**
   * The measured P0: opening a project re-read every message payload of that
   * project (124 s on a real 7.6 GB source, 141 s after a restart) before it
   * returned its first frame, even though the loaded index already held those
   * rows. A scoped refresh may still run - it certifies the window - but it runs
   * behind a stale answer instead of in front of it.
   */
  it("answers a project from the loaded index without reading its payloads", async () => {
    const db = baseDb();
    const first = harness(db);
    await first.engine.home("7d");
    await first.engine.project("p1", "7d");
    await flushAsync();
    const saved = first.savedStates[first.savedStates.length - 1];
    if (!saved) throw new Error("expected a persisted index");
    const persisted = cloneState(saved);
    await first.engine.close();

    const calls: ReaderCall[] = [];
    const second = harness(db, {
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => cloneState(persisted),
    });
    calls.length = 0;
    const project = await second.engine.project("p1", "7d");
    // Nothing was read before the answer went out...
    expect(calls.filter((call) => call.method === "loadCompletedRows")).toHaveLength(0);
    // Derived, not certified: the answer says so instead of claiming freshness.
    expect(project.stale).toBe(true);
    expect(project.usage.stale).toBe(true);
    expect(project.totals.input).toBeGreaterThan(0);
    // ...and the certification read still happens, behind that answer.
    await flushAsync();
    expect(calls.filter((call) => call.method === "loadCompletedRows").length).toBeGreaterThan(0);
    await second.engine.close();
  });

  /**
   * The reopen half of the P0: a sidecar saved after the index cannot certify
   * coverage, so the project read used to run in front of the first frame even
   * though the loaded extent already covered the requested window.
   */
  it("answers a project from a covering index when the sidecar is newer", async () => {
    const db = baseDb();
    const first = harness(db);
    await first.engine.home("24h");
    await flushAsync();
    const saved = first.savedStates[first.savedStates.length - 1];
    if (!saved) throw new Error("expected a persisted index");
    const presentation = first.savedPresentations[first.savedPresentations.length - 1];
    if (!presentation) throw new Error("expected a persisted presentation");
    const persisted = cloneState(saved);
    await first.engine.close();
    const newerSidecar: WarmAnalyticsPresentation = {
      ...structuredClone(presentation),
      sourceIdentity: db.identity,
      savedAtMs: NOW + 60_000,
    };

    const calls: ReaderCall[] = [];
    const second = harness(db, {
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => structuredClone(newerSidecar),
    });
    calls.length = 0;
    // The shape under test: an index that already covers the window, and a
    // sidecar saved after it, so nothing certifies coverage yet.
    expect(persisted.extent).toEqual({ sinceMs: NOW - 24 * HOUR, untilMs: NOW });
    expect(persisted.frontierAtMs).toBe(NOW);
    const project = await second.engine.project("p1", "24h");
    expect(calls.filter((call) => call.method === "loadCompletedRows")).toHaveLength(0);
    expect(project.stale).toBe(true);
    expect(project.totals.input).toBe(300);
    // The scoped read that certifies this window still runs, behind that frame.
    await flushAsync();
    expect(
      calls.some(
        (call) =>
          call.method === "loadCompletedRows" &&
          Array.isArray(call.params?.sessionIDs) &&
          (call.params.sessionIDs as string[]).includes("ses_root"),
      ),
    ).toBe(true);
    await second.engine.close();
  });

  it("matches createUsageAnalytics exactly on a mixed dataset", async () => {
    const db = baseDb();
    db.rows.push(row("ses_other", "msg_tie", NOW - HOUR, { input: 7 }));
    const { engine } = harness(db);

    await engine.home("7d");
    const expectedHome = analytics(datasetOf(db)).home("7d", NOW);
    const home = await engine.home("7d");
    expect(home.usage.totals).toEqual(expectedHome.usage.totals);
    expect(home.usage.buckets.map((bucket) => bucket.tokens)).toEqual(
      expectedHome.usage.buckets.map((bucket) => bucket.tokens),
    );
    expect(home.projects).toEqual(expectedHome.projects);

    const expectedProject = analytics(datasetOf(db)).project("p1", "7d", NOW);
    const project = await engine.project("p1", "7d");
    expect(project.totals).toEqual(expectedProject.totals);
    expect(project.roots).toEqual(expectedProject.roots);
    expect(project.usage.totals).toEqual(expectedProject.usage.totals);

    const expectedSession = analytics(datasetOf(db)).session("ses_root");
    const sessionSnapshot = await engine.session("ses_root");
    expect(sessionSnapshot).toEqual(expectedSession);
  });
});

describe("analytics engine: revision reconciliation", () => {
  it("detects edits, insertions, and deletions without session metadata changes", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    await engine.home("24h");

    const edited = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!edited) throw new Error("msg_b missing");
    edited.tokens.input = 500;
    db.updatedAt.set(rowKey("ses_root", "msg_b"), NOW);
    db.rows.push(row("ses_root", "msg_new", NOW - 30 * 60_000, { input: 50 }));
    await engine.refresh();
    const afterEdit = await engine.home("24h");
    expect(afterEdit.usage.totals.input).toBe(1_050);

    // Deletions have no timestamp tombstone in the source; the approved policy
    // only removes them during the rare full reconciliation.
    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_b");
    setNow(NOW + 1);
    await engine.refresh();
    const afterDelete = await engine.home("24h");
    expect(afterDelete.usage.stepCount).toBe(3);
  });

  it("matches a fresh projection after mixed new, edited, deleted, and unchanged rows", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    await engine.home("24h");
    await engine.project("p1", "24h");
    await engine.session("ses_root");

    const edited = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!edited) throw new Error("msg_b missing");
    edited.tokens.input = 500;
    db.updatedAt.set(rowKey("ses_root", "msg_b"), NOW);
    const added = row("ses_root", "msg_new", NOW - 30 * 60_000, { input: 50 });
    db.rows.push(added);
    db.updatedAt.set(rowKey(added.sessionID, added.messageID), added.completedAtMs);
    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_o");

    setNow(NOW + 1);
    await engine.refresh();

    const expected = analytics(datasetOf(db));
    expect((await engine.home("24h")).usage.totals).toEqual(
      expected.home("24h", NOW + 1).usage.totals,
    );
    expect((await engine.project("p1", "24h")).totals).toEqual(
      expected.project("p1", "24h", NOW + 1).totals,
    );
    expect(await engine.session("ses_root")).toEqual(expected.session("ses_root"));
    await engine.close();
  });

  it("fetches only changed message ids after an ordinary write (no full payload reread)", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    const baseline = calls.length;

    const rowToEdit = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!rowToEdit) throw new Error("msg_o missing");
    rowToEdit.tokens.input = 401;
    db.updatedAt.set(rowKey("ses_other", "msg_o"), NOW);
    await engine.refresh();
    await engine.home("24h");

    expect(fullReads(calls, baseline)).toHaveLength(0);
    const idFetches = calls
      .slice(baseline)
      .filter((call) => call.method === "loadCompletedRows" && call.params?.messageIDs);
    expect(idFetches).toHaveLength(1);
    expect(idFetches[0]?.params?.messageIDs).toEqual(["msg_o"]);
  });

  it("does not refetch bulk rows after a range extension", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    await engine.home("7d");
    const baseline = calls.length;
    await engine.refresh();
    const newCalls = calls.slice(baseline);
    expect(fullReads(calls, baseline)).toHaveLength(0);
    expect(
      newCalls.filter(
        (call) => call.method === "loadCompletedRows" && call.params?.messageIDs !== undefined,
      ),
    ).toHaveLength(0);
    await engine.close();
  });

  it("drops contributions when completion or type reverses", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    const before = await engine.home("24h");
    expect(before.usage.totals.input).toBe(700);

    // Both physical copies of the msg_a fingerprint become assistant-unfinished.
    db.revisionOverrides.set("msg_a", { type: "assistant", completedAtMs: null });
    db.revisionOverrides.set("msg_a_fork", { type: "assistant", completedAtMs: null });
    await engine.refresh();
    const afterUnfinished = await engine.home("24h");
    expect(afterUnfinished.usage.totals.input).toBe(600);
    expect(afterUnfinished.usage.stepCount).toBe(2);

    // The remaining msg_b row changes from assistant to a non-assistant type.
    db.revisionOverrides.set("msg_b", { type: "user" });
    await engine.refresh();
    const afterTypeChange = await engine.home("24h");
    expect(afterTypeChange.usage.totals.input).toBe(400);
    expect(afterTypeChange.usage.stepCount).toBe(1);
  });

  it("removes an old contribution when a changed id yields no replacement payload", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    await engine.home("24h");

    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_b");
    // The revision still reports a changed completion time, but the completed
    // payload reader yields no row for that id.
    db.extraRevisions.push({
      messageID: "msg_b",
      sessionID: "ses_root",
      type: "assistant",
      createdAtMs: NOW - HOUR,
      updatedAtMs: null,
      completedAtMs: NOW - 2 * HOUR,
    });
    await engine.refresh();
    const after = await engine.home("24h");
    expect(after.usage.totals.input).toBe(500);
    expect(after.usage.stepCount).toBe(2);
  });

  it("promotes the remaining fork copy when the owner is deleted", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    const before = await engine.home("24h");
    expect(before.usage.totals.input).toBe(700);

    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_a");
    setNow(NOW + 1);
    await engine.refresh();
    const after = await engine.home("24h");
    expect(after.usage.totals.input).toBe(700);
    expect(after.usage.stepCount).toBe(3);
  });

  it("full repair rereads cached owners outside the global extent after restart", async () => {
    const db = baseDb();
    const oldAt = NOW - 2 * DAY;
    db.sessions.ses_old_a = session("ses_old_a", "p1");
    db.sessions.ses_old_b = session("ses_old_b", "p1");
    const owner = row("ses_old_a", "msg_old_owner", oldAt, { input: 100 });
    const fork = row("ses_old_b", "msg_old_fork", oldAt, { input: 100 });
    db.rows.push(owner, fork);
    db.updatedAt.set(rowKey("ses_old_a", "msg_old_owner"), oldAt);
    db.updatedAt.set(rowKey("ses_old_b", "msg_old_fork"), oldAt);

    const first = harness(db);
    await first.engine.home("24h");
    await first.engine.project("p1", "7d");
    await flushAsync();
    const saved = first.savedStates[first.savedStates.length - 1];
    if (!saved) throw new Error("expected a persisted index");
    expect(saved.occurrences.has("msg_old_owner")).toBe(true);
    expect(saved.occurrences.has("msg_old_fork")).toBe(true);
    const persisted = cloneState(saved);
    await first.engine.close();

    owner.tokens.input = 999;
    // Deliberately leave the source timestamp unchanged: only a payload read
    // can see this edit.
    const states: AnalyticsState[] = [];
    const repairCalls: ReaderCall[] = [];
    const second = createAnalyticsEngine({
      reader: createFakeReader(db, repairCalls),
      now: () => NOW + 1,
      refreshIntervalMs: INTERVAL,
      fullRepairIntervalMs: 1,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => undefined,
      saveSnapshot: async (_path, state) => {
        states.push(cloneState(state));
        return true;
      },
      savePresentation: async () => true,
    });

    await second.home("24h");
    await second.refresh();
    await flushAsync();
    const repaired = states[states.length - 1];
    const ownerOccurrence = repaired?.occurrences.get("msg_old_owner");
    const forkOccurrence = repaired?.occurrences.get("msg_old_fork");
    if (!repaired || !ownerOccurrence || !forkOccurrence) {
      throw new Error("expected repaired occurrences");
    }
    expect(
      repairCalls.some(
        (call) =>
          call.method === "loadCompletedRows" &&
          call.params?.messageIDs?.includes("msg_old_owner") === true,
      ),
    ).toBe(true);
    expect(repaired.fingerprints[ownerOccurrence.fingerprintIndex]?.[4]).toBe(999);
    expect(repaired.fingerprints[forkOccurrence.fingerprintIndex]?.[4]).toBe(100);
    await second.close();
  });

  it("repairs cached scope-only owners on the first global baseline", async () => {
    const db = baseDb();
    const oldAt = NOW - 10 * DAY;
    db.sessions.ses_old_a = session("ses_old_a", "p1");
    db.sessions.ses_old_b = session("ses_old_b", "p1");
    const owner = row("ses_old_a", "msg_baseline_owner", oldAt, { input: 100 });
    const fork = row("ses_old_b", "msg_baseline_fork", oldAt, { input: 100 });
    db.rows.push(owner, fork);
    db.updatedAt.set(rowKey("ses_old_a", "msg_baseline_owner"), oldAt);
    db.updatedAt.set(rowKey("ses_old_b", "msg_baseline_fork"), oldAt);

    const first = harness(db);
    await first.engine.project("p1", "lifetime");
    await flushAsync();
    const saved = first.savedStates[first.savedStates.length - 1];
    if (!saved) throw new Error("expected a scope-only compact snapshot");
    expect(saved.extent).toBeUndefined();
    expect(saved.occurrences.has("msg_baseline_owner")).toBe(true);
    const persisted = cloneState(saved);
    await first.engine.close();

    owner.tokens.input = 999;
    // The source timestamp deliberately stays unchanged; only the full cached
    // payload read can observe the edit.
    const states: AnalyticsState[] = [];
    const calls: ReaderCall[] = [];
    const second = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 1,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => undefined,
      saveSnapshot: async (_path, state) => {
        states.push(cloneState(state));
        return true;
      },
      savePresentation: async () => true,
    });

    await second.home("7d");
    await flushAsync();
    expect(
      calls.some(
        (call) =>
          call.method === "loadCompletedRows" &&
          call.params?.messageIDs?.includes("msg_baseline_owner") === true,
      ),
    ).toBe(true);
    const repaired = states[states.length - 1];
    const ownerOccurrence = repaired?.occurrences.get("msg_baseline_owner");
    const forkOccurrence = repaired?.occurrences.get("msg_baseline_fork");
    if (!repaired || !ownerOccurrence || !forkOccurrence) {
      throw new Error("expected repaired cached owners");
    }
    expect(repaired.fingerprints[ownerOccurrence.fingerprintIndex]?.[4]).toBe(999);
    expect(repaired.fingerprints[forkOccurrence.fingerprintIndex]?.[4]).toBe(100);

    const expected = analytics(datasetOf(db)).project("p1", "lifetime", NOW + 1);
    const project = await second.project("p1", "lifetime");
    expect(project.totals).toEqual(expected.totals);
    await second.close();
  });

  it("treats same-timestamp arrivals deterministically", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    await engine.home("24h");
    db.rows.push(row("ses_other", "msg_same", NOW - HOUR, { input: 11 }));
    await engine.refresh();
    const forward = await engine.home("24h");
    expect(forward.usage.totals.input).toBe(711);
  });

  it("keeps price status exact when only priced contributions are removed", async () => {
    const db = baseDb();
    db.rows = [
      row("ses_root", "priced", NOW - 2 * HOUR, { input: 10 }),
      row(
        "ses_root",
        "unpriced",
        NOW - 2 * HOUR,
        { input: 20 },
        {
          providerID: "no-such-provider",
          modelID: "no-such-model",
          cost: undefined,
        },
      ),
      row("ses_root", "priced_2", NOW - HOUR, { input: 30 }),
    ];
    const { engine, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    const first = await engine.home("24h");
    expect(first.usage.totals.apiEquivalentCostUsd).not.toBeNull();

    db.rows = db.rows.filter((entry) => entry.messageID !== "priced_2");
    setNow(NOW + 1);
    await engine.refresh();
    const after = await engine.home("24h");
    expect(after.usage.totals.unpricedTokens + after.usage.totals.unknownTokens).toBeGreaterThan(0);
    expect(after.usage.totals.apiEquivalentCostUsd).not.toBeNull();

    db.rows = db.rows.filter((entry) => entry.messageID !== "priced");
    setNow(NOW + 2);
    await engine.refresh();
    const onlyUnpriced = await engine.home("24h");
    expect(onlyUnpriced.usage.totals.apiEquivalentCostUsd).toBeNull();
    expect(
      onlyUnpriced.usage.totals.unpricedTokens + onlyUnpriced.usage.totals.unknownTokens,
    ).toBeGreaterThan(0);
    expect(
      onlyUnpriced.usage.buckets.every((bucket) => bucket.tokens.apiEquivalentCostUsd === null),
    ).toBe(true);
  });

  it("clears empty hour buckets after all steps are deleted", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    const before = await engine.home("24h");
    expect(before.usage.buckets.some((bucket) => bucket.tokens.input > 0)).toBe(true);
    db.rows = [];
    setNow(NOW + 1);
    await engine.refresh();
    const after = await engine.home("24h");
    expect(after.usage.totals.total).toBe(0);
    expect(after.usage.stepCount).toBe(0);
    expect(after.usage.buckets.every((bucket) => bucket.tokens.total === 0)).toBe(true);
  });

  it("resets coverage only when the stable source identity changes", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");

    db.rows = [row("ses_root", "msg_replaced", NOW - HOUR, { input: 42 })];
    db.identity = identity({ inode: "999" });
    const afterReplaceStart = calls.length;
    await engine.refresh();
    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(42);
    expect(
      calls.slice(afterReplaceStart).filter((call) => call.method === "loadCompletedRows").length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("retains the last good snapshot when the source is missing", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    const before = await engine.home("24h");

    db.status = "missing";
    await engine.refresh();
    const after = await engine.home("24h");
    expect(after.stale).toBe(true);
    expect(after.usage.totals).toEqual(before.usage.totals);
    // A failed refresh cannot advance the certified sync epoch.
    expect(after.usage.window).toEqual(before.usage.window);
  });

  it("retains the last good snapshot when the source is unreadable", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    const before = await engine.home("24h");

    db.status = "unreadable";
    await engine.refresh();
    const after = await engine.home("24h");
    expect(after.stale).toBe(true);
    expect(after.usage.totals).toEqual(before.usage.totals);
  });

  it("treats a stable identity as one transaction even if size/mtime move", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    const baseline = calls.length;
    db.identity = identity({ sizeBytes: 1, mtimeMs: 1 });
    await engine.refresh();
    expect(calls.slice(baseline).filter((call) => call.method === "withSnapshot")).toHaveLength(1);
  });

  it("establishes the first baseline cursor from the source frontier, not wall time", async () => {
    const db = baseDb();
    const { engine, calls, savedStates } = harness(db);

    await engine.home("24h");
    await flushAsync();

    expect(calls.some((call) => call.method === "loadRevisionFrontier")).toBe(true);
    // A cold empty index does not need a lifetime revision projection.
    expect(calls.some((call) => call.method === "loadRevisions")).toBe(false);
    const saved = savedStates[savedStates.length - 1];
    expect(saved?.sourceCursorAtMs).toBe(NOW - HOUR);
    expect(saved?.sourceCursorAtMs).not.toBe(NOW);
    expect(saved?.lastFullRepairAtMs).toBe(NOW);
  });

  it("uses only the inclusive cursor-overlap delta on a no-change refresh", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    const baseline = calls.length;

    await engine.refresh();

    const revisionReads = calls.slice(baseline).filter((call) => call.method === "loadRevisions");
    expect(revisionReads).toHaveLength(1);
    expect(revisionReads[0]?.params?.updatedSinceMs).toBe(
      NOW - HOUR - ANALYTICS_SOURCE_CURSOR_OVERLAP_MS,
    );
    expect(fullReads(calls, baseline)).toHaveLength(0);
    expect(calls.slice(baseline).some((call) => call.method === "loadRevisionFrontier")).toBe(
      false,
    );
  });

  it("skips revision discovery when the source signature is unchanged", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const { engine, calls, savedStates } = harness(db);
    await engine.home("24h");
    await flushAsync();
    expect(savedStates[savedStates.length - 1]?.sourceSignature).toBe("sig-1");
    const baseline = calls.length;

    await engine.refresh();
    const unchanged = calls.slice(baseline);
    expect(unchanged.filter((call) => call.method === "loadRevisions")).toHaveLength(0);
    expect(unchanged.some((call) => call.method === "loadRevisionFrontier")).toBe(false);
    // A signature match also removes the metadata and elapsed-window scans.
    expect(
      unchanged.some((call) => call.method === "loadSessions" || call.method === "loadProjects"),
    ).toBe(false);
    expect(fullReads(calls, baseline)).toHaveLength(0);

    db.changeSignature = "sig-2";
    const changedStart = calls.length;
    await engine.refresh();
    const changed = calls.slice(changedStart);
    const revisions = changed.filter((call) => call.method === "loadRevisions");
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.params?.updatedSinceMs).toBe(
      NOW - HOUR - ANALYTICS_SOURCE_CURSOR_OVERLAP_MS,
    );
    await flushAsync();
    expect(savedStates[savedStates.length - 1]?.sourceSignature).toBe("sig-2");
  });

  it("reuses the persisted signature after a restart to skip discovery", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const first = harness(db);
    await first.engine.home("24h");
    await flushAsync();
    const persisted = first.savedStates[first.savedStates.length - 1];
    expect(persisted?.sourceSignature).toBe("sig-1");
    await first.engine.close();
    if (!persisted) throw new Error("expected a persisted state");

    const calls: ReaderCall[] = [];
    const restarted = harness(db, {
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => persisted,
    });
    await restarted.engine.home("24h");
    const baseline = calls.length;
    await restarted.engine.refresh();
    const refresh = calls.slice(baseline);
    expect(refresh.filter((call) => call.method === "loadRevisions")).toHaveLength(0);
    expect(refresh.some((call) => call.method === "loadRevisionFrontier")).toBe(false);
    expect(
      refresh.some((call) => call.method === "loadSessions" || call.method === "loadProjects"),
    ).toBe(false);
  });

  it("keeps parent and child session DTOs warm across an unchanged-source restart", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    // Agents are not persisted in compact occurrences; the first detail read
    // after restore must hydrate them without churning the cached DTOs.
    db.rows.find((entry) => entry.messageID === "msg_b")!.agent = "build";
    const first = harness(db);
    await first.engine.home("24h");
    await first.engine.session("ses_root");
    await first.engine.session("ses_child");
    await first.engine.close();
    const persisted = decodeAnalyticsState(
      JSON.parse(JSON.stringify(encodeAnalyticsState(first.savedStates.at(-1)!, NOW))),
    )!;
    const warm = decodeAnalyticsPresentation(
      JSON.parse(
        JSON.stringify(
          encodeAnalyticsPresentation(
            { ...persisted, presentation: first.savedPresentations.at(-1)! },
            NOW,
          ),
        ),
      ),
    )!;
    // Loading the child must not invalidate the parent DTO it is part of.
    expect(warm.session?.map(([sessionId]) => sessionId).sort()).toEqual(["ses_child", "ses_root"]);

    const second = harness(db, {
      loadSnapshot: async () => structuredClone(persisted),
      loadPresentation: async () => structuredClone(warm),
    });
    expect((await second.engine.session("ses_root")).focusSessionId).toBe("ses_root");
    // The first detail-metadata population after restore must not churn the
    // retained DTOs when the source signature is unchanged.
    await second.engine.refresh();
    await second.engine.close();
    expect(
      second.savedPresentations
        .at(-1)
        ?.session?.map(([sessionId]) => sessionId)
        .sort(),
    ).toEqual(["ses_child", "ses_root"]);
  });

  it("reuses metadata on an unchanged scoped-only refresh", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const first = harness(db);
    await first.engine.home("24h");
    await flushAsync();
    const persisted = first.savedStates[first.savedStates.length - 1];
    await first.engine.close();
    if (!persisted) throw new Error("expected a persisted state");

    const calls: ReaderCall[] = [];
    const restarted = harness(db, {
      now: NOW + INTERVAL + 1,
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => persisted,
    });
    await restarted.engine.session("ses_root");

    expect(
      calls.some((call) => call.method === "loadSessions" || call.method === "loadProjects"),
    ).toBe(false);
    // The scoped detail projection is still index-backed and authoritative.
    const revisions = calls.filter((call) => call.method === "loadRevisions");
    expect(revisions.length).toBeGreaterThan(0);
    for (const call of revisions) {
      expect(Array.isArray(call.params?.sessionIDs)).toBe(true);
      expect(call.params?.updatedSinceMs).toBeUndefined();
    }
  });

  it("does not sweep the elapsed window when the source signature is unchanged", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const { engine, calls, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();
    const baseline = calls.length;

    setNow(NOW + 2 * HOUR);
    await engine.refresh();

    // The cursor did not move, so the strict later window is not re-read.
    expect(fullReads(calls, baseline)).toHaveLength(0);
    expect(calls.slice(baseline).filter((call) => call.method === "loadRevisions")).toHaveLength(0);
  });

  it("does not sweep stored rows that a partial delta did not mention", async () => {
    const db = baseDb();
    const { engine, savedStates } = harness(db);
    await engine.home("lifetime");
    await flushAsync();
    const before = savedStates[savedStates.length - 1];
    if (!before) throw new Error("expected baseline state");

    await engine.refresh();
    await flushAsync();

    const after = savedStates[savedStates.length - 1];
    expect(after?.occurrences.size).toBe(before.occurrences.size);
    expect(after?.occurrences.has("msg_old")).toBe(true);
    expect(after?.sourceCursorAtMs).toBe(before.sourceCursorAtMs);
  });

  it("conservatively refetches eligible null-timestamp payloads on a delta", async () => {
    const db = baseDb();
    db.rows.push(row("ses_root", "msg_null", NOW - 30 * 60_000, { input: 10 }));
    db.updatedAt.set(rowKey("ses_root", "msg_null"), null);
    const { engine, calls } = harness(db);
    await engine.home("24h");
    const baseline = calls.length;

    const target = db.rows.find((entry) => entry.messageID === "msg_null");
    if (!target) throw new Error("msg_null missing");
    target.tokens.input = 60;
    await engine.refresh();

    const changed = calls
      .slice(baseline)
      .filter((call) => call.method === "loadCompletedRows" && call.params?.messageIDs)
      .flatMap((call) => call.params?.messageIDs as string[]);
    expect(changed).toContain("msg_null");
    expect((await engine.home("24h")).usage.totals.input).toBe(760);
  });

  it("replays new rows with the cursor timestamp and lexically earlier ids", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    await engine.home("24h");

    db.rows.push(row("ses_root", "msg_0", NOW - HOUR, { input: 33 }));
    db.updatedAt.set(rowKey("ses_root", "msg_0"), NOW - HOUR);
    await engine.refresh();

    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(733);
    expect(home.usage.stepCount).toBe(4);
  });

  const fullIdentityReads = (calls: ReaderCall[]) =>
    calls.filter(
      (call) =>
        call.method === "loadRevisions" &&
        call.params?.updatedSinceMs === undefined &&
        call.params?.messageIDs === undefined,
    );

  it("holds the cursor, without a full scan, for a completion slightly ahead of now", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const { engine, calls, savedStates, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();

    // The pending row was written before a row that is already complete and
    // shares its timestamp with another one.
    db.rows.push(
      row("ses_root", "msg_ahead", NOW + 50, { input: 50 }),
      row("ses_root", "msg_twin", NOW - 10, { input: 3 }),
      row("ses_root", "msg_late", NOW - 5, { input: 4 }),
    );
    db.updatedAt.set(rowKey("ses_root", "msg_ahead"), NOW - 10);
    db.updatedAt.set(rowKey("ses_root", "msg_twin"), NOW - 10);
    db.updatedAt.set(rowKey("ses_root", "msg_late"), NOW - 5);
    db.changeSignature = "sig-2";
    await engine.refresh();
    await flushAsync();
    expect(savedStates.at(-1)?.futureCompletionAtMs).toBeUndefined();
    expect(savedStates.at(-1)?.sourceCursorAtMs).toBe(NOW - 10);
    expect((await engine.home("24h")).usage.totals.input).toBe(707);

    // The database does not move again: wall time alone makes the row eligible.
    const before = calls.length;
    setNow(NOW + 100);
    await engine.refresh();
    await flushAsync();
    expect(fullIdentityReads(calls.slice(before))).toEqual([]);
    expect((await engine.home("24h")).usage.totals.input).toBe(757);
    expect(savedStates.at(-1)?.sourceCursorAtMs).toBe(NOW - 5);

    await engine.refresh();
    expect((await engine.home("24h")).usage.totals.input).toBe(757);
    await engine.close();
  });

  it("counts a held row once when it is written again before and after it is eligible", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const { engine, setNow } = harness(db);
    await engine.home("24h");

    const pending = row("ses_root", "msg_ahead", NOW + 50, { input: 50 });
    db.rows.push(pending);
    db.updatedAt.set(rowKey("ses_root", "msg_ahead"), NOW);
    db.changeSignature = "sig-2";
    await engine.refresh();

    pending.tokens.input = 60;
    db.updatedAt.set(rowKey("ses_root", "msg_ahead"), NOW + 20);
    db.changeSignature = "sig-3";
    setNow(NOW + 20);
    await engine.refresh();
    expect((await engine.home("24h")).usage.totals.input).toBe(700);

    setNow(NOW + 100);
    await engine.refresh();
    expect((await engine.home("24h")).usage.totals.input).toBe(760);

    pending.tokens.input = 70;
    db.updatedAt.set(rowKey("ses_root", "msg_ahead"), NOW + 90);
    db.changeSignature = "sig-4";
    await engine.refresh();
    expect((await engine.home("24h")).usage.totals.input).toBe(770);
    expect((await engine.home("24h")).usage.stepCount).toBe(4);
    await engine.close();
  });

  it("releases a persisted marker inside the cursor overlap with a delta read", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const first = harness(db);
    await first.engine.home("24h");
    await first.engine.close();
    const persisted = first.savedStates.at(-1)!;
    const cursor = persisted.sourceCursorAtMs!;

    db.rows.push(row("ses_root", "msg_ahead", cursor + 51, { input: 50 }));
    db.updatedAt.set(rowKey("ses_root", "msg_ahead"), cursor + 51);
    db.changeSignature = "sig-2";
    const second = harness(db, {
      now: NOW + HOUR,
      loadSnapshot: async () => ({ ...cloneState(persisted), futureCompletionAtMs: cursor + 51 }),
    });
    await second.engine.home("24h");
    await flushAsync();

    expect(fullIdentityReads(second.calls)).toEqual([]);
    expect((await second.engine.home("24h")).usage.totals.input).toBe(750);
    expect(second.savedStates.at(-1)?.futureCompletionAtMs).toBeUndefined();
    await second.engine.close();
  });

  it("caps the cursor at wall time for future rows and applies them when eligible", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const { engine, calls, savedStates, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();

    db.rows.push(row("ses_root", "msg_future", NOW + DAY, { input: 50 }));
    db.updatedAt.set(rowKey("ses_root", "msg_future"), NOW + DAY);
    db.changeSignature = "sig-2";
    await engine.refresh();
    await flushAsync();
    let saved = savedStates[savedStates.length - 1];
    expect(saved?.sourceCursorAtMs).toBe(NOW);
    expect(saved?.sourceCursorAtMs).toBeLessThanOrEqual(NOW);
    expect(saved?.futureCompletionAtMs).toBe(NOW + DAY);
    expect((await engine.home("24h")).usage.totals.input).toBe(700);

    // The source signature stays constant; only wall time reaches the known
    // future completion. The gate must yield to the release projection.
    setNow(NOW + DAY + 1);
    const beforeRelease = calls.length;
    await engine.refresh();
    expect(
      calls
        .slice(beforeRelease)
        .some(
          (call) => call.method === "loadRevisions" && call.params?.updatedSinceMs === undefined,
        ),
    ).toBe(true);
    const futureHome = await engine.home("24h");
    expect(futureHome.usage.totals.input).toBe(50);
    await flushAsync();
    saved = savedStates[savedStates.length - 1];
    expect(saved?.sourceCursorAtMs).toBe(NOW + DAY);
    expect(saved?.futureCompletionAtMs).toBeUndefined();
  });

  it("repairs deletions and unchanged-timestamp edits only on the persisted 7-day cadence", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const { engine, calls, savedStates, setNow } = harness(db);
    await engine.home("lifetime");
    await flushAsync();

    // Backdate both changes to the already-seen source timestamp: the delta
    // cannot distinguish them, so only the rare payload repair can.
    const edited = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!edited) throw new Error("msg_o missing");
    edited.tokens.input = 401;
    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_b");
    db.changeSignature = "sig-2";
    await engine.refresh();
    const beforeRepair = await engine.home("lifetime");
    expect(beforeRepair.usage.totals.input).toBe(1_500);

    // The signature has not moved since the edit; the due repair must still
    // override the unchanged-source gate.
    setNow(NOW + ANALYTICS_FULL_REPAIR_INTERVAL_MS + 1);
    const repairStart = calls.length;
    await engine.refresh();
    const repaired = await engine.home("lifetime");
    expect(repaired.usage.totals.input).toBe(1_301);
    expect(repaired.usage.stepCount).toBe(3);

    const repairReads = calls.slice(repairStart).filter((call) => call.method === "loadRevisions");
    expect(repairReads.some((call) => call.params?.updatedSinceMs === undefined)).toBe(true);
    await flushAsync();
    expect(savedStates[savedStates.length - 1]?.lastFullRepairAtMs).toBe(
      NOW + ANALYTICS_FULL_REPAIR_INTERVAL_MS + 1,
    );
    expect(savedStates[savedStates.length - 1]?.sourceSignature).toBe("sig-2");
  });

  it("still runs an overdue repair after a restart with an unchanged signature", async () => {
    const db = baseDb();
    db.changeSignature = "sig-1";
    const first = harness(db);
    await first.engine.home("lifetime");
    await flushAsync();

    const edited = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!edited) throw new Error("msg_o missing");
    edited.tokens.input = 401;
    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_b");
    db.changeSignature = "sig-2";
    await first.engine.refresh();
    await flushAsync();
    const persisted = first.savedStates[first.savedStates.length - 1];
    await first.engine.close();
    if (!persisted) throw new Error("expected a persisted state");
    expect(persisted.sourceSignature).toBe("sig-2");
    expect(persisted.lastFullRepairAtMs).toBe(NOW);

    const calls: ReaderCall[] = [];
    const restarted = harness(db, {
      now: NOW + ANALYTICS_FULL_REPAIR_INTERVAL_MS + 1,
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => persisted,
    });
    await restarted.engine.home("lifetime");
    const repairStart = calls.length;
    await restarted.engine.refresh();
    expect(
      calls
        .slice(repairStart)
        .some(
          (call) => call.method === "loadRevisions" && call.params?.updatedSinceMs === undefined,
        ),
    ).toBe(true);
    expect((await restarted.engine.home("lifetime")).usage.totals.input).toBe(1_301);
  });

  it("keeps contributions and the cursor unchanged when the source is unavailable", async () => {
    const db = baseDb();
    const { engine, savedStates } = harness(db);
    await engine.home("24h");
    await flushAsync();
    const before = savedStates[savedStates.length - 1];
    if (!before) throw new Error("expected baseline state");
    const writesBefore = savedStates.length;

    const target = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!target) throw new Error("msg_o missing");
    target.tokens.input = 999;
    db.updatedAt.set(rowKey("ses_other", "msg_o"), NOW);
    db.status = "unreadable";
    await engine.refresh();

    expect(savedStates.length).toBe(writesBefore);
    expect(savedStates[savedStates.length - 1]?.sourceCursorAtMs).toBe(before.sourceCursorAtMs);
    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(700);
    expect(home.stale).toBe(true);
  });

  it("reconciles conservatively when the wall clock rolls back behind the cursor", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("lifetime");

    // msg_old already completed before the rolled-back wall clock, so it can
    // still appear in a lifetime view at that time.
    const target = db.rows.find((entry) => entry.messageID === "msg_old");
    if (!target) throw new Error("msg_old missing");
    target.tokens.input = 801;
    const rolledBack = NOW - 2 * HOUR;
    db.updatedAt.set(rowKey("ses_other", "msg_old"), rolledBack);
    setNow(rolledBack);
    await engine.refresh();

    const home = await engine.home("lifetime");
    expect(home.usage.totals.input).toBe(801);
  });

  it("does not let a scoped session read advance the global cursor or repair clock", async () => {
    const db = baseDb();
    const { engine, calls, savedStates, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();
    const before = savedStates[savedStates.length - 1];
    if (!before) throw new Error("expected baseline state");
    const baseline = calls.length;

    setNow(NOW + INTERVAL + 1);
    await engine.session("ses_root");
    await flushAsync();

    const after = savedStates[savedStates.length - 1];
    expect(after?.sourceCursorAtMs).toBe(before.sourceCursorAtMs);
    expect(after?.lastFullRepairAtMs).toBe(before.lastFullRepairAtMs);
    expect(after?.frontierAtMs).toBe(before.frontierAtMs);
    for (const call of calls.slice(baseline).filter((entry) => entry.method === "loadRevisions")) {
      expect(call.params?.sessionIDs).toBeDefined();
    }
  });

  it("exposes worker stats and a best-effort gc hook", async () => {
    const { engine } = harness(baseDb());
    const stats = await engine.stats();
    expect(stats.heapUsed).toBeGreaterThan(0);
    expect(stats.rss).toBeGreaterThan(0);
    expect(typeof (await engine.gc())).toBe("boolean");
  });
});

describe("analytics engine: scope reads", () => {
  it("scopes project-first reads to that project plus owner candidates", async () => {
    const db = baseDb();
    db.rows.push(row("ses_other", "msg!a", NOW - HOUR, { input: 100 }));
    const { engine, calls } = harness(db);

    const snapshot = await engine.project("p1", "7d");
    expect(snapshot.projectId).toBe("p1");
    expect(snapshot.totals.input).toBe(200);

    const reads = calls.filter((call) => call.method === "loadCompletedRows");
    expect(
      reads.every(
        (call) =>
          call.params?.sessionIDs !== undefined ||
          call.params?.messageIDs !== undefined ||
          call.params?.completedAtTimes !== undefined,
      ),
    ).toBe(true);
    const ownerFetch = reads.find((call) => call.params?.completedAtTimes !== undefined);
    expect(ownerFetch?.params?.completedAtTimes).toEqual([NOW - HOUR]);
  });

  it("discovers unseen multiplicity and lexically earlier external fork owners", async () => {
    const db = baseDb();
    db.rows = [
      row("ses_root", "msg_a1", NOW - HOUR, { input: 100 }),
      row("ses_root", "msg_a2", NOW - HOUR, { input: 100 }),
      row("ses_root", "msg_b", NOW - 30 * 60_000, { input: 200 }),
      row("ses_other", "msg!1", NOW - HOUR, { input: 100 }),
    ];
    for (const entry of db.rows) {
      db.updatedAt.set(rowKey(entry.sessionID, entry.messageID), NOW - HOUR);
    }

    const first = harness(db);
    const before = await first.engine.project("p1", "7d");
    // Only one external copy is known: the in-scope second copy is still owned.
    expect(before.totals.input).toBe(300);
    await flushAsync();
    const saved = first.savedStates[first.savedStates.length - 1];
    if (!saved) throw new Error("expected persisted scoped state");
    const persisted = cloneState(saved);
    await first.engine.close();

    db.rows.push(row("ses_other", "msg!2", NOW - HOUR, { input: 100 }));
    db.updatedAt.set(rowKey("ses_other", "msg!2"), NOW - HOUR);
    const calls: ReaderCall[] = [];
    const savedStates: AnalyticsState[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => undefined,
      saveSnapshot: async (_path, state) => {
        savedStates.push(cloneState(state));
        return true;
      },
      savePresentation: async () => true,
    });

    const after = await engine.project("p1", "7d");
    // The restarted index only knows the external copies it has already seen, so
    // the first frame is that stale aggregate - served stale, never certified.
    expect(after.stale).toBe(true);
    expect(after.usage.stale).toBe(true);
    expect(after.totals.input).toBe(300);
    await flushAsync();
    // The scoped read behind that frame must still discover the unseen second
    // external copy even though one same-fingerprint external occurrence was
    // already indexed, and the next read is the exact certified total.
    const certified = await engine.project("p1", "7d");
    expect(certified.stale).toBe(false);
    expect(certified.totals.input).toBe(200);
    const latest = savedStates[savedStates.length - 1];
    expect(latest?.occurrences.get("msg!2")?.updatedAtMs).toBe(NOW - HOUR);
    await engine.close();
  });

  it("marks the linked reply to a mid-step prompt from the stored parentID", async () => {
    const db = baseDb();
    db.rows = [
      {
        ...row("ses_root", "msg_running", NOW - 10 * 60_000),
        completedAtMs: NOW - 60_000,
      },
      { ...row("ses_root", "msg_next", NOW - 5 * 60_000), completedAtMs: NOW },
    ];
    for (const entry of db.rows) {
      db.updatedAt.set(rowKey(entry.sessionID, entry.messageID), entry.completedAtMs);
    }
    db.extraRevisions.push({
      messageID: "usr_mid_step",
      sessionID: "ses_root",
      type: "user",
      createdAtMs: NOW - 7 * 60_000,
      updatedAtMs: NOW - 7 * 60_000,
      completedAtMs: null,
    });
    // The running reply started before the input; its successor answers it.
    db.parentIDs.set("msg_next", "usr_mid_step");
    const { engine } = harness(db);

    const snapshot = await engine.session("ses_root");

    expect(
      snapshot.steps.map((step) => [step.messageId, step.inputMarker === true] as const),
    ).toEqual([
      ["msg_running", false],
      ["msg_next", true],
    ]);
    await engine.close();
  });

  it("scopes session detail to the tree and reads compactions only for the tree", async () => {
    const db = baseDb();
    db.compactions.push({
      sessionId: "ses_other",
      atMs: NOW - HOUR,
      messageId: "msg_other_compaction",
    });
    const { engine, calls } = harness(db);

    const snapshot = await engine.session("ses_root");
    expect(snapshot.nodes.map((node) => node.sessionId)).toEqual(["ses_root", "ses_child"]);
    expect(snapshot.compactionMarkers.map((marker) => marker.messageId)).toEqual(["msg_c"]);

    const compactionReads = calls.filter((call) => call.method === "loadCompactions");
    expect(compactionReads).toHaveLength(1);
    expect([...(compactionReads[0]?.params?.sessionIds as string[])].sort()).toEqual([
      "ses_child",
      "ses_root",
    ]);
    expect(
      calls.some(
        (call) =>
          call.method === "loadCompletedRows" &&
          call.params?.sessionIDs === undefined &&
          call.params?.messageIDs === undefined &&
          call.params?.completedAtTimes === undefined &&
          call.params?.sinceMs === undefined &&
          call.params?.untilMs === undefined,
      ),
    ).toBe(false);
    const ownerRead = calls.find(
      (call) => call.method === "loadCompletedRows" && call.params?.completedAtTimes !== undefined,
    );
    expect(ownerRead?.params?.completedAtTimes).toEqual([NOW - HOUR]);
    // Session detail reconciles only its own tree revisions, never a global one.
    for (const call of calls.filter((entry) => entry.method === "loadRevisions")) {
      expect(call.params?.sessionIDs).toBeDefined();
    }
  });

  it("invalidates cached session DTOs and notifies on compaction-only refreshes", async () => {
    const db = baseDb();
    const { engine, calls, generations } = harness(db);
    const initial = await engine.session("ses_root");
    expect(initial.compactionMarkers.map((marker) => marker.messageId)).toEqual(["msg_c"]);

    const afterInitial = generations.length;
    const baselineCalls = calls.length;
    db.compactions.push({
      sessionId: "ses_child",
      atMs: NOW - 2 * HOUR,
      messageId: "msg_compaction_new",
    });
    await engine.refresh();

    expect(generations.length).toBeGreaterThan(afterInitial);
    const globalHistoryReads = calls
      .slice(baselineCalls)
      .filter(
        (call) =>
          call.method === "loadCompletedRows" &&
          call.params?.sessionIDs === undefined &&
          call.params?.messageIDs === undefined &&
          call.params?.completedAtTimes === undefined,
      );
    expect(globalHistoryReads).toHaveLength(0);

    const updated = await engine.session("ses_root");
    // Markers annotate the focus session only; a child compaction still bumps the
    // revision but never leaks into the focus chart.
    expect(updated.compactionMarkers.map((marker) => marker.messageId).sort()).toEqual(["msg_c"]);

    const beforeRemoval = generations.length;
    db.compactions = db.compactions.filter((marker) => marker.messageId !== "msg_compaction_new");
    await engine.refresh();
    expect(generations.length).toBeGreaterThan(beforeRemoval);
    const removed = await engine.session("ses_root");
    expect(removed.compactionMarkers.map((marker) => marker.messageId)).toEqual(["msg_c"]);
    await engine.close();
  });

  it("uses the warm detail revision diff and fetches only changed tree ids", async () => {
    const db = baseDb();
    const target = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!target) throw new Error("msg_b missing");
    target.agent = "build";
    const { engine, calls, setNow } = harness(db);
    const first = await engine.session("ses_root");
    expect(first.steps.find((step) => step.messageId === "msg_b")?.agent).toBe("build");

    const baseline = calls.length;
    setNow(NOW + INTERVAL + 1);
    await engine.refresh();

    const warmRefresh = calls.slice(baseline);
    expect(
      warmRefresh.filter(
        (call) => call.method === "loadCompletedRows" && call.params?.sessionIDs !== undefined,
      ),
    ).toHaveLength(0);
    const ownerRead = warmRefresh.find(
      (call) => call.method === "loadCompletedRows" && call.params?.completedAtTimes !== undefined,
    );
    expect(ownerRead?.params?.completedAtTimes).toEqual([NOW - HOUR]);

    target.tokens.input = 222;
    db.updatedAt.set(rowKey("ses_root", "msg_b"), NOW + 1);
    const changedBaseline = calls.length;
    setNow(NOW + 2 * INTERVAL + 1);
    await engine.refresh();

    const changedRefresh = calls.slice(changedBaseline);
    const changedReads = changedRefresh.filter(
      (call) => call.method === "loadCompletedRows" && call.params?.messageIDs !== undefined,
    );
    expect(changedReads.flatMap((call) => call.params?.messageIDs as string[])).toEqual(["msg_b"]);
    expect(
      changedRefresh.filter(
        (call) => call.method === "loadCompletedRows" && call.params?.sessionIDs !== undefined,
      ),
    ).toHaveLength(0);

    const snapshot = await engine.session("ses_root");
    expect(snapshot.ownSummary.input).toBe(322);
    expect(snapshot.steps.find((step) => step.messageId === "msg_b")?.agent).toBe("build");
  });

  it("applies warm detail changes whose revision timestamp is null", async () => {
    const db = baseDb();
    db.updatedAt.set(rowKey("ses_root", "msg_b"), null);
    const { engine, setNow } = harness(db);
    await engine.session("ses_root");

    const target = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!target) throw new Error("msg_b missing");
    target.tokens.input = 222;
    setNow(NOW + INTERVAL + 1);
    await engine.refresh();

    const snapshot = await engine.session("ses_root");
    expect(snapshot.ownSummary.input).toBe(322);
    expect(snapshot.steps.find((step) => step.messageId === "msg_b")?.stack.input).toBe(222);
  });

  it("applies warm detail new rows whose revision timestamp is zero", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.session("ses_root");

    db.rows.push(row("ses_root", "msg_zero", NOW - 30 * 60_000, { input: 50 }));
    db.updatedAt.set(rowKey("ses_root", "msg_zero"), 0);
    setNow(NOW + INTERVAL + 1);
    await engine.refresh();

    const snapshot = await engine.session("ses_root");
    expect(snapshot.ownSummary.input).toBe(350);
    expect(snapshot.steps.some((step) => step.messageId === "msg_zero")).toBe(true);
  });

  it("reconciles known external fork owners on a scoped-only refresh", async () => {
    const scenarios: Array<[string, (db: FakeDb) => void]> = [
      [
        "token edit",
        (db) => {
          const external = db.rows.find((entry) => entry.messageID === "msg!a");
          if (!external) throw new Error("external missing");
          external.tokens.input = 101;
          db.updatedAt.set(rowKey("ses_other", "msg!a"), NOW);
        },
      ],
      [
        "completion move",
        (db) => {
          const external = db.rows.find((entry) => entry.messageID === "msg!a");
          if (!external) throw new Error("external missing");
          external.completedAtMs = NOW - 2 * HOUR;
          db.updatedAt.set(rowKey("ses_other", "msg!a"), NOW);
        },
      ],
      [
        "delete",
        (db) => {
          db.rows = db.rows.filter((entry) => entry.messageID !== "msg!a");
          db.updatedAt.delete(rowKey("ses_other", "msg!a"));
        },
      ],
      [
        "type change",
        (db) => {
          const external = db.rows.find((entry) => entry.messageID === "msg!a");
          if (!external) throw new Error("external missing");
          db.rows = db.rows.filter((entry) => entry.messageID !== "msg!a");
          db.updatedAt.delete(rowKey("ses_other", "msg!a"));
          db.extraRevisions.push({
            messageID: "msg!a",
            sessionID: "ses_other",
            type: "user",
            createdAtMs: external.createdAtMs,
            updatedAtMs: NOW,
            completedAtMs: null,
          });
        },
      ],
    ];

    for (const [label, mutate] of scenarios) {
      const db = baseDb();
      db.rows.push(row("ses_other", "msg!a", NOW - HOUR, { input: 100 }));
      db.updatedAt.set(rowKey("ses_other", "msg!a"), NOW - HOUR);
      const { engine, calls, setNow } = harness(db);
      const before = await engine.session("ses_root");
      expect(before.treeTotals.input, label).toBe(200);

      const baseline = calls.length;
      mutate(db);
      setNow(NOW + INTERVAL + 1);
      await engine.refresh();

      const after = await engine.session("ses_root");
      expect(after.treeTotals.input, label).toBe(300);
      const revisions = calls.slice(baseline).filter((call) => call.method === "loadRevisions");
      expect(
        revisions.every(
          (call) => call.params?.sessionIDs !== undefined || call.params?.messageIDs !== undefined,
        ),
        label,
      ).toBe(true);
      expect(
        revisions.some((call) =>
          (call.params?.messageIDs as string[] | undefined)?.includes("msg!a"),
        ),
        label,
      ).toBe(true);
      await engine.close();
    }
  });

  it("keeps repeated warm session detail off the global occurrence iterator", async () => {
    const db = baseDb();
    const first = harness(db);
    await first.engine.home("lifetime");
    await flushAsync();
    const saved = first.savedStates[first.savedStates.length - 1];
    if (!saved) throw new Error("expected a persisted state");
    const persisted = cloneState(saved);
    await first.engine.close();

    const tracked = new TrackingMap(persisted.occurrences);
    persisted.occurrences = tracked;
    const second = harness(db, {
      loadSnapshot: async () => persisted,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });
    await second.engine.session("ses_root");
    await flushAsync();
    tracked.reset();

    second.setNow(NOW + INTERVAL + 1);
    await second.engine.refresh();
    await second.engine.session("ses_root");

    expect(tracked.valuesReads).toBe(0);
    expect(tracked.keysReads).toBe(0);
    expect(tracked.entriesReads).toBe(0);
    expect(tracked.iteratorReads).toBe(0);
  });

  it("builds session DTO metadata only for the tree, fork owners, and ancestors", async () => {
    const db = baseDb();
    db.sessions.ses_unrelated = session("ses_unrelated", "p9");
    db.projects.p9 = { id: "p9", name: "Unrelated", directories: [], worktrees: [] };
    db.rows.push(row("ses_unrelated", "msg_unrelated", NOW - 3 * HOUR, { input: 999 }));
    const { engine } = harness(db);

    await engine.session("ses_root");
    const dataset = capturedDatasets.at(-1);
    expect(dataset).toBeDefined();
    expect(Object.keys(dataset?.sessions ?? {}).sort()).toEqual(["ses_child", "ses_root"]);
    expect(Object.keys(dataset?.projects ?? {})).toEqual(["p1"]);
    expect(dataset?.messages.some((entry) => entry.messageID === "msg_unrelated")).toBe(false);
  });

  it("keeps global fork multiplicity and breadcrumb ancestors in session detail", async () => {
    const db = baseDb();
    db.sessions.ses_grand = session("ses_grand", "p1", { parentID: "ses_child" });
    db.rows.push(row("ses_grand", "msg_grand", NOW - 30 * 60_000, { input: 77 }));
    db.rows.push(row("ses_other", "msg!a", NOW - HOUR, { input: 100 }));
    const { engine } = harness(db);

    const root = await engine.session("ses_root");
    expect(root).toEqual(analytics(datasetOf(db)).session("ses_root"));

    const grand = await engine.session("ses_grand");
    expect(grand.breadcrumbs.map((crumb) => crumb.sessionId)).toEqual([
      "ses_root",
      "ses_child",
      "ses_grand",
    ]);
    expect(grand).toEqual(analytics(datasetOf(db)).session("ses_grand"));
    await engine.close();
  });

  it("rebuilds indexes from a decoded persisted index before session detail", async () => {
    const { db, persisted } = await warmRestartFixture();
    const { engine } = harness(db, { loadSnapshot: async () => cloneState(persisted) });

    const snapshot = await engine.session("ses_root");

    expect(snapshot).toEqual(analytics(datasetOf(db)).session("ses_root"));
    await engine.close();
  });

  it("keeps insert, update, move, and removal exact across project and session views", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    await engine.home("24h");
    expect((await engine.project("p1", "24h")).totals.input).toBe(300);

    db.rows.push(row("ses_root", "msg_new", NOW - 30 * 60_000, { input: 50 }));
    db.updatedAt.set(rowKey("ses_root", "msg_new"), NOW - 30 * 60_000);
    await engine.refresh();
    expect((await engine.project("p1", "24h")).totals.input).toBe(350);

    const edited = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!edited) throw new Error("msg_b missing");
    edited.tokens.input = 250;
    db.updatedAt.set(rowKey("ses_root", "msg_b"), NOW);
    await engine.refresh();
    expect((await engine.project("p1", "24h")).totals.input).toBe(400);

    edited.sessionID = "ses_other";
    db.updatedAt.delete(rowKey("ses_root", "msg_b"));
    db.updatedAt.set(rowKey("ses_other", "msg_b"), NOW);
    await engine.refresh();
    expect((await engine.project("p1", "24h")).totals.input).toBe(150);

    const moved = await engine.session("ses_root");
    expect(moved).toEqual(analytics(datasetOf(db)).session("ses_root"));

    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_new");
    setNow(NOW + 1);
    await engine.refresh();
    const removed = await engine.session("ses_root");
    expect(removed).toEqual(analytics(datasetOf(db)).session("ses_root"));
    await engine.close();
  });

  it("keeps ownership exact when a global delta and scoped read share one transaction", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    await engine.home("24h");
    expect((await engine.project("p1", "24h")).totals.input).toBe(300);

    db.rows.push(row("ses_other", "msg!a", NOW - HOUR, { input: 100 }));
    db.updatedAt.set(rowKey("ses_other", "msg!a"), NOW);
    await engine.refresh();

    expect((await engine.project("p1", "24h")).totals.input).toBe(200);
    await engine.close();
  });

  it("reuses cached project/session scopes under a trusted global delta", async () => {
    const db = baseDb();
    db.rows.push(row("ses_root", "msg_root_old", NOW - 3 * DAY, { input: 25 }));
    db.updatedAt.set(rowKey("ses_root", "msg_root_old"), NOW - 3 * DAY);
    const { engine, calls } = harness(db);
    await engine.home("24h");
    expect((await engine.project("p1", "lifetime")).totals.input).toBe(325);
    await engine.session("ses_root");

    const baseline = calls.length;
    await engine.refresh();
    expect(
      calls.slice(baseline).filter((call) => call.method === "loadCompletedRows"),
    ).toHaveLength(0);

    // New row inside the cached lifetime project scope but outside the global
    // 24h extent: the global delta must stage it through the scope coverage.
    db.rows.push(row("ses_child", "msg_old_scope", NOW - 3 * DAY, { input: 55 }));
    db.updatedAt.set(rowKey("ses_child", "msg_old_scope"), NOW);
    const newRowBaseline = calls.length;
    await engine.refresh();

    const newRowReads = calls.slice(newRowBaseline);
    expect(
      newRowReads.some(
        (call) => call.method === "loadCompletedRows" && call.params?.sessionIDs !== undefined,
      ),
    ).toBe(false);
    const changedIds = newRowReads
      .filter(
        (call) => call.method === "loadCompletedRows" && call.params?.messageIDs !== undefined,
      )
      .flatMap((call) => call.params?.messageIDs as string[]);
    expect(changedIds).toContain("msg_old_scope");
    expect((await engine.project("p1", "lifetime")).totals.input).toBe(380);
    expect((await engine.session("ses_root")).treeTotals.input).toBe(380);
    await engine.close();
  });

  it("discovers external owners for cached scopes without a scoped payload read", async () => {
    const db = baseDb();
    db.rows.push(row("ses_root", "msg_root_old", NOW - 3 * DAY, { input: 25 }));
    db.updatedAt.set(rowKey("ses_root", "msg_root_old"), NOW - 3 * DAY);
    const { engine, calls } = harness(db);
    await engine.home("24h");
    expect((await engine.project("p1", "lifetime")).totals.input).toBe(325);
    await engine.session("ses_root");

    db.rows.push(row("ses_other", "msg!old", NOW - 3 * DAY, { input: 25 }));
    db.updatedAt.set(rowKey("ses_other", "msg!old"), NOW);
    const baseline = calls.length;
    await engine.refresh();

    const reads = calls.slice(baseline).filter((call) => call.method === "loadCompletedRows");
    expect(reads.some((call) => call.params?.sessionIDs !== undefined)).toBe(false);
    expect((await engine.project("p1", "lifetime")).totals.input).toBe(300);
    await engine.close();
  });

  it("forces authoritative cached scope payloads on a repair refresh", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    await engine.home("24h");
    await engine.project("p1", "lifetime");
    await engine.session("ses_root");

    setNow(NOW + 1);
    const baseline = calls.length;
    await engine.refresh();

    const repairReads = calls
      .slice(baseline)
      .filter((call) => call.method === "loadCompletedRows" && call.params?.sessionIDs);
    expect(
      repairReads.some((call) => (call.params?.sessionIDs as string[]).includes("ses_root")),
    ).toBe(true);
    await engine.close();
  });

  it("never silently drops more than eight scopes", async () => {
    const db = baseDb();
    for (let index = 0; index < 10; index += 1) {
      const id = `ses_bulk_${index}`;
      db.sessions[id] = session(id, `p_bulk_${index % 10}`);
      db.projects[`p_bulk_${index % 10}`] = {
        id: `p_bulk_${index % 10}`,
        name: `Bulk ${index}`,
        directories: [],
        worktrees: [],
      };
      db.rows.push(row(id, `msg_bulk_${index}`, NOW - HOUR, { input: index + 1 }));
    }
    const { engine, calls } = harness(db);

    const snapshots = await Promise.all(
      Array.from({ length: 10 }, (_, index) => engine.project(`p_bulk_${index}`, "24h")),
    );
    expect(snapshots.map((snapshot) => snapshot.projectId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `p_bulk_${index}`),
    );
    const sessionSnapshots = await Promise.all(
      Array.from({ length: 10 }, (_, index) => engine.session(`ses_bulk_${index}`)),
    );
    expect(sessionSnapshots.map((snapshot) => snapshot.focusSessionId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `ses_bulk_${index}`),
    );
    expect(calls.filter((call) => call.method === "withSnapshot").length).toBeGreaterThanOrEqual(2);
  });

  it("a replacement first seen by project scope clears global coverage and certificates", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    await engine.session("ses_root");
    expect(db.compactions.length).toBeGreaterThan(0);

    db.rows = [row("ses_new", "msg_new", NOW - 30 * 60_000, { input: 42 })];
    db.sessions = { ses_new: session("ses_new", "p1") };
    db.compactions = [];
    db.identity = identity({ inode: "999" });

    const project = await engine.project("p1", "30d");
    expect(project.totals.input).toBe(42);

    const freshSession = await engine.session("ses_new");
    expect(freshSession.focusSessionId).toBe("ses_new");
    expect(freshSession.ownSummary.input).toBe(42);

    // The old global extent/certificate is gone, so home must perform a full
    // foreground read for the new generation instead of serving the old cache.
    const beforeHome = calls.length;
    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(42);
    expect(fullReads(calls, beforeHome).length).toBeGreaterThan(0);

    // Old detail signatures/compactions were cleared with the replacement.
    await expect(engine.session("ses_root")).rejects.toMatchObject({ code: "session-not-found" });
    await engine.close();
  });

  it("refreshes every remembered scope on a scoped-only refresh beyond one batch", async () => {
    const db = baseDb();
    for (let index = 0; index < 10; index += 1) {
      const id = `ses_scope_${index}`;
      db.sessions[id] = session(id, `p_scope_${index}`);
      db.projects[`p_scope_${index}`] = {
        id: `p_scope_${index}`,
        name: `Scope ${index}`,
        directories: [],
        worktrees: [],
      };
      db.rows.push(row(id, `msg_scope_${index}`, NOW - HOUR, { input: index + 1 }));
    }
    const { engine, calls, setNow } = harness(db);
    for (let index = 0; index < 10; index += 1) {
      await engine.project(`p_scope_${index}`, "24h");
      await engine.session(`ses_scope_${index}`);
    }
    setNow(NOW + INTERVAL + 1);
    const baseline = calls.length;
    await engine.refresh();

    const scopedIds = new Set<string>();
    for (const call of calls.slice(baseline)) {
      if (call.method !== "loadCompletedRows") continue;
      const values = call.params?.sessionIDs;
      if (Array.isArray(values)) for (const value of values) scopedIds.add(String(value));
    }
    for (let index = 0; index < 10; index += 1) {
      expect(scopedIds.has(`ses_scope_${index}`)).toBe(true);
    }
    await engine.close();
  });

  it("does not reread remembered scopes covered by a global refresh beyond one batch", async () => {
    const db = baseDb();
    for (let index = 0; index < 10; index += 1) {
      const id = `ses_interest_${index}`;
      db.sessions[id] = session(id, `p_interest_${index}`);
      db.projects[`p_interest_${index}`] = {
        id: `p_interest_${index}`,
        name: `Interest ${index}`,
        directories: [],
        worktrees: [],
      };
      db.rows.push(row(id, `msg_interest_${index}`, NOW - HOUR, { input: index + 1 }));
    }
    const { engine, calls, setNow } = harness(db);
    await engine.home("24h");
    for (let index = 0; index < 10; index += 1) {
      await engine.project(`p_interest_${index}`, "24h");
      await engine.session(`ses_interest_${index}`);
    }
    setNow(NOW + INTERVAL + 1);
    const baseline = calls.length;
    await engine.refresh();

    expect(
      calls
        .slice(baseline)
        .filter(
          (call) => call.method === "loadCompletedRows" && call.params?.sessionIDs !== undefined,
        ),
    ).toHaveLength(0);
    for (let index = 0; index < 10; index += 1) {
      expect((await engine.project(`p_interest_${index}`, "24h")).projectId).toBe(
        `p_interest_${index}`,
      );
      expect((await engine.session(`ses_interest_${index}`)).focusSessionId).toBe(
        `ses_interest_${index}`,
      );
    }
    await engine.close();
  });

  it("does not let a scoped refresh make global data fresh", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db);
    await engine.home("24h");
    setNow(NOW + INTERVAL + 1);
    const baseline = calls.length;
    // 30d is outside the loaded 24h extent, so this performs a real scoped
    // transaction rather than serving the existing coverage.
    await engine.project("p1", "30d");
    const scopedReads = calls
      .slice(baseline)
      .filter(
        (call) =>
          call.method === "loadCompletedRows" &&
          Array.isArray(call.params?.sessionIDs) &&
          call.params.sessionIDs.length > 0,
      );
    expect(scopedReads.length).toBeGreaterThan(0);
    const home = await engine.home("24h");
    expect(home.stale).toBe(true);
    await engine.close();
  });

  it("keeps global fork ownership exact when time_updated is unavailable", async () => {
    const db = baseDb();
    db.updatedAtAvailable = false;
    const global = harness(db);
    const home = await global.engine.home("24h");
    expect(home.usage.totals.input).toBe(700);
    await global.engine.close();

    const scopedDb = baseDb();
    scopedDb.rows.push(row("ses_other", "msg!a", NOW - HOUR, { input: 100 }));
    scopedDb.updatedAtAvailable = false;
    const scoped = harness(scopedDb);
    const project = await scoped.engine.project("p1", "7d");
    // The p2 copy of the shared fingerprint owns the contribution globally.
    expect(project.totals.input).toBe(200);
    await scoped.engine.close();
  });
});

describe("analytics engine: warm presentation and scheduler behavior", () => {
  it("does no source or index work at construction", async () => {
    const { engine, calls } = harness(baseDb());
    await Promise.resolve();
    expect(calls).toEqual([]);
    await engine.close();
    expect(calls).toEqual([]);
  });

  it("serves covered warm home ranges without source or index reads", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    let snapshotLoads = 0;
    const warm: WarmAnalyticsPresentation = {
      home: {
        "24h": homeFromDataset(db, "24h"),
        "7d": homeFromDataset(db, "7d"),
        "30d": homeFromDataset(db, "30d"),
      },
      project: [],
      sourceIdentity: db.identity,
      savedAtMs: NOW,
      coverage: { sinceMs: NOW - 30 * DAY, untilMs: NOW },
    };
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => {
        snapshotLoads += 1;
        return undefined;
      },
      loadPresentation: async () => warm,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    expect((await engine.home("24h")).usage.totals.input).toBe(700);
    expect((await engine.home("7d")).usage.totals.input).toBe(1_500);
    expect((await engine.home("30d")).usage.totals.input).toBe(1_500);
    expect(snapshotLoads).toBe(0);
    expect(calls.filter((call) => call.method === "loadCompletedRows")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "loadRevisions")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "withSnapshot")).toHaveLength(1);
    await engine.close();
  });

  it("advances finite Home DTOs at the certified sync epoch", async () => {
    const db = baseDb();
    const age24 = row("ses_root", "msg_age24", NOW - 23 * HOUR, { input: 11 });
    const age7 = row("ses_root", "msg_age7", NOW - 7 * DAY + HOUR, { input: 13 });
    db.rows.push(age24, age7);
    db.updatedAt.set(rowKey("ses_root", "msg_age24"), age24.completedAtMs);
    db.updatedAt.set(rowKey("ses_root", "msg_age7"), age7.completedAtMs);
    const { engine, setNow } = harness(db);

    expect((await engine.home("24h")).usage.totals.input).toBe(711);
    expect((await engine.home("7d")).usage.totals.input).toBe(1_524);

    // Wall time alone does not move a finite DTO. A successful refresh
    // establishes the new certified sync epoch.
    setNow(NOW + 2 * HOUR);
    await engine.refresh();
    for (const range of ["24h", "7d"] as const) {
      const fresh = analytics(datasetOf(db)).home(range, NOW + 2 * HOUR);
      const actual = await engine.home(range);
      expect(actual.usage.totals.input).toBe(fresh.usage.totals.input);
      expect(actual.usage.window).toEqual(fresh.usage.window);
    }
    await engine.close();
  });

  it("keeps finite Home/Project DTOs cached within the refresh interval", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("24h");
    await engine.project("p1", "24h");
    const home = await engine.home("24h");
    const project = await engine.project("p1", "24h");
    const homeWindow = home.usage.window;
    const projectWindow = project.usage.window;
    const baseline = (await engine.stats()).phases?.dtoAggregation?.count ?? 0;

    for (const offset of [1, 60_000, 300_000, 599_999]) {
      setNow(NOW + offset);
      const currentHome = await engine.home("24h");
      const currentProject = await engine.project("p1", "24h");
      expect(currentHome.usage.window).toEqual(homeWindow);
      expect(currentHome.usage.totals.input).toBe(700);
      expect(currentProject.usage.window).toEqual(projectWindow);
      expect(currentProject.totals.input).toBe(300);
    }

    expect((await engine.stats()).phases?.dtoAggregation?.count ?? 0).toBe(baseline);
    await engine.close();
  });

  it("re-derives finite views at the certified epoch on a no-change refresh", async () => {
    const db = baseDb();
    const age24 = row("ses_root", "msg_age24_boundary", NOW - 23 * HOUR - 55 * 60_000, {
      input: 11,
    });
    db.rows.push(age24);
    db.updatedAt.set(rowKey("ses_root", "msg_age24_boundary"), age24.completedAtMs);
    const { engine, setNow } = harness(db);

    await engine.home("24h");
    await engine.project("p1", "24h");
    setNow(NOW + INTERVAL);
    await engine.refresh();

    const expectedHome = analytics(datasetOf(db)).home("24h", NOW + INTERVAL);
    const home = await engine.home("24h");
    expect(home.usage.totals).toEqual(expectedHome.usage.totals);
    expect(home.usage.window).toEqual(expectedHome.usage.window);

    const expectedProject = analytics(datasetOf(db)).project("p1", "24h", NOW + INTERVAL);
    const project = await engine.project("p1", "24h");
    expect(project.totals).toEqual(expectedProject.totals);
    expect(project.usage.window).toEqual(expectedProject.usage.window);
    await engine.close();
  });

  it("keeps a covered project-only refresh fresh while the global frontier is stale", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("24h");

    setNow(NOW + INTERVAL);
    const project = await engine.project("p1", "30d");
    expect(project.stale).toBe(false);
    expect(project.usage.window.untilMs).toBe(NOW + INTERVAL);
    await engine.close();
  });

  it("does not let a narrow project refresh make a wider cached project fresh", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("30d");
    const wide = await engine.project("p1", "30d");
    expect(wide.stale).toBe(false);
    const wideWindow = wide.usage.window;
    await engine.project("p1", "24h");

    // The global frontier is stale. The narrow 24h scoped read occurs at the
    // current time and covers no p1 rows, so the wide cached DTO survives.
    setNow(NOW + 2 * DAY);
    await engine.project("p1", "24h");
    await flushAsync();
    await flushAsync();

    const narrow = await engine.project("p1", "24h");
    expect(narrow.stale).toBe(false);
    expect(narrow.usage.window.untilMs).toBe(NOW + 2 * DAY);

    const dtoCount = (await engine.stats()).phases?.dtoAggregation?.count ?? 0;
    const cachedWide = await engine.project("p1", "30d");
    expect(cachedWide.stale).toBe(true);
    expect(cachedWide.usage.window).toEqual(wideWindow);
    expect((await engine.stats()).phases?.dtoAggregation?.count ?? 0).toBe(dtoCount);
    await engine.close();
  });

  it("does not let a project-only scope advance certify Home or other ranges", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db);
    await engine.home("24h");
    const certifiedHomeWindow = (await engine.home("24h")).usage.window;

    setNow(NOW + 1);
    const p1Wide = await engine.project("p1", "30d");
    const p1WideWindow = p1Wide.usage.window;
    expect(p1WideWindow.untilMs).toBe(NOW + 1);

    const home = await engine.home("24h");
    expect(home.usage.window).toEqual(certifiedHomeWindow);

    const p1Narrow = await engine.project("p1", "24h");
    expect(p1Narrow.usage.window).toEqual(certifiedHomeWindow);

    const p2Narrow = await engine.project("p2", "24h");
    expect(p2Narrow.usage.window).toEqual(certifiedHomeWindow);

    // A 30d scoped certificate cannot cover a wider 7d request for the same
    // project; the engine must perform the matching scoped read instead.
    const beforeWider = calls.length;
    await engine.project("p1", "7d");
    expect(
      calls
        .slice(beforeWider)
        .some(
          (call) =>
            call.method === "loadCompletedRows" &&
            Array.isArray(call.params?.sessionIDs) &&
            call.params.sessionIDs.length > 0,
        ),
    ).toBe(true);
    await engine.close();
  });

  it("preserves Home, Project, and session DTOs across an unchanged detail view", async () => {
    const db = baseDb();
    const { engine, savedPresentations, savedStates, setNow } = harness(db);
    await engine.home("lifetime");
    await engine.project("p1", "lifetime");
    await engine.session("ses_root");
    await flushAsync();

    const modelUpdates = (await engine.stats()).phases?.modelUpdate?.count ?? 0;
    const compactWrites = savedStates.length;
    setNow(NOW + 60_001);
    await engine.session("ses_child");
    await flushAsync();

    expect((await engine.stats()).phases?.modelUpdate?.count ?? 0).toBe(modelUpdates);
    expect(savedStates.length).toBe(compactWrites);

    const latest = savedPresentations[savedPresentations.length - 1];
    expect(Object.keys(latest?.home ?? {}).sort()).toEqual(["24h", "30d", "7d", "lifetime"]);
    expect(latest?.project.some(([id, range]) => id === "p1" && range === "lifetime")).toBe(true);
    expect(latest?.session?.map(([id]) => id)).toEqual(["ses_root", "ses_child"]);
    await engine.close();
  });

  it("persists timestamp-only changes without model or DTO invalidation", async () => {
    const db = baseDb();
    const { engine, savedPresentations, savedStates, setNow } = harness(db);
    await engine.home("24h");
    await engine.project("p1", "24h");
    await engine.session("ses_root");
    await flushAsync();

    const modelUpdates = (await engine.stats()).phases?.modelUpdate?.count ?? 0;
    const compactWrites = savedStates.length;
    const changedAt = NOW + 60_001;
    setNow(changedAt);
    db.updatedAt.set(rowKey("ses_root", "msg_b"), changedAt);

    await engine.project("p1", "30d");
    await flushAsync();

    expect((await engine.stats()).phases?.modelUpdate?.count ?? 0).toBe(modelUpdates);
    expect(savedStates.length).toBeGreaterThan(compactWrites);
    expect(savedStates[savedStates.length - 1]?.occurrences.get("msg_b")?.updatedAtMs).toBe(
      changedAt,
    );
    const latest = savedPresentations[savedPresentations.length - 1];
    expect(latest?.home["24h"]).toBeDefined();
    expect(latest?.session?.some(([id]) => id === "ses_root")).toBe(true);
    await engine.close();
  });

  it("keeps agent-only changes scoped to session DTOs", async () => {
    const db = baseDb();
    const { engine, generations, savedStates, setNow } = harness(db);
    await engine.home("24h");
    await engine.project("p1", "24h");
    await engine.session("ses_root");
    await engine.session("ses_child");
    await flushAsync();

    const target = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!target) throw new Error("msg_b missing");
    const compactWrites = savedStates.length;
    const ranges = ["30d", "7d", "lifetime"] as const;
    const agents: Array<string | undefined> = ["build", "review", undefined];

    for (let index = 0; index < agents.length; index += 1) {
      const agent = agents[index];
      if (agent === undefined) delete target.agent;
      else target.agent = agent;
      const atMs = NOW + 60_001 + index;
      setNow(atMs);
      const generationsBefore = generations.length;
      await engine.project("p1", ranges[index]);
      await flushAsync();

      expect(savedStates.length).toBe(compactWrites);

      const homeDtoBefore = (await engine.stats()).phases?.dtoAggregation?.count ?? 0;
      const home = await engine.home("24h");
      expect(home.usage.totals.input).toBe(700);
      expect((await engine.stats()).phases?.dtoAggregation?.count ?? 0).toBe(homeDtoBefore);

      const projectDtoBefore = (await engine.stats()).phases?.dtoAggregation?.count ?? 0;
      const project = await engine.project("p1", "24h");
      expect(project.totals.input).toBe(300);
      expect((await engine.stats()).phases?.dtoAggregation?.count ?? 0).toBe(projectDtoBefore);

      const sessionDtoBefore = (await engine.stats()).phases?.dtoAggregation?.count ?? 0;
      const session = await engine.session("ses_root");
      expect(session.steps.find((step) => step.messageId === "msg_b")?.agent).toBe(agent);
      expect((await engine.stats()).phases?.dtoAggregation?.count ?? 0).toBeGreaterThan(
        sessionDtoBefore,
      );
      expect(generations.length).toBeGreaterThan(generationsBefore);

      if (index < agents.length - 1) await engine.session("ses_child");
    }
    await engine.close();
  });

  it("persists a changed recorded reasoning effort and refreshes the session DTO", async () => {
    const db = baseDb();
    const { engine, savedStates, setNow } = harness(db);
    await engine.session("ses_root");
    await flushAsync();

    const target = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!target) throw new Error("msg_b missing");
    target.providerID = "openai";
    target.modelID = "gpt-5";
    const compactWrites = savedStates.length;

    // A fresh project range per round forces a payload re-read, as in the agent test above.
    const ranges = ["30d", "7d", "lifetime"] as const;
    for (const [index, variant] of ["high", "low", undefined].entries()) {
      if (variant === undefined) delete target.variant;
      else target.variant = variant;
      setNow(NOW + 60_001 + index);
      await engine.project("p1", ranges[index] ?? "lifetime");
      await flushAsync();

      const session = await engine.session("ses_root");
      expect(session.steps.find((step) => step.messageId === "msg_b")?.model?.effort).toBe(variant);
      // Effort is part of the compact occurrence now, so a change is persisted.
      expect(savedStates.length).toBe(compactWrites + index + 1);
      expect(savedStates.at(-1)?.occurrences.get("msg_b")?.variant).toBe(variant);
    }
    await engine.close();
  });

  it("projects unknown cache counters and excluded zero-token positions into the session DTO", async () => {
    const db = baseDb();
    const unknown = row(
      "ses_root",
      "msg_unknown",
      NOW - 30 * 60_000,
      { input: 7 },
      {
        cacheReadMissing: true,
      },
    );
    const zero = row("ses_root", "msg_zero", NOW - 20 * 60_000, { input: 0, output: 0 });
    for (const entry of [unknown, zero]) {
      db.rows.push(entry);
      db.updatedAt.set(rowKey(entry.sessionID, entry.messageID), entry.completedAtMs);
    }
    const { engine } = harness(db);

    const session = await engine.session("ses_root");
    const step = session.steps.find((candidate) => candidate.messageId === "msg_unknown");
    expect(step).toMatchObject({ cacheReadUnknown: true });
    expect(step).not.toHaveProperty("cacheWriteUnknown");
    expect(session.steps.find((candidate) => candidate.messageId === "msg_a")).not.toHaveProperty(
      "cacheReadUnknown",
    );
    expect(session.nodes.find((node) => node.sessionId === "ses_root")?.cacheUnknownSteps).toBe(1);
    // The zero-token row is no step, but its position keeps gaps from bridging it.
    expect(session.steps.some((candidate) => candidate.messageId === "msg_zero")).toBe(false);
    expect(session.unobservedAtMs).toEqual([zero.createdAtMs]);
    await engine.close();
  });

  it("expires finite warm DTOs when a no-change refresh advances the window", async () => {
    const db = baseDb();
    const age24 = row("ses_root", "msg_age24_warm", NOW - 23 * HOUR, { input: 11 });
    db.rows.push(age24);
    db.updatedAt.set(rowKey("ses_root", "msg_age24_warm"), age24.completedAtMs);

    const first = harness(db);
    expect((await first.engine.home("24h")).usage.totals.input).toBe(711);
    await flushAsync();
    const persisted = first.savedStates[first.savedStates.length - 1];
    const sidecar = first.savedPresentations[first.savedPresentations.length - 1];
    if (!persisted || !sidecar?.home["24h"]) {
      throw new Error("expected matching compact index and warm 24h DTO");
    }
    const warm: WarmAnalyticsPresentation = {
      ...structuredClone(sidecar),
      sourceIdentity: db.identity,
    };
    await first.engine.close();

    // Match cloned compact metadata to the source so this refresh is a true
    // no-change global pass, not a metadata replacement.
    db.sessions = structuredClone(persisted.sessions);
    db.projects = structuredClone(persisted.projects);
    const writes: WarmAnalyticsPresentation[] = [];
    let secondNow = NOW;
    const second = createAnalyticsEngine({
      reader: createFakeReader(db, []),
      now: () => secondNow,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => structuredClone(warm),
      saveSnapshot: async () => true,
      savePresentation: async (_path, state, savedAtMs) => {
        if (state.presentation) {
          writes.push({
            ...structuredClone(state.presentation),
            savedAtMs,
            frontierAtMs: state.frontierAtMs,
            ...(state.extent ? { coverage: { ...state.extent } } : {}),
          });
        }
        return true;
      },
    });

    const warmHome = await second.home("24h");
    expect(warmHome.usage.totals.input).toBe(711);
    secondNow = NOW + 2 * HOUR;
    await second.refresh();
    // Wait for the sidecar write the advanced-clock refresh produced, not for
    // "a write": every commit that still holds a useful presentation queues one,
    // and a queued payload is read when the drain reaches it, so a write that
    // carries an older save stamp can be drained before the invalidation and is
    // not the sidecar a restart reads back. Only the write stamped with the
    // advanced clock observed the expiry, so bind the assertion to that one.
    await vi.waitFor(() => {
      expect(writes[writes.length - 1]?.savedAtMs).toBe(NOW + 2 * HOUR);
    });
    const invalidated = writes[writes.length - 1];
    expect(invalidated?.home["24h"]).toBeUndefined();

    const fresh = analytics(datasetOf(db)).home("24h", NOW + 2 * HOUR);
    const rebuilt = await second.home("24h");
    expect(rebuilt.usage.totals.input).toBe(fresh.usage.totals.input);
    expect(rebuilt.usage.window).toEqual(fresh.usage.window);

    // The expired sidecar must not bring the old DTO back after another start.
    if (!invalidated) throw new Error("expected an invalidated sidecar");
    const third = createAnalyticsEngine({
      reader: createFakeReader(db, []),
      now: () => NOW + 2 * HOUR,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => structuredClone(invalidated),
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });
    const restarted = await third.home("24h");
    expect(restarted.usage.totals.input).toBe(fresh.usage.totals.input);
    expect(restarted.usage.window).toEqual(fresh.usage.window);

    await second.close();
    await third.close();
  });

  it("does not treat warm coverage as a substitute for missing index data", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    let snapshotLoads = 0;
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => {
        snapshotLoads += 1;
        return undefined;
      },
      loadPresentation: async () => ({
        home: {},
        project: [],
        sourceIdentity: db.identity,
        savedAtMs: NOW,
        frontierAtMs: NOW,
        coverage: { sinceMs: NOW - 30 * DAY, untilMs: NOW },
      }),
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(700);
    expect(snapshotLoads).toBe(1);
    expect(calls.filter((call) => call.method === "loadCompletedRows").length).toBeGreaterThan(0);
    await engine.close();
  });

  it("serves a warm session immediately while the scoped catchup is blocked", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    const warmSession = analytics(datasetOf(db)).session("ses_root");
    const fake = createFakeReader(db, calls);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let snapshotCount = 0;
    let catchupCompleted = false;
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        calls.push({ method: "withSnapshot" });
        snapshotCount += 1;
        if (snapshotCount > 1) await gate;
        const result = await fake.withSnapshot(read);
        if (snapshotCount > 1) catchupCompleted = true;
        return result;
      },
    };
    const engine = createAnalyticsEngine({
      reader,
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => undefined,
      loadPresentation: async () => ({
        home: {},
        project: [],
        session: [["ses_root", warmSession]],
        sourceIdentity: db.identity,
        savedAtMs: NOW,
        coverage: { sinceMs: NOW - 7 * DAY, untilMs: NOW },
      }),
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    const cached = await engine.session("ses_root");
    expect(cached.focusSessionId).toBe("ses_root");
    expect(cached.nodes.map((node) => node.sessionId)).toEqual(["ses_root", "ses_child"]);
    expect(catchupCompleted).toBe(false);
    expect(calls.filter((call) => call.method === "loadCompletedRows")).toHaveLength(0);

    release?.();
    await engine.refresh();
    await engine.close();
  });

  it("moves warm session hits to the newest LRU slot and persists a bounded cache", async () => {
    const db = baseDb();
    let nowMs = NOW;
    const calls: ReaderCall[] = [];
    const savedPresentations: WarmAnalyticsPresentation[] = [];
    const ordered: Array<[string, SessionSnapshot]> = Array.from(
      { length: ANALYTICS_PRESENTATION_SESSION_LIMIT },
      (_, index) => [`ses_${index}`, sidecarSession(`ses_${index}`)],
    );
    const fake = createFakeReader(db, calls);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let snapshotCount = 0;
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        calls.push({ method: "withSnapshot" });
        snapshotCount += 1;
        if (snapshotCount > 1) await gate;
        return await fake.withSnapshot(read);
      },
    };
    const engine = createAnalyticsEngine({
      reader,
      now: () => nowMs,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => undefined,
      loadPresentation: async () => ({
        home: {},
        project: [],
        session: ordered,
        sourceIdentity: db.identity,
        savedAtMs: NOW,
        coverage: { sinceMs: NOW - 7 * DAY, untilMs: NOW },
      }),
      saveSnapshot: async () => true,
      savePresentation: async (_path, state) => {
        if (state.presentation) {
          savedPresentations.push({ ...structuredClone(state.presentation) });
        }
        return true;
      },
    });

    await engine.session("ses_0");
    nowMs += 60_001;
    await engine.session("ses_1");
    await vi.waitFor(() => expect(savedPresentations.at(-1)?.session?.at(-1)?.[0]).toBe("ses_1"));
    const latest = savedPresentations[savedPresentations.length - 1];
    expect(latest?.session?.map(([sessionId]) => sessionId)).toEqual([
      "ses_2",
      "ses_3",
      "ses_4",
      "ses_5",
      "ses_6",
      "ses_7",
      "ses_0",
      "ses_1",
    ]);
    release?.();
    await engine.close();
    await flushAsync();
  });

  it("does not freshen an older sidecar timestamp while warming its LRU before index load", async () => {
    const db = baseDb();
    const oldSavedAt = NOW - 60_000;
    const calls: ReaderCall[] = [];
    const savedAts: number[] = [];
    let release!: (value: AnalyticsState | undefined) => void;
    const gate = new Promise<AnalyticsState | undefined>((resolve) => {
      release = resolve;
    });
    const warmSession = analytics(datasetOf(db)).session("ses_root");
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => await gate,
      loadPresentation: async () => ({
        home: {},
        project: [],
        session: [["ses_root", warmSession]],
        sourceIdentity: db.identity,
        savedAtMs: oldSavedAt,
        frontierAtMs: oldSavedAt,
        coverage: { sinceMs: NOW - 7 * DAY, untilMs: oldSavedAt },
      }),
      saveSnapshot: async () => true,
      savePresentation: async (_path, _state, savedAtMs) => {
        savedAts.push(savedAtMs);
        return true;
      },
    });

    await engine.session("ses_root");
    await vi.waitFor(() => expect(savedAts.length).toBeGreaterThan(0));
    expect(savedAts.every((savedAtMs) => savedAtMs === oldSavedAt)).toBe(true);
    release(undefined);
    await engine.close();
  });

  it("preserves the sidecar source identity in pre-index writes", async () => {
    const db = baseDb();
    const warmSession = analytics(datasetOf(db)).session("ses_root");
    const decodedWrites: WarmAnalyticsPresentation[] = [];
    let release!: (value: AnalyticsState | undefined) => void;
    const gate = new Promise<AnalyticsState | undefined>((resolve) => {
      release = resolve;
    });
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, []),
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => await gate,
      loadPresentation: async () => ({
        home: {},
        project: [],
        session: [["ses_root", warmSession]],
        sourceIdentity: db.identity,
        savedAtMs: NOW,
        frontierAtMs: NOW,
      }),
      saveSnapshot: async () => true,
      savePresentation: async (_path, state, savedAtMs) => {
        const decoded = decodeAnalyticsPresentation(
          JSON.parse(JSON.stringify(encodeAnalyticsPresentation(state, savedAtMs))) as unknown,
        );
        if (decoded) decodedWrites.push(decoded);
        return true;
      },
    });

    await engine.session("ses_root");
    await vi.waitFor(() => expect(decodedWrites.length).toBeGreaterThan(0));
    expect(decodedWrites.length).toBeGreaterThan(0);
    for (const write of decodedWrites) {
      expect(write.sourceIdentity).toMatchObject({
        dbPath: db.identity.dbPath,
        realPath: db.identity.realPath,
        device: db.identity.device,
        inode: db.identity.inode,
        birthtimeMs: db.identity.birthtimeMs,
        schemaToken: db.identity.schemaToken,
      });
      expect(write.session?.map(([sessionId]) => sessionId)).toEqual(["ses_root"]);
    }
    release(undefined);
    await engine.close();
  });

  it("serves a persisted presentation DTO before any refresh completes", async () => {
    const first = harness(baseDb());
    await first.engine.home("24h");
    await flushAsync();
    const saved = first.savedStates[first.savedStates.length - 1];
    if (!saved) throw new Error("expected a persisted state");
    const persistedPresentation = first.savedPresentations[first.savedPresentations.length - 1];
    if (!persistedPresentation) throw new Error("expected a persisted presentation sidecar");
    expect(persistedPresentation.home["24h"]).toBeDefined();
    const persisted = cloneState(saved);
    await first.engine.close();

    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let backgroundCompleted = false;
    const generations: number[] = [];
    const calls: ReaderCall[] = [];
    const backgroundDb = baseDb();
    backgroundDb.rows.push(row("ses_root", "msg_background", NOW + 30_000, { input: 5 }));
    let snapshotCount = 0;
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        calls.push({ method: "withSnapshot" });
        snapshotCount += 1;
        // The first transaction is the lightweight sidecar identity check.
        if (snapshotCount > 1) await gate;
        const result = await createFakeReader(backgroundDb, calls).withSnapshot(read);
        if (snapshotCount > 1) backgroundCompleted = true;
        return result;
      },
    };
    const engine = createAnalyticsEngine({
      reader,
      now: () => NOW + INTERVAL + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      onGeneration: (value) => generations.push(value),
      loadSnapshot: async () => persisted,
      saveSnapshot: async () => true,
      loadPresentation: async () => persistedPresentation,
      savePresentation: async () => true,
    });

    const warm = await engine.home("24h");
    expect(warm.stale).toBe(true);
    expect(warm.usage.totals.input).toBe(700);
    // The DTO was served from the persisted presentation cache even though the
    // background refresh transaction had not completed.
    expect(backgroundCompleted).toBe(false);

    release?.();
    await engine.refresh();
    const refreshed = await engine.home("24h");
    expect(refreshed.usage.totals.input).toBe(705);
    expect(refreshed.stale).toBe(false);
    expect(generations.length).toBeGreaterThan(0);
    await engine.close();
  });

  it("persists and notifies when close waits for a stale refresh", async () => {
    const first = harness(baseDb());
    await first.engine.home("24h");
    await flushAsync();
    const saved = cloneState(first.savedStates.at(-1)!);
    const presentation = structuredClone(first.savedPresentations.at(-1)!);
    await first.engine.close();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = baseDb();
    db.rows.push(row("ses_root", "msg_background", NOW + 30_000, { input: 5 }));
    const base = createFakeReader(db, []);
    let count = 0;
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        count += 1;
        if (count > 1) await gate;
        return base.withSnapshot(read);
      },
    };
    const next = harness(db, {
      reader,
      now: NOW + INTERVAL + 60_000,
      loadSnapshot: async () => saved,
      loadPresentation: async () => presentation,
    });
    expect((await next.engine.home("24h")).stale).toBe(true);
    const closing = next.engine.close();
    release();
    await closing;
    expect(next.savedStates.length).toBeGreaterThan(0);
    expect(next.generations).toHaveLength(1);
  });

  it("invalidates derived presentation costs when the pricing fingerprint changes", async () => {
    const revision = "c".repeat(40);
    const cn2026 = {
      timeZone: "Asia/Shanghai",
      source: "https://www.gov.cn/gongbao/2025/issue_12406/202511/content_7048922.html",
      published: "2025-11-04",
      intervals: [
        {
          id: "new-year",
          localStart: "2026-01-01",
          localEnd: "2026-01-04",
          startMs: 1_767_196_800_000,
          endMs: 1_767_456_000_000,
        },
      ],
      makeupWorkdays: [],
    };
    const snapshot = (generatedAt: number, factor: number) => ({
      version: 1,
      revision,
      source: `https://github.com/anomalyco/models.dev/tree/${revision}`,
      generatedAt,
      jurisdictions: { CN: { "2026": cn2026 } },
      providers: {
        openai: {
          "gpt-5": {
            status: "supported",
            source: "providers/openai/models/gpt-5.toml",
            overrides: [],
            multipliers: [
              {
                id: "multipliers[0]",
                when: { type: "utc_hours", op: "gte", value: "00:00" },
                factor,
              },
            ],
          },
        },
      },
    });

    try {
      setTemporalSnapshotForTests(normalizeTemporalSnapshot(snapshot(NOW, 1)));
      const { engine } = harness(baseDb());
      const first = await engine.home("24h");
      const firstCost = first.usage.totals.apiEquivalentCostUsd;
      if (firstCost === null) throw new Error("expected priced usage");
      expect(firstCost).toBeGreaterThan(0);

      // Same upstream revision, different generated temporal data: the combined
      // pricing fingerprint must still invalidate derived costs.
      setTemporalSnapshotForTests(normalizeTemporalSnapshot(snapshot(NOW + 1, 2)));
      const second = await engine.home("24h");
      expect(second.usage.totals.apiEquivalentCostUsd).toBeCloseTo(firstCost * 2, 10);
      await engine.close();
    } finally {
      __resetTemporalSnapshotForTests();
    }
  });

  it("resumes a two-day-old snapshot with a delta, not a full baseline", async () => {
    const { db, persisted } = await warmRestartFixture();
    const resumeAt = NOW + 2 * DAY - 30 * 60_000;
    db.rows.push(row("ses_root", "msg_resume", resumeAt, { input: 7 }));
    db.updatedAt.set(rowKey("ses_root", "msg_resume"), resumeAt);
    const calls: ReaderCall[] = [];
    const saved: AnalyticsState[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 2 * DAY,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => undefined,
      saveSnapshot: async (_path, state) => {
        saved.push(cloneState(state));
        return true;
      },
      savePresentation: async () => true,
    });

    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(7);
    const revisionReads = calls.filter((call) => call.method === "loadRevisions");
    expect(revisionReads).toHaveLength(1);
    expect(revisionReads[0]?.params?.updatedSinceMs).toBe(
      NOW - HOUR - ANALYTICS_SOURCE_CURSOR_OVERLAP_MS,
    );
    expect(calls.some((call) => call.method === "loadRevisionFrontier")).toBe(false);
    expect(fullReads(calls)).toHaveLength(0);

    await flushAsync();
    const last = saved[saved.length - 1];
    expect(last?.lastFullRepairAtMs).toBe(NOW);
    expect(last?.sourceCursorAtMs).toBe(resumeAt);
    await engine.close();
  });

  it("baselines a cursorless legacy snapshot instead of inferring from wall freshness", async () => {
    const { db, persisted } = await warmRestartFixture();
    const legacy = cloneState(persisted);
    delete legacy.sourceCursorAtMs;
    delete legacy.lastFullRepairAtMs;
    const calls: ReaderCall[] = [];
    const saved: AnalyticsState[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + INTERVAL + 1,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => legacy,
      loadPresentation: async () => undefined,
      saveSnapshot: async (_path, state) => {
        saved.push(cloneState(state));
        return true;
      },
      savePresentation: async () => true,
    });

    await engine.home("24h");
    await engine.refresh();
    const revisionReads = calls.filter((call) => call.method === "loadRevisions");
    expect(revisionReads.length).toBeGreaterThan(0);
    expect(revisionReads[0]?.params?.updatedSinceMs).toBeUndefined();
    await flushAsync();
    const last = saved[saved.length - 1];
    expect(last?.sourceCursorAtMs).toBe(NOW - HOUR);
    expect(last?.sourceCursorAtMs).not.toBe(last?.frontierAtMs);
    expect(last?.lastFullRepairAtMs).toBe(NOW + INTERVAL + 1);
    await engine.close();
  });

  it("does not let an older same-source sidecar override a newer index", async () => {
    const { db, persisted, warm } = await warmRestartFixture();
    const calls: ReaderCall[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => persisted,
      loadPresentation: async () => warm,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    await engine.project("p1", "24h");
    const home = await engine.home("24h");
    // The sidecar was saved before the newer persisted index (705).
    expect(home.usage.totals.input).toBe(705);
    expect(home.stale).toBe(false);
    await engine.close();
  });

  it("attaches a same-source sidecar that is not older than the index", async () => {
    const { db, persisted, warm } = await warmRestartFixture();
    // The fixture's compact metadata is already the source metadata; keep the
    // metadata-only refresh from looking like a data change.
    db.sessions = structuredClone(persisted.sessions);
    db.projects = structuredClone(persisted.projects);
    const newer: WarmAnalyticsPresentation = {
      ...structuredClone(warm),
      savedAtMs: (persisted.savedAtMs ?? NOW) + 1,
      frontierAtMs: NOW + 60_000,
    };
    const calls: ReaderCall[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 5 * 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => newer,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    // The first warm response is immediate.
    const warmHome = await engine.home("24h");
    expect(warmHome.usage.totals.input).toBe(700);

    // The sidecar was attached but its finite window advanced; a refresh without
    // a hydrated model expires it, so the next request rebuilds from the index.
    await engine.refresh();
    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(705);
    expect(home.stale).toBe(false);
    expect(calls.filter((call) => call.method === "loadRevisions")).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({ updatedSinceMs: expect.any(Number) }),
      }),
    ]);
    expect(
      calls.filter((call) => call.method === "loadCompletedRows" && !call.params?.messageIDs),
    ).toEqual([]);
    await engine.close();
  });

  it("does not certify sidecar coverage when the compact snapshot write failed", async () => {
    const db = baseDb();
    const indexStates: AnalyticsState[] = [];
    let failSnapshotWrites = false;
    const first = harness(db, {
      saveSnapshot: async (_path, state) => {
        if (failSnapshotWrites) return false;
        indexStates.push(cloneState(state));
        return true;
      },
    });
    await first.engine.home("30d");
    await flushAsync();
    const oldIndex = indexStates[indexStates.length - 1];
    if (!oldIndex) throw new Error("expected the first compact snapshot");
    const persistedIndex = cloneState(oldIndex);

    db.rows.push(row("ses_root", "msg_backfill", NOW - 10 * 60_000, { input: 50 }));
    db.updatedAt.set(rowKey("ses_root", "msg_backfill"), NOW - 10 * 60_000);
    failSnapshotWrites = true;
    await first.engine.refresh();
    await flushAsync();
    expect(indexStates).toHaveLength(1);

    const newer = first.savedPresentations[first.savedPresentations.length - 1];
    const newer30 = newer?.home["30d"];
    if (!newer30) throw new Error("expected the newer 30d DTO");
    expect(newer30.usage.totals.input).toBe(1_550);
    // The failed compact write is marked as an uncertified sidecar checkpoint,
    // even when its wall-clock savedAt equals the older index.
    expect(newer?.frontierAtMs).toBe(0);
    expect(newer?.coverage).toBeUndefined();
    const fastSidecar: WarmAnalyticsPresentation = {
      ...structuredClone(newer),
      home: { "30d": structuredClone(newer30) },
    };
    await first.engine.close();

    const calls: ReaderCall[] = [];
    let snapshotLoads = 0;
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => {
        snapshotLoads += 1;
        return cloneState(persistedIndex);
      },
      loadPresentation: async () => fastSidecar,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    const cached = await engine.home("30d");
    expect(cached.usage.totals.input).toBe(1_550);
    expect(snapshotLoads).toBe(0);

    // The smaller index extent is authoritative. The missing 7d cache must
    // refresh the delta and rebackfill msg_backfill instead of deriving from
    // the older compact index.
    const missing = await engine.home("7d");
    expect(missing.usage.totals.input).toBe(1_550);
    expect(snapshotLoads).toBe(1);
    expect(calls.some((call) => call.method === "loadCompletedRows")).toBe(true);
    await engine.close();
  });

  it("does not reattach a legacy tokenless presentation after index load", async () => {
    const { db, persisted, warm } = await warmRestartFixture();
    const legacy: WarmAnalyticsPresentation = structuredClone(warm);
    delete legacy.sourceIdentity;
    const calls: ReaderCall[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => persisted,
      loadPresentation: async () => legacy,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    await engine.project("p1", "24h");
    const home = await engine.home("24h");
    // Unverified legacy DTOs are dropped; the persisted index is authoritative.
    expect(home.usage.totals.input).toBe(705);
    expect(home.stale).toBe(false);
    await engine.close();
  });

  it("does not serve a changed-identity warm DTO as fresh and full-reads when needed", async () => {
    const { db, persisted, warm } = await warmRestartFixture();
    const changed: WarmAnalyticsPresentation = {
      ...structuredClone(warm),
      sourceIdentity: identity({ inode: "999" }),
    };

    const coveredCalls: ReaderCall[] = [];
    const covered = createAnalyticsEngine({
      reader: createFakeReader(db, coveredCalls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => changed,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });
    await covered.project("p1", "24h");
    const coveredHome = await covered.home("24h");
    expect(coveredHome.usage.totals.input).toBe(705);
    expect(coveredHome.stale).toBe(false);
    await covered.close();

    // Without persisted coverage, dropping the sidecar must lead to a real
    // global source read instead of returning the old-DB DTO.
    const uncoveredPersisted = cloneState(persisted);
    uncoveredPersisted.extent = undefined;
    const calls: ReaderCall[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => uncoveredPersisted,
      loadPresentation: async () => changed,
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });
    await engine.project("p1", "24h");
    const beforeHome = calls.length;
    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(705);
    expect(home.stale).toBe(false);
    expect(fullReads(calls, beforeHome).length).toBeGreaterThan(0);
    await engine.close();
  });

  it("does not rewrite the compact index on a no-change refresh", async () => {
    const db = baseDb();
    const { engine, savedStates, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();
    const before = savedStates.length;

    setNow(NOW + 1);
    await engine.refresh();
    await flushAsync();

    expect(savedStates).toHaveLength(before);
    const first = savedStates[0];
    expect(first?.frontierAtMs).toBe(NOW);
    await engine.close();
  });

  it("does not extend 7d until a wider range is requested", async () => {
    vi.useFakeTimers();
    try {
      const db = baseDb();
      const { engine, calls } = harness(db);
      const home = await engine.home("7d", true);
      expect(home.usage.totals.input).toBe(1_500);
      const initial = fullReads(calls);
      expect(initial).toHaveLength(1);
      expect(initial[0]?.params).toMatchObject({
        sinceMs: NOW - 7 * DAY,
        untilMs: NOW,
      });

      // Time alone must not start a wider analytics read.
      expect(fullReads(calls)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(INTERVAL);
      await vi.advanceTimersByTimeAsync(0);
      expect(fullReads(calls)).toHaveLength(1);
      await engine.home("30d");
      const reads = fullReads(calls);
      expect(reads.length).toBeGreaterThanOrEqual(2);
      const extension = reads[reads.length - 1];
      expect(extension?.params).toMatchObject({
        sinceMs: NOW - 30 * DAY,
        untilMs: NOW - 7 * DAY,
      });
      // Lifetime was never requested by the automatic extension.
      expect(reads.every((call) => call.params?.sinceMs !== undefined)).toBe(true);

      const beforeCached = calls.length;
      const home24 = await engine.home("24h");
      const home7 = await engine.home("7d");
      const home30 = await engine.home("30d");
      expect(home24.usage.totals.input).toBe(700);
      expect(home7.usage.totals.input).toBe(1_500);
      expect(home30.usage.totals.input).toBe(1_500);
      expect(
        calls.slice(beforeCached).filter((call) => call.method === "loadCompletedRows"),
      ).toHaveLength(0);
      await engine.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a 30d extension after foreground work drains", async () => {
    vi.useFakeTimers();
    try {
      const db = baseDb();
      const calls: ReaderCall[] = [];
      const baseReader = createFakeReader(db, calls);
      let gate: { promise: Promise<void>; release: () => void } | undefined;
      const reader: AnalyticsReader = {
        withSnapshot: async (read) => {
          if (gate) await gate.promise;
          return baseReader.withSnapshot(read);
        },
      };
      const engine = createAnalyticsEngine({
        reader,
        now: () => NOW,
        refreshIntervalMs: INTERVAL,
        snapshotPath: "memory.json",
        loadSnapshot: async () => undefined,
        loadPresentation: async () => undefined,
        saveSnapshot: async () => true,
        savePresentation: async () => true,
      });

      await engine.home("7d");
      const readsAfterHome = fullReads(calls).length;
      expect(readsAfterHome).toBe(1);

      let release: (() => void) | undefined;
      gate = {
        promise: new Promise<void>((resolve) => {
          release = resolve;
        }),
        release: () => release?.(),
      };
      const foreground = engine.project("p1", "7d");
      await vi.advanceTimersByTimeAsync(0);

      // The first grace fires while the foreground refresh owns the queue.
      await vi.advanceTimersByTimeAsync(INTERVAL);
      expect(fullReads(calls)).toHaveLength(readsAfterHome);

      gate = undefined;
      release?.();
      await foreground;

      // Finishing foreground work does not schedule a wider scan.
      const readsAfterForeground = fullReads(calls).length;
      await vi.advanceTimersByTimeAsync(INTERVAL);
      await vi.advanceTimersByTimeAsync(0);
      expect(fullReads(calls)).toHaveLength(readsAfterForeground);
      await engine.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("extends lifetime only on the older side after 30d coverage", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("30d");
    const baseline = calls.length;

    await engine.home("lifetime");

    const reads = fullReads(calls, baseline);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.params).toHaveProperty("untilMs", NOW - 30 * DAY);
    expect(reads[0]?.params).not.toHaveProperty("sinceMs");
    await engine.close();
  });

  it("coalesces rapid range requests into the wider refresh", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await Promise.all([engine.home("24h"), engine.home("7d", true), engine.home("30d")]);

    const reads = fullReads(calls);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.params).toMatchObject({
      sinceMs: NOW - 30 * DAY,
      untilMs: NOW,
    });
    await engine.close();
  });

  it("cancels the low-priority extension on close and flushes a useful sidecar", async () => {
    vi.useFakeTimers();
    try {
      const db = baseDb();
      const { engine, calls, savedPresentations } = harness(db);
      await engine.home("7d", true);
      const beforeClose = calls.filter((call) => call.method === "withSnapshot").length;
      await engine.close();
      expect(savedPresentations.length).toBeGreaterThan(0);
      const afterClose = calls.filter((call) => call.method === "withSnapshot").length;
      vi.advanceTimersByTime(3 * INTERVAL);
      expect(calls.filter((call) => call.method === "withSnapshot")).toHaveLength(afterClose);
      expect(afterClose).toBeLessThanOrEqual(beforeClose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a changed-identity warm DTO before the cached serve", async () => {
    const db = baseDb();
    const warmHome = homeFromDataset(db, "24h");
    const target = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!target) throw new Error("msg_o missing");
    target.tokens.input = 401;
    db.updatedAt.set(rowKey("ses_other", "msg_o"), NOW);
    db.identity = identity({ inode: "new" });
    const calls: ReaderCall[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => undefined,
      loadPresentation: async () => ({
        home: { "24h": warmHome },
        project: [],
        sourceIdentity: identity({ inode: "old" }),
        savedAtMs: NOW,
        coverage: { sinceMs: NOW - DAY, untilMs: NOW },
      }),
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(701);
    expect(calls.some((call) => call.method === "loadCompletedRows")).toBe(true);
    expect(home.stale).toBe(false);
    await engine.close();
  });

  it("keeps a warm DTO stale when the source identity check is unavailable", async () => {
    const db = baseDb();
    db.status = "missing";
    const warmHome = homeFromDataset(db, "24h");
    const calls: ReaderCall[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW + 60_000,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => undefined,
      loadPresentation: async () => ({
        home: { "24h": warmHome },
        project: [],
        sourceIdentity: db.identity,
        savedAtMs: NOW,
        coverage: { sinceMs: NOW - DAY, untilMs: NOW },
      }),
      saveSnapshot: async () => true,
      savePresentation: async () => true,
    });

    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(700);
    expect(home.stale).toBe(true);
    await engine.close();
  });

  it("does at most one refresh per interval across viewer ticks", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db);
    await engine.home("24h");
    const baseline = calls.filter((call) => call.method === "withSnapshot").length;

    for (const offset of [60_000, 120_000, 300_000, 600_000]) {
      setNow(NOW + offset);
      await engine.home("24h");
    }
    await engine.refresh();
    const after = calls.filter((call) => call.method === "withSnapshot").length;
    expect(after - baseline).toBeLessThanOrEqual(2);
    await engine.close();
  });

  it("performs no autonomous work without a request", async () => {
    vi.useFakeTimers();
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    const baseline = calls.length;
    vi.advanceTimersByTime(3 * INTERVAL);
    expect(calls.length).toBe(baseline);
    await engine.close();
    vi.useRealTimers();
  });

  it("bounds detail/project caches across repeated navigation", async () => {
    const db = baseDb();
    for (let index = 0; index < 20; index += 1) {
      const id = `ses_nav_${index}`;
      db.sessions[id] = session(id, `p_nav_${index}`);
      db.projects[`p_nav_${index}`] = {
        id: `p_nav_${index}`,
        name: `Nav ${index}`,
        directories: [],
        worktrees: [],
      };
      db.rows.push(row(id, `msg_nav_${index}`, NOW - HOUR, { input: index + 1 }));
    }
    const { engine, savedStates, setNow } = harness(db);
    for (let index = 0; index < 20; index += 1) {
      setNow(NOW + index * 61_000);
      await engine.project(`p_nav_${index}`, "24h");
      await engine.session(`ses_nav_${index}`);
    }
    await flushAsync();
    const last = savedStates[savedStates.length - 1];
    if (!last) throw new Error("expected saved state");
    expect(last.presentation?.project.length ?? 0).toBeLessThanOrEqual(12);
    await engine.close();
  });

  it("notifies the host once when a refresh produces a new generation", async () => {
    const db = baseDb();
    const { engine, generations } = harness(db);
    await engine.home("24h");
    generations.length = 0;
    db.rows.push(row("ses_root", "msg_generation", NOW - 30 * 60_000, { input: 5 }));
    await engine.refresh();
    expect(generations).toHaveLength(1);
    expect(generations[0]).toBeGreaterThan(0);
    await engine.refresh();
    expect(generations).toHaveLength(1);
    await engine.close();
  });

  it("serializes generation-captured writes and never publishes a null sidecar", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    const writes: string[] = [];
    let releaseFirst: (() => void) | undefined;
    let concurrent = 0;
    let maxConcurrent = 0;
    let nullPresentationWrites = 0;
    const savedSnapshots: PersistedAnalyticsState[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => undefined,
      loadPresentation: async () => undefined,
      saveSnapshot: async (_path, state, savedAtMs) => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        savedSnapshots.push(encodeAnalyticsState(state, savedAtMs));
        if (!releaseFirst) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        concurrent -= 1;
        writes.push("snapshot");
        return true;
      },
      savePresentation: async (_path, state) => {
        if (!state.presentation) nullPresentationWrites += 1;
        writes.push("presentation");
        return true;
      },
    });

    await engine.home("24h");
    await vi.waitFor(() => expect(savedSnapshots.length).toBeGreaterThan(0));
    const target = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!target) throw new Error("msg_o missing");
    target.tokens.input = 401;
    db.updatedAt.set(rowKey("ses_other", "msg_o"), NOW);
    await engine.refresh();

    expect(maxConcurrent).toBe(1);
    releaseFirst?.();
    await vi.waitFor(() => expect(savedSnapshots.length).toBeGreaterThanOrEqual(2));
    const latest = savedSnapshots[savedSnapshots.length - 1];
    expect(latest?.fingerprints.some((fingerprint) => fingerprint[4] === 401)).toBe(true);
    expect(maxConcurrent).toBe(1);
    expect(nullPresentationWrites).toBe(0);
    await engine.close();
  });

  it("retains a dirty compact revision through failed writes and retries on close", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    const states: AnalyticsState[] = [];
    let attempts = 0;
    let releaseFirst: (() => void) | undefined;
    let nowMs = NOW;
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => nowMs,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      loadSnapshot: async () => undefined,
      loadPresentation: async () => undefined,
      saveSnapshot: async (_path, state) => {
        attempts += 1;
        if (attempts === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return false;
        }
        if (attempts === 2) return false;
        states.push(cloneState(state));
        return true;
      },
      savePresentation: async () => true,
    });

    await engine.home("24h");
    await vi.waitFor(() => expect(attempts).toBe(1));
    const target = db.rows.find((entry) => entry.messageID === "msg_o");
    if (!target) throw new Error("msg_o missing");
    target.tokens.input = 401;
    db.updatedAt.set(rowKey("ses_other", "msg_o"), NOW);
    await engine.refresh();
    nowMs = NOW + 1;
    await engine.refresh();

    releaseFirst?.();
    await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(2));
    expect(states).toHaveLength(0);
    await engine.close();
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(states).toHaveLength(1);
    const occurrence = states[0]?.occurrences.get("msg_o");
    if (!states[0] || !occurrence) throw new Error("expected retried snapshot");
    expect(states[0].fingerprints[occurrence.fingerprintIndex]?.[4]).toBe(401);
  });

  it("drains queued persistence during close within a bound", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    const engine = createAnalyticsEngine({
      reader: createFakeReader(db, calls),
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      closeWriteTimeoutMs: 10,
      loadSnapshot: async () => undefined,
      loadPresentation: async () => undefined,
      saveSnapshot: async () => await new Promise<boolean>(() => {}),
      savePresentation: async () => true,
    });
    await engine.home("24h");
    const started = Date.now();
    await engine.close();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("prunes orphan fingerprint tuples after removals", async () => {
    const db = baseDb();
    for (let index = 0; index < 80; index += 1) {
      db.rows.push(row("ses_root", `msg_prune_${index}`, NOW - HOUR + index, { input: index + 5 }));
    }
    const { engine, savedStates, setNow } = harness(db, { fullRepairIntervalMs: 1 });
    await engine.home("lifetime");
    await flushAsync();
    db.rows = db.rows.filter((entry) => !/^msg_prune_(?:[0-5]?\d)$/.test(entry.messageID));
    setNow(NOW + 1);
    await engine.refresh();
    await flushAsync();
    const last = savedStates[savedStates.length - 1];
    if (!last) throw new Error("expected saved state");
    expect(last.fingerprints.length).toBeLessThanOrEqual(last.occurrences.size + 32);
    expect(await engine.session("ses_root")).toEqual(analytics(datasetOf(db)).session("ses_root"));
    await engine.close();
  });
});

function sumRows(rows: readonly { tokens: CostedTokens }[]): number {
  return rows.reduce((total, entry) => total + entry.tokens.total, 0);
}

const GROUP_RANGES = ["24h", "7d", "30d", "lifetime"] as const;

describe("analytics engine: grouped model/provider transport", () => {
  it("matches Home totals and windows for every range with full lifetime coverage", async () => {
    const db = baseDb();
    const ancient = row("ses_root", "msg_ancient", NOW - 40 * DAY, { input: 9_000 });
    const missingIds = row("ses_other", "msg_missing_ids", NOW - HOUR, { input: 50 });
    missingIds.providerID = undefined;
    missingIds.modelID = undefined;
    db.rows.push(ancient, missingIds);
    db.updatedAt.set(rowKey(ancient.sessionID, ancient.messageID), ancient.completedAtMs);
    db.updatedAt.set(rowKey(missingIds.sessionID, missingIds.messageID), missingIds.completedAtMs);
    const { engine } = harness(db);

    // A prior finite view must not downgrade the later lifetime certification.
    await engine.home("30d");

    for (const range of GROUP_RANGES) {
      const home = await engine.home(range);
      const grouped = await engine.groups({ range, dimension: "model" });
      expect(grouped.range).toBe(range);
      expect(grouped.dimension).toBe("model");
      expect(grouped.window).toEqual(home.usage.window);
      expect(grouped.bucketUnit).toBe(home.usage.bucketUnit);
      expect(grouped.buckets).toHaveLength(home.usage.buckets.length);
      expect(grouped.totals).toEqual(home.usage.totals);
      expect(grouped.stepCount).toBe(home.usage.stepCount);
      expect(grouped.sessionCount).toBe(home.usage.sessionCount);
      // Every raw identity, including the missing one, stays represented.
      expect(sumRows(grouped.rows)).toBe(grouped.totals.total);
      expect(grouped.rows.some((entry) => entry.identity.kind === "unknown")).toBe(true);
    }

    const lifetime = await engine.groups({ range: "lifetime", dimension: "model" });
    const ancientRow = lifetime.rows.find(
      (entry) => entry.identity.kind === "known" && entry.identity.id === "gpt-5",
    );
    expect(ancientRow?.tokens.input).toBeGreaterThanOrEqual(9_000);
    await engine.close();
  });

  it("reuses the certified Home epoch and exact window instead of a sampled clock", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    const home = await engine.home("24h");
    const certifiedWindow = home.usage.window;
    expect(certifiedWindow.untilMs).toBe(NOW);

    setNow(NOW + 5 * 60_000);
    const grouped = await engine.groups({ range: "24h", dimension: "provider" });
    expect(grouped.window).toEqual(certifiedWindow);
    expect(grouped.stale).toBe(false);

    setNow(NOW + 2 * HOUR);
    await engine.refresh();
    const refreshedHome = await engine.home("24h");
    const refreshedGroup = await engine.groups({ range: "24h", dimension: "provider" });
    expect(refreshedGroup.window).toEqual(refreshedHome.usage.window);
    expect(refreshedGroup.totals).toEqual(refreshedHome.usage.totals);
    expect(refreshedGroup.window.untilMs).toBe(NOW + 2 * HOUR);
    await engine.close();
  });

  it("reads no raw payloads for warm grouped and detail queries", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("7d", true);
    const baseline = calls.length;

    const modelDetailQuery: AnalyticsGroupQuery = {
      range: "7d",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "known", id: "gpt-5" } },
    };
    const providerDetailQuery: AnalyticsGroupQuery = {
      range: "7d",
      dimension: "model",
      filter: { dimension: "provider", identity: { kind: "known", id: "openai" } },
    };
    const queries: AnalyticsGroupQuery[] = [
      { range: "7d", dimension: "model" },
      { range: "7d", dimension: "provider" },
      modelDetailQuery,
      providerDetailQuery,
    ];

    for (const query of queries) {
      const first = await engine.groups(query);
      expect(first.stepCount).toBeGreaterThan(0);
      const second = await engine.groups(query);
      expect(second).toEqual(first);
    }

    const modelDetail = await engine.groups(modelDetailQuery);
    expect(modelDetail.rows[0]?.identity).toEqual({ kind: "known", id: "openai" });
    expect(modelDetail.rows[0]?.children[0]?.identity).toEqual({ kind: "known", id: "gpt-5" });
    const providerDetail = await engine.groups(providerDetailQuery);
    expect(providerDetail.rows[0]?.identity).toEqual({ kind: "known", id: "gpt-5" });
    expect(providerDetail.rows[0]?.children[0]?.identity).toEqual({ kind: "known", id: "openai" });

    expect(calls).toHaveLength(baseline);
    await engine.close();
  });

  it("keeps known-empty, literal unknown ids and missing identities distinct", async () => {
    const db = baseDb();
    const missingModel = row("ses_other", "msg_missing_ids", NOW - HOUR, { input: 77, output: 0 });
    missingModel.modelID = undefined;
    const literalUnknown = row(
      "ses_root",
      "msg_literal_unknown",
      NOW - HOUR,
      { input: 33, output: 0 },
      { providerID: "openai", modelID: "unknown" },
    );
    db.rows.push(missingModel, literalUnknown);
    db.updatedAt.set(
      rowKey(missingModel.sessionID, missingModel.messageID),
      missingModel.completedAtMs,
    );
    db.updatedAt.set(
      rowKey(literalUnknown.sessionID, literalUnknown.messageID),
      literalUnknown.completedAtMs,
    );
    const { engine } = harness(db);
    await engine.home("24h");

    const unknownFilter = {
      range: "24h",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "unknown" } },
    } satisfies AnalyticsGroupQuery;
    const unknown = await engine.groups(unknownFilter);
    expect(unknown.filter).toEqual(unknownFilter.filter);
    expect(unknown.totals.total).toBe(77);

    const literal = await engine.groups({
      range: "24h",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "known", id: "unknown" } },
    });
    expect(literal.totals.total).toBe(33);

    const empty = await engine.groups({
      range: "24h",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "known", id: "" } },
    });
    expect(empty.filter).toEqual({
      dimension: "model",
      identity: { kind: "known", id: "" },
    });
    expect(empty.totals.total).toBe(0);
    expect(empty.stepCount).toBe(0);
    expect(empty.sessionCount).toBe(0);
    expect(empty.rows).toEqual([]);
    expect(empty.series).toEqual([]);
    expect(empty.buckets.every((bucket) => bucket.startMs < bucket.endMs)).toBe(true);
    expect(empty.stale).toBe(false);
    await engine.close();
  });

  it("invalidates grouped snapshots after a scoped contribution edit", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    await engine.home("24h");
    const before = await engine.groups({ range: "24h", dimension: "model" });
    const beforeTotal = before.totals.total;
    const beforeGpt = before.rows.find(
      (entry) => entry.identity.kind === "known" && entry.identity.id === "gpt-5",
    );
    if (!beforeGpt) throw new Error("expected a gpt-5 group");

    const edited = db.rows.find((entry) => entry.messageID === "msg_b");
    if (!edited) throw new Error("expected msg_b");
    edited.modelID = "gpt-5-mini";
    db.updatedAt.set(rowKey(edited.sessionID, edited.messageID), NOW + 1_000);
    await engine.session("ses_root");

    const after = await engine.groups({ range: "24h", dimension: "model" });
    expect(after.totals.total).toBe(beforeTotal);
    const mini = after.rows.find(
      (entry) => entry.identity.kind === "known" && entry.identity.id === "gpt-5-mini",
    );
    expect(mini?.tokens.input).toBe(200);
    const gpt = after.rows.find(
      (entry) => entry.identity.kind === "known" && entry.identity.id === "gpt-5",
    );
    expect(gpt?.tokens.input).toBe(beforeGpt.tokens.input - 200);
    await engine.close();
  });

  it("clears grouped snapshots on source replacement and re-reads history", async () => {
    const db = baseDb();
    const { engine, calls } = harness(db);
    await engine.home("24h");
    const before = await engine.groups({ range: "24h", dimension: "model" });
    expect(before.totals.input).toBe(700);

    db.rows = [row("ses_root", "msg_replaced", NOW - HOUR, { input: 42 })];
    db.identity = identity({ inode: "999" });
    const replaceStart = calls.length;
    await engine.refresh();
    const after = await engine.groups({ range: "24h", dimension: "model" });
    expect(after.totals.input).toBe(42);
    expect(after.rows.map((entry) => entry.identity)).toEqual([{ kind: "known", id: "gpt-5" }]);
    expect(fullReads(calls, replaceStart).length).toBeGreaterThanOrEqual(1);
    await engine.close();
  });

  it("retains last-good grouped data while stale and never fabricates zero from an absent source", async () => {
    const coldDb = baseDb();
    coldDb.status = "missing";
    const cold = harness(coldDb);
    await expect(cold.engine.groups({ range: "24h", dimension: "model" })).rejects.toMatchObject({
      code: "unavailable",
    });
    await cold.engine.close();

    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("24h");
    const before = await engine.groups({ range: "24h", dimension: "model" });
    db.status = "missing";
    setNow(NOW + INTERVAL + 1);
    await engine.refresh();
    const after = await engine.groups({ range: "24h", dimension: "model" });
    expect(after.stale).toBe(true);
    expect(after.totals).toEqual(before.totals);
    expect(after.window).toEqual(before.window);
    await engine.close();
  });

  it("keeps the Home lifetime window across a local-day boundary", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    const home = await engine.home("lifetime");
    const certifiedWindow = home.usage.window;
    const certifiedBuckets = home.usage.buckets.map(({ startMs, endMs }) => ({ startMs, endMs }));

    // Crossing a daily bucket boundary must not move a first grouped lifetime
    // read past the window Home already certified.
    setNow(NOW + 2 * DAY);
    const grouped = await engine.groups({ range: "lifetime", dimension: "model" });
    expect(grouped.window).toEqual(certifiedWindow);
    expect(grouped.buckets).toEqual(certifiedBuckets);
    expect(grouped.totals).toEqual(home.usage.totals);
    expect(grouped.stale).toBe(true);
    await engine.close();
  });

  it("schedules a stale background refresh for a new grouped query like Home", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db);
    await engine.home("24h");
    const baseline = calls.length;

    setNow(NOW + INTERVAL + 1);
    const grouped = await engine.groups({ range: "24h", dimension: "model" });
    expect(grouped.stale).toBe(true);
    await flushAsync();

    const backgroundReads = calls.slice(baseline).filter((call) => call.method === "withSnapshot");
    expect(backgroundReads).toHaveLength(1);
    await engine.close();
  });

  it("attempts one refresh for an uncovered grouped range when the source is unavailable", async () => {
    const groupDb = baseDb();
    const grouped = harness(groupDb);
    await grouped.engine.home("24h");
    groupDb.status = "missing";
    const groupBaseline = grouped.calls.length;

    const snapshot = await grouped.engine.groups({ range: "lifetime", dimension: "model" });
    await flushAsync();

    // The failed foreground attempt already consumed this interval: no forced
    // second global refresh may bypass due/backoff.
    expect(
      grouped.calls.slice(groupBaseline).filter((call) => call.method === "withSnapshot"),
    ).toHaveLength(1);
    expect(snapshot.stale).toBe(true);

    // The same unavailable, uncovered request on Home makes one attempt too.
    const homeDb = baseDb();
    const home = harness(homeDb);
    await home.engine.home("24h");
    homeDb.status = "missing";
    const homeBaseline = home.calls.length;
    const homeSnapshot = await home.engine.home("lifetime");
    await flushAsync();
    expect(
      home.calls.slice(homeBaseline).filter((call) => call.method === "withSnapshot"),
    ).toHaveLength(1);
    expect(homeSnapshot.stale).toBe(true);

    // Last-good partial lifetime data is served truthfully stale, matching
    // Home's exact fallback window rather than fabricated complete history.
    expect(snapshot.totals).toEqual(homeSnapshot.usage.totals);
    expect(snapshot.window).toEqual(homeSnapshot.usage.window);
    await grouped.engine.close();
    await home.engine.close();
  });

  it("does not let a scoped refresh certify a global grouped window", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("24h");
    const before = await engine.groups({ range: "24h", dimension: "model" });
    const certifiedWindow = before.window;

    setNow(NOW + INTERVAL - 1);
    await engine.project("p1", "lifetime");
    const after = await engine.groups({ range: "24h", dimension: "model" });
    expect(after.window).toEqual(certifiedWindow);
    expect(after.stale).toBe(false);
    await engine.close();
  });
});

function zeroRow(
  sessionID: string,
  messageID: string,
  atMs: number,
  extra: Partial<OpenCodeRawAssistantRow> = {},
): OpenCodeRawAssistantRow {
  return row(
    sessionID,
    messageID,
    atMs,
    { input: 0, output: 0, cacheRead: 0 },
    {
      cost: 0,
      providerID: "zero-labs",
      modelID: "zero-1",
      ...extra,
    },
  );
}

describe("analytics engine: zero-token usage exclusion", () => {
  it("excludes zero-token rows from Home, groups, and session detail", async () => {
    const db = baseDb();
    const zero = zeroRow("ses_root", "msg_zero", NOW - HOUR);
    db.rows.push(zero);
    db.updatedAt.set(rowKey(zero.sessionID, zero.messageID), zero.completedAtMs);

    const { engine } = harness(db);
    const home = await engine.home("24h");
    expect(home.usage.totals.input).toBe(700);
    expect(home.usage.stepCount).toBe(3);
    expect(home.usage.sessionCount).toBe(2);

    for (const dimension of ["model", "provider"] as const) {
      const grouped = await engine.groups({ range: "24h", dimension });
      expect(grouped.totals).toEqual(home.usage.totals);
      expect(grouped.stepCount).toBe(3);
      expect(grouped.sessionCount).toBe(2);
      expect(
        grouped.rows.some(
          (entry) => entry.identity.kind === "known" && entry.identity.id === "zero-1",
        ),
      ).toBe(false);
      expect(
        grouped.rows.some(
          (entry) => entry.identity.kind === "known" && entry.identity.id === "zero-labs",
        ),
      ).toBe(false);
      expect(
        grouped.series.some(
          (entry) =>
            entry.kind === "entity" &&
            entry.identity.kind === "known" &&
            entry.identity.id === "zero-1",
        ),
      ).toBe(false);
      expect(
        grouped.series.some(
          (entry) =>
            entry.kind === "entity" &&
            entry.identity.kind === "known" &&
            entry.identity.id === "zero-labs",
        ),
      ).toBe(false);
    }

    const session = await engine.session("ses_root");
    expect(session.steps.some((step) => step.messageId === "msg_zero")).toBe(false);
    expect(session.ownSummary.stepCount).toBe(2);
    // Metadata survives zero-token exclusion.
    expect(session.focusSessionId).toBe("ses_root");
    expect(session.nodes.some((node) => node.sessionId === "ses_root")).toBe(true);
    await engine.close();
  });

  it("rebuilds warm Home DTOs from the index when the saved presentation is legacy or previous-version", async () => {
    const db = baseDb();
    const zero = zeroRow("ses_root", "msg_zero", NOW - HOUR);
    db.rows.push(zero);
    db.updatedAt.set(rowKey(zero.sessionID, zero.messageID), zero.completedAtMs);

    // Old semantics counted the zero-token row as a step, so a legacy warm DTO
    // is observably different from a current rebuild (same tokens, extra step).
    const legacyHome = homeFromDataset(db, "24h");
    expect(legacyHome.usage.stepCount).toBe(4);
    const legacyState: AnalyticsState = {
      sessions: {},
      projects: {},
      fingerprints: [],
      fingerprintIndex: new Map(),
      occurrences: new Map(),
      extent: { sinceMs: NOW - HOUR, untilMs: NOW },
      sourceIdentity: db.identity,
      frontierAtMs: NOW,
      presentation: { home: { "24h": legacyHome }, project: [] },
    };
    const encoded = JSON.parse(
      JSON.stringify(encodeAnalyticsPresentation(legacyState, NOW)),
    ) as Record<string, unknown>;
    const unversioned = structuredClone(encoded);
    delete unversioned.presentationVersion;
    const previousVersion = structuredClone(encoded);
    previousVersion.presentationVersion = ANALYTICS_PRESENTATION_VERSION - 1;

    for (const sidecar of [unversioned, previousVersion]) {
      const warm = harness(db, {
        loadPresentation: async () => decodeAnalyticsPresentation(sidecar),
      });
      const home = await warm.engine.home("24h");
      expect(home.usage.stepCount).toBe(3);
      expect(home.usage.totals.input).toBe(700);
      await warm.engine.close();
    }
  });

  it("rebuilds a previous-version presentation from the persisted analytics index", async () => {
    const db = baseDb();
    const coldRun = harness(db);
    const cold = await coldRun.engine.home("24h");
    await coldRun.engine.close();
    const persisted = decodeAnalyticsState(
      JSON.parse(JSON.stringify(encodeAnalyticsState(coldRun.savedStates.at(-1)!, NOW))),
    )!;
    const presentation = JSON.parse(
      JSON.stringify(
        encodeAnalyticsPresentation(
          { ...persisted, presentation: coldRun.savedPresentations.at(-1)! },
          NOW,
        ),
      ),
    ) as Record<string, unknown>;
    presentation.presentationVersion = ANALYTICS_PRESENTATION_VERSION - 1;

    const warm = harness(db, {
      loadSnapshot: async () => structuredClone(persisted),
      loadPresentation: async () => decodeAnalyticsPresentation(presentation),
    });
    const rebuilt = await warm.engine.home("24h");
    expect(rebuilt.usage.stepCount).toBe(cold.usage.stepCount);
    expect(rebuilt.usage.totals).toEqual(cold.usage.totals);
    expect(rebuilt.projects).toEqual(cold.projects);
    await warm.engine.close();
  });

  it("reconciles positive→zero and zero→positive deltas without stale usage", async () => {
    const db = baseDb();
    const switchRow = row(
      "ses_root",
      "msg_switch",
      NOW - HOUR,
      { input: 50 },
      {
        providerID: "zai",
        modelID: "glm-4.7",
      },
    );
    db.rows.push(switchRow);
    db.updatedAt.set(rowKey(switchRow.sessionID, switchRow.messageID), switchRow.completedAtMs);
    const { engine, setNow } = harness(db);

    await engine.home("24h");
    const before = await engine.groups({ range: "24h", dimension: "model" });
    expect(before.totals.input).toBe(750);
    expect(
      before.rows.some(
        (entry) => entry.identity.kind === "known" && entry.identity.id === "glm-4.7",
      ),
    ).toBe(true);

    const index = db.rows.findIndex((entry) => entry.messageID === "msg_switch");
    const toZero = zeroRow("ses_root", "msg_switch", NOW - HOUR, {
      createdAtMs: switchRow.createdAtMs,
      updatedAtMs: NOW + 1,
    });
    db.rows[index] = toZero;
    db.updatedAt.set(rowKey(toZero.sessionID, toZero.messageID), NOW + 1);
    setNow(NOW + INTERVAL + 1);
    await engine.refresh();

    const afterZero = await engine.home("24h");
    expect(afterZero.usage.totals.input).toBe(700);
    const zeroGroups = await engine.groups({ range: "24h", dimension: "model" });
    expect(
      zeroGroups.rows.some(
        (entry) => entry.identity.kind === "known" && entry.identity.id === "glm-4.7",
      ),
    ).toBe(false);
    expect(
      (await engine.session("ses_root")).steps.some((step) => step.messageId === "msg_switch"),
    ).toBe(false);

    const backPositive = row(
      "ses_root",
      "msg_switch",
      NOW - HOUR,
      { input: 70 },
      {
        providerID: "zai",
        modelID: "glm-4.7",
        updatedAtMs: NOW + 2,
      },
    );
    db.rows[index] = backPositive;
    db.updatedAt.set(rowKey(backPositive.sessionID, backPositive.messageID), NOW + 2);
    setNow(NOW + 2 * INTERVAL + 1);
    await engine.refresh();

    expect((await engine.home("24h")).usage.totals.input).toBe(770);
    const restored = await engine.groups({ range: "24h", dimension: "model" });
    const zai = restored.rows.find(
      (entry) => entry.identity.kind === "known" && entry.identity.id === "glm-4.7",
    );
    expect(zai?.tokens.input).toBe(70);
    expect(
      (await engine.session("ses_root")).steps.some((step) => step.messageId === "msg_switch"),
    ).toBe(true);
    await engine.close();
  });

  it("reconciles silent positive→zero and zero→positive edits on full repair", async () => {
    const db = baseDb();
    const switchRow = row(
      "ses_root",
      "msg_silent",
      NOW - HOUR,
      { input: 50 },
      {
        providerID: "zai",
        modelID: "glm-4.7",
      },
    );
    db.rows.push(switchRow);
    db.updatedAt.set(rowKey(switchRow.sessionID, switchRow.messageID), NOW - HOUR);
    const { engine, setNow } = harness(db, { fullRepairIntervalMs: 0 });

    await engine.home("24h");
    expect((await engine.home("24h")).usage.totals.input).toBe(750);

    const index = db.rows.findIndex((entry) => entry.messageID === "msg_silent");
    // Payload changes without a source-timestamp move: only a full repair can
    // observe this edit. The range read must remain unfiltered so the zero row
    // is projected and the previously owned positive contribution is removed.
    db.rows[index] = zeroRow("ses_root", "msg_silent", NOW - HOUR, {
      createdAtMs: switchRow.createdAtMs,
    });
    setNow(NOW + 1);
    await engine.refresh();
    expect((await engine.home("24h")).usage.totals.input).toBe(700);
    const zeroGroups = await engine.groups({ range: "24h", dimension: "model" });
    expect(
      zeroGroups.rows.some(
        (entry) => entry.identity.kind === "known" && entry.identity.id === "glm-4.7",
      ),
    ).toBe(false);

    db.rows[index] = row(
      "ses_root",
      "msg_silent",
      NOW - HOUR,
      { input: 70 },
      {
        providerID: "zai",
        modelID: "glm-4.7",
      },
    );
    setNow(NOW + 2);
    await engine.refresh();
    expect((await engine.home("24h")).usage.totals.input).toBe(770);
    const restored = await engine.groups({ range: "24h", dimension: "model" });
    expect(
      restored.rows.find(
        (entry) => entry.identity.kind === "known" && entry.identity.id === "glm-4.7",
      )?.tokens.input,
    ).toBe(70);
    await engine.close();
  });

  it("does not shortcut filtered lifetime when only zero-token rows are indexed", async () => {
    const db = baseDb();
    // The initial 24h extent owns membership but no usage.
    const zero = zeroRow("ses_root", "msg_zero_recent", NOW - HOUR);
    // Older positive history matches the filter but lies outside the extent.
    const older = row(
      "ses_root",
      "msg_old_match",
      NOW - 45 * DAY,
      { input: 900 },
      { providerID: "zai", modelID: "glm-4.7" },
    );
    db.rows = [zero, older];
    db.updatedAt.clear();
    db.updatedAt.set(rowKey(zero.sessionID, zero.messageID), zero.completedAtMs);
    db.updatedAt.set(rowKey(older.sessionID, older.messageID), older.completedAtMs);

    const { engine } = harness(db);
    await engine.home("24h");

    const result = await engine.groups({
      range: "lifetime",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "known", id: "glm-4.7" } },
    });

    // The zero-only shortcut would return an empty stale snapshot before the
    // older matching positive history was read.
    expect(result.stale).toBe(false);
    expect(result.totals.input).toBe(900);
    expect(result.stepCount).toBe(1);
    expect(
      result.rows.find((entry) => entry.identity.kind === "known" && entry.identity.id === "zai")
        ?.tokens.input,
    ).toBe(900);
    await engine.close();
  });
});

describe("analytics engine: scoped provider/model lifetime", () => {
  it("serves detail lifetime from owned hours without awaiting a raw read", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    const baseReader = createFakeReader(db, calls);
    let releaseRead: (() => void) | undefined;
    let gateArmed = false;
    const reader: AnalyticsReader = {
      async withSnapshot<T>(
        read: (snapshot: OpenCodeStorageSnapshot) => T | Promise<T>,
      ): Promise<OpenCodeStorageSnapshotResult<T>> {
        if (gateArmed) {
          gateArmed = false;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return baseReader.withSnapshot(read);
      },
    };
    const { engine } = harness(db, { reader });

    const home = await engine.home("24h");
    const query: AnalyticsGroupQuery = {
      range: "lifetime",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "known", id: "gpt-5" } },
    };
    const baseline = calls.length;
    gateArmed = true;
    let resolved = false;
    const pending = engine.groups(query).then((snapshot) => {
      resolved = true;
      return snapshot;
    });
    await flushAsync();
    // The render completes while the background lifetime read is still gated.
    expect(resolved).toBe(true);
    const partial = await pending;
    expect(partial.stale).toBe(true);
    expect(partial.totals).toEqual(home.usage.totals);
    expect(partial.window.untilMs).toBe(NOW);

    // A repeat render is served from the same owned data/cache, not another read.
    const repeated = await engine.groups(query);
    expect(repeated.totals).toEqual(partial.totals);
    expect(repeated.stale).toBe(true);

    releaseRead?.();
    await flushAsync();
    await flushAsync();
    const backgroundReads = calls.slice(baseline).filter((call) => call.method === "withSnapshot");
    expect(backgroundReads).toHaveLength(1);

    // The completed background lifetime read extends the extent; the next
    // detail render re-derives from owned hours without touching SQLite.
    const beforeComplete = calls.length;
    const complete = await engine.groups(query);
    expect(complete.totals.input).toBe(1_500);
    expect(complete.stale).toBe(false);
    expect(calls).toHaveLength(beforeComplete);
    await engine.close();
  });

  it("keeps a cached partial scoped lifetime stale until refresh covers lifetime", async () => {
    const db = baseDb();
    const calls: ReaderCall[] = [];
    const baseReader = createFakeReader(db, calls);
    let releaseRead: (() => void) | undefined;
    let gateArmed = false;
    const reader: AnalyticsReader = {
      async withSnapshot<T>(
        read: (snapshot: OpenCodeStorageSnapshot) => T | Promise<T>,
      ): Promise<OpenCodeStorageSnapshotResult<T>> {
        if (gateArmed) {
          gateArmed = false;
          await new Promise<void>((resolve) => {
            releaseRead = resolve;
          });
        }
        return baseReader.withSnapshot(read);
      },
    };
    const { engine } = harness(db, { reader });
    const home = await engine.home("24h");
    const query: AnalyticsGroupQuery = {
      range: "lifetime",
      dimension: "provider",
      filter: { dimension: "model", identity: { kind: "known", id: "gpt-5" } },
    };
    const baseline = calls.length;
    gateArmed = true;
    const partial = await engine.groups(query);
    expect(partial.stale).toBe(true);
    expect(partial.totals).toEqual(home.usage.totals);
    const partialOrigin = startOfZonedUnit(NOW - HOUR, "day", HOST_ZONE);
    expect(partial.buckets[0]?.startMs).toBe(partialOrigin);

    // Cached partial data stays explicitly stale and never issues a second
    // foreground read while the scheduled lifetime refresh is in flight.
    const cached = await engine.groups(query);
    expect(cached.stale).toBe(true);
    expect(cached.totals).toEqual(partial.totals);
    expect(cached.buckets[0]?.startMs).toBe(partialOrigin);

    releaseRead?.();
    await flushAsync();
    await flushAsync();
    const foregroundReads = calls.slice(baseline).filter((call) => call.method === "withSnapshot");
    expect(foregroundReads).toHaveLength(1);
    // The refresh requests full lifetime row coverage, not another 24h slice.
    const lifetimeRowReads = calls
      .slice(baseline)
      .filter((call) => call.method === "loadCompletedRows");
    expect(lifetimeRowReads.some((call) => call.params?.sinceMs === undefined)).toBe(true);

    const readsBeforeComplete = calls.filter((call) => call.method === "withSnapshot").length;
    const complete = await engine.groups(query);
    expect(complete.stale).toBe(false);
    expect(complete.totals.input).toBe(1_500);
    // Full owned history now anchors the grouped lifetime range at the oldest
    // owned step, not session metadata or the partial 24h slice.
    expect(complete.buckets[0]?.startMs).toBe(startOfZonedUnit(NOW - 2 * DAY, "day", HOST_ZONE));
    expect(calls.filter((call) => call.method === "withSnapshot")).toHaveLength(
      readsBeforeComplete,
    );
    await engine.close();
  });

  it("back off repeated scoped lifetime fills while the source is unavailable", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db);
    const home = await engine.home("24h");
    db.status = "missing";
    const baseline = calls.length;

    const query: AnalyticsGroupQuery = {
      range: "lifetime",
      dimension: "model",
      filter: { dimension: "provider", identity: { kind: "known", id: "openai" } },
    };
    const first = await engine.groups(query);
    expect(first.stale).toBe(true);
    expect(first.totals).toEqual(home.usage.totals);
    await flushAsync();
    expect(calls.slice(baseline).filter((call) => call.method === "withSnapshot")).toHaveLength(1);

    // Cached partial data must not force a new source read on every render.
    setNow(NOW + 1_000);
    const second = await engine.groups(query);
    expect(second.stale).toBe(true);
    expect(second.totals).toEqual(first.totals);
    await flushAsync();
    expect(calls.slice(baseline).filter((call) => call.method === "withSnapshot")).toHaveLength(1);
    await engine.close();
  });
});

describe("analytics engine: interval activity", () => {
  it("keeps recorded effort across a warm restart without a source read", async () => {
    const db = baseDb();
    db.rows.push(
      row(
        "ses_root",
        "msg_effort_default",
        NOW - HOUR + 1_000,
        { input: 500 },
        {
          variant: "default",
        },
      ),
      row("ses_root", "msg_effort_high", NOW - HOUR + 2_000, { input: 600 }, { variant: "high" }),
      row("ses_root", "msg_effort_empty", NOW - HOUR + 3_000, { input: 700 }, { variant: "" }),
      row("ses_root", "msg_effort_none", NOW - HOUR + 4_000, { input: 800 }),
    );
    const first = harness(db);
    await first.engine.home("24h");
    await flushAsync();
    await first.engine.close();
    const persisted = first.savedStates.at(-1);
    if (!persisted) throw new Error("expected a persisted state");
    expect(persisted.occurrences.get("msg_effort_default")?.variant).toBe("default");
    expect(persisted.occurrences.get("msg_effort_high")?.variant).toBe("high");

    const calls: ReaderCall[] = [];
    const second = harness(db, {
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => structuredClone(persisted),
    });
    const result = await second.engine.activity({
      intervals: [{ startMs: NOW - 2 * HOUR, endMs: NOW }],
      providerIds: ["openai"],
    });

    // A warm activity read hydrates the persisted model only.
    expect(calls).toHaveLength(0);
    const entries = result.intervals[0]?.entries ?? [];
    expect(entries.map((entry) => entry.effort)).toEqual(["default", "high", undefined]);
    expect(
      entries.find((entry) => entry.effort === "default")?.tokens.input,
    ).toBeGreaterThanOrEqual(500);
    expect(entries.find((entry) => entry.effort === "high")?.tokens.input).toBeGreaterThanOrEqual(
      600,
    );
    expect(entries.some((entry) => entry.effort === "")).toBe(false);
    await second.engine.close();
  });

  it("reports incomplete activity coverage when the index starts after the interval", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    // The 24h refresh indexes only the last day, so a two-day-old interval was
    // never read: an empty result there is not evidence of no activity.
    await engine.home("24h");
    await flushAsync();
    // The older history cannot be read, so the index keeps starting too late.
    db.status = "unreadable";

    const result = await engine.activity({
      intervals: [{ startMs: NOW - 2 * DAY, endMs: NOW - 2 * DAY + HOUR }],
      providerIds: ["openai"],
    });

    expect(result.coverage?.complete).toBe(false);
    await engine.close();
  });

  // A Usage read's intervals always end "now", past the last sync. Answering
  // before the sync it schedules left the first provider group of every read
  // uncertified for good.
  it("certifies a read that reaches past the last sync by waiting for that sync", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();
    setNow(NOW + 2 * HOUR);

    const result = await engine.activity({
      intervals: [{ startMs: NOW - HOUR, endMs: NOW + 2 * HOUR }],
      providerIds: ["openai"],
    });

    expect(result.coverage).toEqual({ complete: true, stale: false });
    await engine.close();
  });

  // The first sync after a start reconciles the whole index and can take
  // minutes: a read must show what it holds instead of waiting for it.
  it("does not wait for the first sync after a start", async () => {
    const db = baseDb();
    const first = harness(db);
    await first.engine.home("24h");
    await flushAsync();
    await first.engine.close();
    const persisted = first.savedStates.at(-1);
    if (!persisted) throw new Error("expected persisted state");
    const second = harness(db, {
      now: NOW + 2 * HOUR,
      loadSnapshot: async () => cloneState(persisted),
    });
    const query = {
      intervals: [{ startMs: NOW - HOUR, endMs: NOW + 2 * HOUR }],
      providerIds: ["openai"],
    };

    expect((await second.engine.activity(query)).coverage?.complete).toBe(false);
    await vi.waitFor(async () =>
      expect((await second.engine.activity(query)).coverage?.complete).toBe(true),
    );
    await second.engine.close();
  });

  const pastLastSync = {
    intervals: [{ startMs: NOW - HOUR, endMs: NOW + 2 * HOUR }],
    providerIds: ["openai"],
  };

  it("does not wait when the next sync is a full repair", async () => {
    const { engine, setNow } = harness(baseDb(), { fullRepairIntervalMs: HOUR });
    await engine.home("24h");
    await flushAsync();
    setNow(NOW + 2 * HOUR);

    expect((await engine.activity(pastLastSync)).coverage?.complete).toBe(false);
    await engine.close();
  });

  it("does not wait for a pending completion beyond the cursor overlap", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("24h");
    db.rows.push(row("ses_root", "msg_future", NOW + HOUR, { input: 50 }));
    db.updatedAt.set(rowKey("ses_root", "msg_future"), NOW + HOUR);
    await engine.refresh();
    await flushAsync();
    setNow(NOW + 2 * HOUR);

    expect((await engine.activity(pastLastSync)).coverage?.complete).toBe(false);
    await engine.close();
  });

  it("does not start waiting while closing", async () => {
    const db = baseDb();
    const inner = createFakeReader(db, []);
    let gate = Promise.resolve();
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        await gate;
        return inner.withSnapshot(read);
      },
    };
    const { engine, setNow } = harness(db, { reader });
    await engine.home("24h");
    await flushAsync();
    let release = () => {};
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setNow(NOW + 2 * HOUR);
    const inFlight = engine.refresh();
    const closed = engine.close();

    // The sync stays gated, so a read that waits for it never answers.
    expect((await engine.activity(pastLastSync)).coverage?.complete).toBe(false);
    release();
    await Promise.all([inFlight, closed]);
  });

  it("reports incomplete activity coverage when the index ends before the interval", async () => {
    const db = baseDb();
    const { engine, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();
    // Two hours later the newest interval reaches past the last indexed sync,
    // and the source cannot be read to extend it.
    setNow(NOW + 2 * HOUR);
    db.status = "unreadable";

    const result = await engine.activity({
      intervals: [{ startMs: NOW + HOUR, endMs: NOW + HOUR + HOUR / 2 }],
      providerIds: ["openai"],
    });

    expect(result.coverage).toMatchObject({ complete: false, stale: true });
    await engine.close();
  });

  it("certifies activity coverage for an interval inside the indexed extent", async () => {
    const db = baseDb();
    const { engine } = harness(db);
    await engine.home("24h");
    await flushAsync();

    const result = await engine.activity({
      intervals: [{ startMs: NOW - 2 * HOUR, endMs: NOW - HOUR }],
      providerIds: ["openai"],
    });

    expect(result.coverage).toEqual({ complete: true, stale: false });
    expect(result.intervals[0]?.entries.length).toBeGreaterThan(0);
    await engine.close();
  });

  /**
   * A worker restarted well inside the refresh interval (no refresh is due by
   * time) whose presentation was saved after its last index checkpoint, as a
   * close does.
   */
  async function restartedAfterClose() {
    const db = baseDb();
    const first = harness(db);
    await first.engine.home("24h");
    await flushAsync();
    await first.engine.close();
    const persisted = first.savedStates.at(-1);
    const presentation = first.savedPresentations.at(-1);
    if (!persisted || !presentation) throw new Error("expected persisted state");
    const warm: WarmAnalyticsPresentation = {
      ...structuredClone(presentation),
      sourceIdentity: db.identity,
      savedAtMs: (persisted.savedAtMs ?? NOW) + 60_000,
    };
    const second = harness(db, {
      now: NOW + 2 * 60_000,
      loadSnapshot: async () => cloneState(persisted),
      loadPresentation: async () => structuredClone(warm),
    });
    const query = {
      intervals: [{ startMs: NOW - 2 * HOUR, endMs: NOW - HOUR }],
      providerIds: ["openai"],
    };
    return { db, second, query };
  }

  it("refreshes at once when a restart finds the presentation newer than the index", async () => {
    const { second, query } = await restartedAfterClose();
    // The read cannot certify the span yet, but the sync it just started is
    // running: the partial answer says so instead of looking final.
    expect((await second.engine.activity(query)).coverage).toEqual({
      complete: false,
      stale: false,
      syncing: true,
    });
    await vi.waitFor(async () =>
      expect((await second.engine.activity(query)).coverage).toEqual({
        complete: true,
        stale: false,
      }),
    );
    await second.engine.close();
  });

  it("retries a failed restart refresh only when the interval is due", async () => {
    const { db, second, query } = await restartedAfterClose();
    const snapshotReads = () =>
      second.calls.filter((call) => call.method === "withSnapshot").length;
    db.status = "unreadable";
    // The first read starts the restart refresh at once; it fails.
    await second.engine.activity(query);
    await vi.waitFor(() => expect(snapshotReads()).toBe(1));
    await flushAsync();
    // Further reads inside the interval neither force nor queue another read.
    for (let index = 0; index < 5; index += 1) {
      expect((await second.engine.activity(query)).coverage?.complete).toBe(false);
    }
    await flushAsync();
    expect(snapshotReads()).toBe(1);
    // Once the interval is due and the source is back, coverage recovers.
    db.status = "ok";
    second.setNow(NOW + 2 * 60_000 + INTERVAL);
    await vi.waitFor(async () =>
      expect((await second.engine.activity(query)).coverage?.complete).toBe(true),
    );
    await second.engine.close();
  });

  it("notifies the host when a refresh only advances the activity coverage", async () => {
    const db = baseDb();
    const { engine, setNow, generations } = harness(db);
    const query = {
      intervals: [{ startMs: NOW + HOUR, endMs: NOW + HOUR + HOUR / 2 }],
      providerIds: ["openai"],
    };
    await engine.home("24h");
    await flushAsync();
    setNow(NOW + 2 * HOUR);
    const before = generations.length;

    // The refresh the read forces advances only the extent: no indexed row
    // changes, yet coverage becomes certified, so the host must be told.
    expect((await engine.activity(query)).coverage).toEqual({ complete: true, stale: false });
    expect(generations.length).toBeGreaterThan(before);
    await engine.close();
  });
});

describe("analytics engine: activity without full model hydration", () => {
  function without<K extends keyof OpenCodeRawAssistantRow>(
    value: OpenCodeRawAssistantRow,
    key: K,
  ): OpenCodeRawAssistantRow {
    const copy = { ...value };
    delete copy[key];
    return copy;
  }

  function activityDb(): FakeDb {
    const db = baseDb();
    const extra = [
      // One fork group whose copies record different efforts: the owner
      // selection, not the first copy, decides the reported effort.
      row("ses_root", "msg_effort_fork", NOW - 3 * HOUR, { input: 30 }, { variant: "high" }),
      row("ses_other", "msg_effort_copy", NOW - 3 * HOUR, { input: 30 }, { variant: "low" }),
      without(row("ses_root", "msg_unidentified", NOW - 4 * HOUR, { input: 40 }), "modelID"),
      without(row("ses_root", "msg_unmatched", NOW - 4 * HOUR, { input: 50 }), "providerID"),
      without(
        row("ses_other", "msg_unpriced", NOW - 5 * HOUR, { input: 60 }, { modelID: "no-model" }),
        "cost",
      ),
      row("ses_other", "msg_zero", NOW - 2 * HOUR, { input: 0, output: 0 }),
      row("ses_other", "msg_month", NOW - 20 * DAY, { input: 70 }),
      row(
        "ses_other",
        "msg_year",
        NOW - 200 * DAY,
        { input: 80 },
        { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
      ),
    ];
    for (const entry of extra) {
      db.rows.push(entry);
      db.updatedAt.set(rowKey(entry.sessionID, entry.messageID), entry.completedAtMs);
    }
    return db;
  }

  // The first interval ends exactly at the fork group's completion, the second
  // starts there: the group belongs to the first interval only.
  const recent = {
    intervals: [
      { startMs: NOW - 6 * HOUR, endMs: NOW - 3 * HOUR },
      { startMs: NOW - 3 * HOUR, endMs: NOW },
    ],
    providerIds: ["openai", "anthropic"],
  };
  const older = {
    intervals: [
      { startMs: NOW - 300 * DAY, endMs: NOW - 10 * DAY },
      { startMs: NOW - 6 * HOUR, endMs: NOW },
    ],
    providerIds: ["openai", "anthropic"],
  };

  async function persistedIndex(db: FakeDb): Promise<AnalyticsState> {
    const first = harness(db);
    await first.engine.home("lifetime");
    await flushAsync();
    await first.engine.close();
    const saved = first.savedStates.at(-1);
    if (!saved) throw new Error("expected a persisted index");
    return cloneState(saved);
  }

  /** Activity from an engine whose full model is hydrated before the read. */
  async function hydratedActivity(
    db: FakeDb,
    persisted: AnalyticsState,
    query: typeof recent,
    now = NOW,
  ) {
    const reference = harness(db, { now, loadSnapshot: async () => cloneState(persisted) });
    await reference.engine.home("lifetime");
    const result = await reference.engine.activity(query);
    expect((await reference.engine.stats()).phases?.modelUpdate?.count).toBeGreaterThan(0);
    await reference.engine.close();
    return result;
  }

  function phaseCount(stats: { phases?: Record<string, { count: number }> }, label: string) {
    return stats.phases?.[label]?.count ?? 0;
  }

  it("answers activity reads exactly without hydrating the full model", async () => {
    const db = activityDb();
    const persisted = await persistedIndex(db);
    const { engine } = harness(db, { loadSnapshot: async () => cloneState(persisted) });

    const first = await engine.activity(recent);
    // An older start extends the activity model instead of rebuilding it.
    const second = await engine.activity(older);
    const again = await engine.activity(recent);
    const stats = await engine.stats();
    expect(phaseCount(stats, "modelUpdate")).toBe(0);
    expect(phaseCount(stats, "activityModelUpdate")).toBe(2);

    expect(first).toEqual(await hydratedActivity(db, persisted, recent));
    expect(second).toEqual(await hydratedActivity(db, persisted, older));
    expect(again).toEqual(first);

    const [before, after] = first.intervals;
    // The fork group is owned once, with the owner's recorded effort.
    expect(before?.entries.filter((entry) => entry.modelId === "gpt-5")).toHaveLength(1);
    expect(before?.entries.find((entry) => entry.modelId === "gpt-5")?.stepCount).toBe(1);
    expect(before?.unidentifiedSteps).toBe(1);
    expect(before?.unmatchedSteps).toBe(1);
    expect(before?.incomplete).toBe(true);
    expect(after?.entries.map((entry) => entry.stepCount)).toEqual([3]);
    expect(second.intervals[0]?.entries.map((entry) => entry.modelId)).toEqual([
      "claude-sonnet-4-5",
      "gpt-5",
    ]);
    expect(first.coverage).toEqual({ complete: true, stale: false });
    await engine.close();
  });

  it("keeps the activity model exact across incremental refreshes", async () => {
    const db = activityDb();
    const persisted = await persistedIndex(db);
    const scoped = harness(db, { loadSnapshot: async () => cloneState(persisted) });
    await scoped.engine.activity(recent);

    // New activity, an in-place revision, a removal, a changed effort and a
    // step whose revised completion moves it before the activity model's bound.
    const added = row("ses_root", "msg_new", NOW + 5 * 60_000, { input: 11 });
    db.rows.push(added);
    db.updatedAt.set(rowKey(added.sessionID, added.messageID), NOW + 5 * 60_000);
    const update = (messageId: string, change: Partial<OpenCodeRawAssistantRow>, at: number) => {
      const index = db.rows.findIndex((entry) => entry.messageID === messageId);
      const current = db.rows[index];
      if (!current) throw new Error(`expected ${messageId}`);
      db.rows[index] = { ...current, ...change };
      db.updatedAt.set(rowKey(current.sessionID, messageId), at);
    };
    update(
      "msg_b",
      { tokens: { input: 200, output: 77, reasoning: 0, cacheRead: 0, cacheWrite: 0 } },
      NOW + 6 * 60_000,
    );
    update("msg_effort_fork", { variant: "medium" }, NOW + 7 * 60_000);
    update("msg_effort_copy", { variant: "medium" }, NOW + 7 * 60_000);
    update(
      "msg_unpriced",
      { createdAtMs: NOW - 9 * HOUR, completedAtMs: NOW - 9 * HOUR },
      NOW + 8 * 60_000,
    );
    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_o");
    const later = NOW + INTERVAL + 10 * 60_000;
    scoped.setNow(later);
    const shifted = {
      ...recent,
      intervals: [
        { startMs: NOW - 6 * HOUR, endMs: NOW - 3 * HOUR },
        { startMs: NOW - 3 * HOUR, endMs: later },
      ],
    };
    // A stale read schedules the bounded background refresh on its own.
    const generations = scoped.generations.length;
    expect((await scoped.engine.activity(shifted)).coverage?.stale).toBe(true);
    await vi.waitFor(() => expect(scoped.generations.length).toBeGreaterThan(generations));
    await flushAsync();

    const result = await scoped.engine.activity(shifted);
    expect(result.coverage).toEqual({ complete: true, stale: false });
    const stats = await scoped.engine.stats();
    expect(phaseCount(stats, "modelUpdate")).toBe(0);
    const saved = scoped.savedStates.at(-1);
    if (!saved) throw new Error("expected a persisted index");
    expect(result).toEqual(await hydratedActivity(db, cloneState(saved), shifted, later));
    expect(result.intervals[0]?.entries.find((entry) => entry.modelId === "gpt-5")?.effort).toBe(
      "medium",
    );
    expect(result.intervals[0]?.unpricedTokens).toBe(0);
    await scoped.engine.close();
  });

  it("sums an hour in index order when a read widens inside that hour", async () => {
    const db = baseDb();
    const hour = Math.floor((NOW - 3 * HOUR) / HOUR) * HOUR;
    // Recorded costs whose float sum depends on the addition order.
    const costs = [0.2, 0.3, 0.1];
    costs.forEach((cost, index) => {
      const entry = row(
        "ses_other",
        `msg_float_${index}`,
        hour + (index + 1) * 10 * 60_000,
        { input: 5 },
        { modelID: "no-model", cost },
      );
      db.rows.push(entry);
      db.updatedAt.set(rowKey(entry.sessionID, entry.messageID), entry.completedAtMs);
    });
    const persisted = await persistedIndex(db);
    const { engine } = harness(db, { loadSnapshot: async () => cloneState(persisted) });
    const query = (startMs: number) => ({
      intervals: [{ startMs, endMs: hour + HOUR }],
      providerIds: ["openai"],
    });
    // The first read starts after the first two steps; the second covers all.
    await engine.activity(query(hour + 25 * 60_000));
    const widened = await engine.activity(query(hour));
    expect(phaseCount(await engine.stats(), "modelUpdate")).toBe(0);
    expect(widened).toEqual(await hydratedActivity(db, persisted, query(hour)));
    await engine.close();
  });

  it("uses the full model once it is hydrated", async () => {
    const db = activityDb();
    const persisted = await persistedIndex(db);
    const { engine } = harness(db, { loadSnapshot: async () => cloneState(persisted) });
    const scoped = await engine.activity(recent);
    await engine.home("lifetime");
    const builds = phaseCount(await engine.stats(), "activityModelUpdate");

    expect(await engine.activity(older)).toEqual(await hydratedActivity(db, persisted, older));
    expect(await engine.activity(recent)).toEqual(scoped);
    expect(phaseCount(await engine.stats(), "activityModelUpdate")).toBe(builds);
    await engine.close();
  });
});

describe("SQLite analytics store parity with the JSON baseline", () => {
  type Mode = "json" | "sqlite";

  function parityDb(): FakeDb {
    const db = baseDb();
    const extra = [
      row("ses_root", "msg_effort", NOW - 3 * HOUR, { input: 30 }, { variant: "high" }),
      row(
        "ses_child",
        "msg_missing_cache",
        NOW - 5 * HOUR,
        { input: 7, output: 3 },
        { cacheReadMissing: true, cacheWriteMissing: true, cost: undefined },
      ),
      row("ses_other", "msg_zero", NOW - 4 * HOUR, { input: 0, output: 0 }),
      row("ses_other", "msg_month", NOW - 20 * DAY, { input: 50 }, { modelID: "gpt-5-mini" }),
      row("ses_other", "msg_year", NOW - 200 * DAY, { input: 60 }, { providerID: "anthropic" }),
    ];
    for (const entry of extra) {
      db.rows.push(entry);
      db.updatedAt.set(rowKey(entry.sessionID, entry.messageID), entry.completedAtMs);
    }
    return db;
  }

  // A no-change global refresh deliberately does not checkpoint the compact
  // index; whether a still-pending earlier write happens to capture its newer
  // frontier depends only on write latency. Both backends therefore let queued
  // writes finish before the next step, so the comparison never depends on how
  // slow the JSON file write is.
  const inFlight = new Set<Promise<boolean>>();
  function trackWrite(write: Promise<boolean>): Promise<boolean> {
    inFlight.add(write);
    void write.finally(() => inFlight.delete(write));
    return write;
  }
  async function settle(): Promise<void> {
    do {
      await Promise.allSettled([...inFlight]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } while (inFlight.size > 0);
  }
  /** Stores this describe created for the SQLite mode; closed with their engine. */
  const openStores: AnalyticsStore[] = [];
  /**
   * Close one engine and let every write it queued land before anything reads
   * the persisted files again. `close()` bounds its drain at two seconds, so on
   * a loaded machine the final sidecar/index writes could still be in flight
   * here — and a restart that read the files then saw an epoch one clock step
   * older, which is the off-by-a-minute window the full run once reported.
   */
  async function closeEngine(engine: ReturnType<typeof createAnalyticsEngine>): Promise<void> {
    await engine.close();
    await settle();
    for (const store of openStores.splice(0)) store.close();
  }

  function engineFor(
    mode: Mode,
    db: FakeDb,
    root: string,
    clock: { value: number },
    calls: ReaderCall[] = [],
    indexOnly = false,
  ) {
    const persistence: {
      loadSnapshot?: (path: string) => Promise<AnalyticsState | undefined>;
      saveSnapshot?: (path: string, state: AnalyticsState, savedAtMs: number) => Promise<boolean>;
      loadPresentation?: (path: string) => Promise<WarmAnalyticsPresentation | undefined>;
      savePresentation?: (
        path: string,
        state: AnalyticsState,
        savedAtMs: number,
      ) => Promise<boolean>;
      store?: AnalyticsStore;
    } =
      mode === "json"
        ? {
            loadSnapshot: loadAnalyticsSnapshot,
            saveSnapshot: (path: string, state: AnalyticsState, savedAtMs: number) =>
              trackWrite(writeLegacyAnalyticsSnapshot(path, state, savedAtMs)),
            loadPresentation: readLegacyAnalyticsPresentation,
            savePresentation: (path: string, state: AnalyticsState, savedAtMs: number) =>
              trackWrite(writeLegacyAnalyticsPresentation(path, state, savedAtMs)),
          }
        : {};
    if (mode !== "json") {
      // The store's own writes must join the tracked set too: a restart below
      // may only read the database once every queued write has landed, in
      // either backend. `close()` bounds its own drain, so under a loaded
      // machine the last writes can still be in flight when it returns.
      const store = createAnalyticsStore({ snapshotPath: join(root, "analytics-v3.json") });
      openStores.push(store);
      persistence.store = {
        ...store,
        saveSnapshot: (state: AnalyticsState, savedAtMs: number, delta?: AnalyticsPersistDelta) =>
          trackWrite(store.saveSnapshot(state, savedAtMs, delta)),
        savePresentation: (state: AnalyticsState, savedAtMs: number) =>
          trackWrite(store.savePresentation(state, savedAtMs)),
      };
    }
    return createAnalyticsEngine({
      // Index-only restarts see an unreadable source, so every DTO, including
      // detail-only metadata such as reasoning effort, comes from the persisted
      // occurrences rather than a corrective source read.
      reader: createFakeReader(indexOnly ? { ...db, status: "unreadable" } : db, calls),
      now: () => clock.value,
      refreshIntervalMs: INTERVAL,
      snapshotPath: join(root, "analytics-v3.json"),
      ...persistence,
      // Index-only restarts rebuild every DTO from the persisted occurrences.
      ...(indexOnly
        ? { loadPresentation: async () => undefined, savePresentation: async () => true }
        : {}),
    });
  }

  async function views(engine: ReturnType<typeof createAnalyticsEngine>) {
    const homes = [];
    for (const range of ["24h", "7d", "30d", "lifetime"] as const) {
      homes.push(await engine.home(range));
    }
    const projects = [];
    for (const projectId of ["p1", "p2"]) {
      for (const range of ["7d", "lifetime"] as const) {
        projects.push(await engine.project(projectId, range));
      }
    }
    const sessions = [];
    for (const sessionId of ["ses_root", "ses_child", "ses_other"]) {
      sessions.push(await engine.session(sessionId));
    }
    const groups = [];
    for (const dimension of ["model", "provider"] as const) {
      groups.push(await engine.groups({ range: "lifetime", dimension }));
    }
    const activity = await engine.activity({
      intervals: [
        { startMs: NOW - 6 * HOUR, endMs: NOW },
        { startMs: NOW - 30 * DAY, endMs: NOW - 10 * DAY },
      ],
      providerIds: ["openai", "anthropic"],
    });
    return { homes, projects, sessions, groups, activity };
  }

  /** One shared history: revisions, removals, fork copies, a source replacement. */
  async function scenario(mode: Mode, root: string) {
    const db = parityDb();
    const clock = { value: NOW };
    const observed: unknown[] = [];

    const first = engineFor(mode, db, root, clock);
    await views(first);
    await settle();
    // New activity, an in-place revision, a removal and a changed effort.
    const added = row("ses_root", "msg_new", NOW + 5 * 60_000, { input: 11 });
    db.rows.push(added);
    db.updatedAt.set(rowKey(added.sessionID, added.messageID), NOW + 5 * 60_000);
    const revisedIndex = db.rows.findIndex((entry) => entry.messageID === "msg_b");
    const revised = db.rows[revisedIndex];
    if (!revised) throw new Error("expected msg_b");
    db.rows[revisedIndex] = { ...revised, tokens: { ...revised.tokens, output: 77 } };
    db.updatedAt.set(rowKey("ses_root", "msg_b"), NOW + 6 * 60_000);
    db.rows = db.rows.filter((entry) => entry.messageID !== "msg_o");
    const effortIndex = db.rows.findIndex((entry) => entry.messageID === "msg_effort");
    const effort = db.rows[effortIndex];
    if (!effort) throw new Error("expected msg_effort");
    db.rows[effortIndex] = { ...effort, variant: "low" };
    db.updatedAt.set(rowKey("ses_root", "msg_effort"), NOW + 7 * 60_000);
    clock.value = NOW + INTERVAL + 10 * 60_000;
    await first.refresh();
    observed.push(await views(first));
    await closeEngine(first);

    // Restart on the persisted index.
    clock.value += 60_000;
    const second = engineFor(mode, db, root, clock);
    observed.push(await views(second));
    await settle();
    await second.refresh();
    observed.push(await views(second));
    await closeEngine(second);
    const indexOnly = engineFor(mode, db, root, clock, [], true);
    observed.push(await views(indexOnly));
    await closeEngine(indexOnly);

    // Source database replacement: a different file with different history.
    db.identity = identity({ inode: "999" });
    db.rows = db.rows.filter((entry) => entry.sessionID !== "ses_other");
    clock.value += INTERVAL + 60_000;
    const third = engineFor(mode, db, root, clock);
    await third.refresh();
    observed.push(await views(third));
    await closeEngine(third);
    clock.value += 60_000;
    const fourth = engineFor(mode, db, root, clock);
    observed.push(await views(fourth));
    await closeEngine(fourth);
    const fifth = engineFor(mode, db, root, clock, [], true);
    observed.push(await views(fifth));
    await closeEngine(fifth);
    return observed;
  }

  it("serves identical Home, Project, Session, group and activity results across restarts", async () => {
    const jsonRoot = mkdtempSync(join(tmpdir(), "ocq-parity-json-"));
    const sqliteRoot = mkdtempSync(join(tmpdir(), "ocq-parity-sqlite-"));
    try {
      const json = await scenario("json", jsonRoot);
      const sqlite = await scenario("sqlite", sqliteRoot);
      expect(sqlite).toEqual(json);
      expect(existsSync(join(sqliteRoot, "analytics.sqlite"))).toBe(true);
      expect(existsSync(join(sqliteRoot, "analytics-v3.json"))).toBe(false);
      expect(existsSync(join(jsonRoot, "analytics.sqlite"))).toBe(false);
    } finally {
      rmSync(jsonRoot, { recursive: true, force: true });
      rmSync(sqliteRoot, { recursive: true, force: true });
    }
  });

  it("restarts from a migrated JSON index with identical results and no full source projection", async () => {
    const legacyRoot = mkdtempSync(join(tmpdir(), "ocq-parity-migrate-"));
    const referenceRoot = mkdtempSync(join(tmpdir(), "ocq-parity-reference-"));
    try {
      const prime = async (root: string) => {
        const clock = { value: NOW };
        const engine = engineFor("json", parityDb(), root, clock);
        await views(engine);
        await closeEngine(engine);
      };
      await prime(legacyRoot);
      await prime(referenceRoot);
      expect(existsSync(join(legacyRoot, "analytics-v3.json"))).toBe(true);

      const calls: ReaderCall[] = [];
      const migrated = engineFor("sqlite", parityDb(), legacyRoot, { value: NOW + 60_000 }, calls);
      const after = await views(migrated);
      await closeEngine(migrated);
      const reference = engineFor("json", parityDb(), referenceRoot, { value: NOW + 60_000 });
      const expected = await views(reference);
      await closeEngine(reference);

      expect(after).toEqual(expected);
      expect(fullReads(calls)).toEqual([]);
      expect(existsSync(join(legacyRoot, "analytics-v3.json"))).toBe(false);
      expect(existsSync(join(legacyRoot, "analytics-v3.json.presentation.json"))).toBe(false);
      expect(existsSync(join(legacyRoot, "analytics.sqlite"))).toBe(true);
    } finally {
      rmSync(legacyRoot, { recursive: true, force: true });
      rmSync(referenceRoot, { recursive: true, force: true });
    }
  });
});

describe("analytics engine: sync notifications", () => {
  function syncingEngine(
    db: FakeDb,
    syncStates: boolean[],
    observed: Array<boolean | undefined>,
  ): ReturnType<typeof createAnalyticsEngine> {
    const calls: ReaderCall[] = [];
    const baseReader = createFakeReader(db, calls);
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        observed.push(syncStates.at(-1));
        return baseReader.withSnapshot(read);
      },
    };
    return createAnalyticsEngine({
      reader,
      now: () => NOW,
      refreshIntervalMs: INTERVAL,
      snapshotPath: "memory.json",
      onSyncing: (value) => syncStates.push(value),
      loadSnapshot: async () => undefined,
      saveSnapshot: async () => true,
      loadPresentation: async () => undefined,
      savePresentation: async () => true,
    });
  }

  it("announces a running sync before the first storage read and clears it after", async () => {
    const syncStates: boolean[] = [];
    const observed: Array<boolean | undefined> = [];
    const engine = syncingEngine(baseDb(), syncStates, observed);

    await engine.refresh();

    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((value) => value === true)).toBe(true);
    expect(syncStates).toEqual([true, false]);

    await engine.refresh();
    expect(syncStates).toEqual([true, false, true, false]);
    await engine.close();
  });

  it("clears the sync flag when the storage read fails", async () => {
    const syncStates: boolean[] = [];
    const reader: AnalyticsReader = {
      async withSnapshot() {
        throw new Error("unreadable");
      },
    };
    const engine = createAnalyticsEngine({
      reader,
      now: () => NOW,
      snapshotPath: "memory.json",
      onSyncing: (value) => syncStates.push(value),
      loadSnapshot: async () => undefined,
      saveSnapshot: async () => true,
      loadPresentation: async () => undefined,
      savePresentation: async () => true,
    });

    await engine.refresh();

    expect(syncStates).toEqual([true, false]);
    await engine.close();
  });
});

describe("analytics engine: activity syncing coverage", () => {
  /**
   * A harness whose storage reads can be held open, so a global sync is
   * observably running while an activity read answers.
   */
  function gatedHarness(): Harness & {
    reads: () => number;
    hold: () => void;
    release: () => void;
  } {
    const db = baseDb();
    const inner = createFakeReader(db, []);
    let reads = 0;
    let gate: Promise<void> | undefined;
    let open: (() => void) | undefined;
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        reads += 1;
        if (gate !== undefined) await gate;
        return inner.withSnapshot(read);
      },
    };
    return {
      ...harness(db, { reader }),
      reads: () => reads,
      hold: () => {
        gate = new Promise<void>((resolve) => {
          open = resolve;
        });
      },
      release: () => {
        open?.();
        open = undefined;
        gate = undefined;
      },
    };
  }

  it("reports a running global sync as syncing in activity coverage, then clears it", async () => {
    const gated = gatedHarness();
    const { engine } = gated;
    await engine.home("24h");
    await engine.refresh();
    const query = {
      intervals: [{ startMs: NOW - 2 * HOUR, endMs: NOW - HOUR }],
      providerIds: ["openai"],
    };
    const readsBefore = gated.reads();
    gated.hold();
    const sync = engine.refresh();
    await vi.waitFor(() => expect(gated.reads()).toBe(readsBefore + 1));

    // The sync holds its storage read, so the activity answer is served while
    // it runs: the covered numbers are certified but the sync is still open.
    const running = await engine.activity(query);
    expect(running.coverage).toMatchObject({ complete: true, stale: false, syncing: true });

    gated.release();
    await sync;
    expect((await engine.activity(query)).coverage).toEqual({ complete: true, stale: false });
    await engine.close();
  });

  it("answers an activity read at once while a forced refresh is running", async () => {
    const gated = gatedHarness();
    const { engine } = gated;
    await engine.home("24h");
    await engine.refresh();
    const readsBefore = gated.reads();
    gated.hold();
    const sync = engine.refresh("30d");
    await vi.waitFor(() => expect(gated.reads()).toBe(readsBefore + 1));

    // The span ends after the indexed extent, which would otherwise wait for a sync.
    const answer = await engine.activity({
      intervals: [{ startMs: NOW - HOUR, endMs: NOW + HOUR }],
      providerIds: ["openai"],
    });
    expect(answer.coverage).toMatchObject({ complete: false, syncing: true });

    gated.release();
    await sync;
    await engine.close();
  });

  it("reports the background sync a read starts as syncing in its own answer", async () => {
    const gated = gatedHarness();
    gated.hold();
    const query = {
      intervals: [{ startMs: NOW - HOUR, endMs: NOW }],
      providerIds: ["openai"],
    };

    // Nothing covered the span, so this read schedules the sync itself: the
    // partial answer it returns must already say the sync is in flight.
    const answer = await gated.engine.activity(query);
    expect(answer.coverage).toMatchObject({ complete: false, syncing: true });

    gated.release();
    await gated.engine.close();
  });

  it("keeps a scoped failure silent: only a global sync ends a card's wait", async () => {
    const db = baseDb();
    const { engine, generations, calls, setNow } = harness(db);
    await engine.home("24h");
    await engine.refresh();
    const reads = () => calls.filter((call) => call.method === "withSnapshot").length;
    const readsBefore = reads();
    const generationsBefore = generations.length;
    db.status = "unreadable";
    // Past the refresh interval, so the project read is stale and schedules
    // its own scoped attempt.
    setNow(NOW + INTERVAL + 1);

    await engine.project("p1", "24h").catch(() => undefined);
    await vi.waitFor(() => expect(reads()).toBe(readsBefore + 1));
    expect(generations.length).toBe(generationsBefore);
    await engine.close();
  });

  it("notifies the host once when a global sync fails, and retries only when due", async () => {
    const db = baseDb();
    const { engine, generations, calls } = harness(db);
    await engine.home("24h");
    await engine.refresh();
    const reads = () => calls.filter((call) => call.method === "withSnapshot").length;
    const readsBefore = reads();
    const generationsBefore = generations.length;
    db.status = "unreadable";
    const query = {
      intervals: [{ startMs: NOW - HOUR, endMs: NOW + 2 * HOUR }],
      providerIds: ["openai"],
    };

    const failed = await engine.activity(query);
    expect(failed.coverage).toMatchObject({ complete: false, stale: true });
    expect(failed.coverage?.syncing).toBeUndefined();
    await vi.waitFor(() => expect(reads()).toBe(readsBefore + 1));
    await vi.waitFor(() => expect(generations.length).toBe(generationsBefore + 1));

    // The refresh interval and the attempt backoff still bound retries: later
    // reads inside the interval neither start a sync nor notify again.
    for (let index = 0; index < 5; index += 1) {
      expect((await engine.activity(query)).coverage?.syncing).toBeUndefined();
    }
    expect(reads()).toBe(readsBefore + 1);
    expect(generations.length).toBe(generationsBefore + 1);
    await engine.close();
  });
});

describe("analytics engine: due future completion", () => {
  async function persistedIndex(db: FakeDb): Promise<AnalyticsState> {
    const first = harness(db);
    await first.engine.home("24h");
    await flushAsync();
    await first.engine.close();
    const saved = first.savedStates.at(-1);
    if (!saved) throw new Error("expected a persisted state");
    return cloneState(saved);
  }

  function addRow(db: FakeDb, entry: OpenCodeRawAssistantRow, updatedAtMs: number): void {
    db.rows.push(entry);
    db.updatedAt.set(rowKey(entry.sessionID, entry.messageID), updatedAtMs);
  }

  /**
   * A persisted index whose completion marker is due but whose marker row was
   * never indexed (it completed while still in the future). `markerRowUpdatedAt`
   * decides whether the delta's five-minute overlap can return it.
   */
  async function markerState(markerRowUpdatedAt: number) {
    const db = baseDb();
    const persisted = await persistedIndex(db);
    const marker = NOW + 30_000;
    const cursor = NOW - 1_000;
    addRow(
      db,
      row("ses_root", "msg_future", marker, { input: 900 }, { createdAtMs: NOW - 2 * HOUR }),
      markerRowUpdatedAt,
    );
    // A newer write moves the cursor close to the marker.
    addRow(db, row("ses_root", "msg_wrote", cursor, { input: 5 }), cursor);
    persisted.sourceCursorAtMs = cursor;
    persisted.futureCompletionAtMs = marker;
    persisted.frontierAtMs = cursor;
    persisted.lastFullRepairAtMs = NOW - HOUR;
    const calls: ReaderCall[] = [];
    const second = harness(db, {
      now: NOW + 60_000,
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => cloneState(persisted),
    });
    await second.engine.activity({
      intervals: [{ startMs: NOW - HOUR, endMs: NOW + 2 * HOUR }],
      providerIds: ["openai"],
    });
    await flushAsync();
    return { second, calls };
  }

  it("re-projects the identity set when a due marker row is outside the delta overlap", async () => {
    // time_updated two hours behind the completion: the delta can never see it.
    const { second } = await markerState(NOW - 2 * HOUR);

    const home = await second.engine.home("24h");
    expect(home.usage.totals.input).toBe(700 + 900 + 5);
    await second.engine.close();
  });

  it("keeps the cheap delta when the marker row is inside the cursor overlap", async () => {
    const { second, calls } = await markerState(NOW - 2_000);

    const home = await second.engine.home("24h");
    expect(home.usage.totals.input).toBe(700 + 900 + 5);
    // No full identity projection: the marker row came back with the delta.
    expect(
      calls.some(
        (call) => call.method === "loadRevisions" && call.params?.updatedSinceMs === undefined,
      ),
    ).toBe(false);
    await second.engine.close();
  });

  it("releases a genuine engine-created marker through the delta", async () => {
    const db = baseDb();
    const persisted = await persistedIndex(db);
    const marker = NOW + 10 * 60_000;
    // A completion more than five minutes ahead of now is the only way the
    // engine itself stores a marker; time_updated sits just before it, as on a
    // normal row.
    addRow(
      db,
      row("ses_root", "msg_genuine_future", marker, { input: 123 }, { createdAtMs: NOW }),
      marker - 100,
    );

    const setting = harness(db, { loadSnapshot: async () => cloneState(persisted) });
    await setting.engine.home("24h");
    await setting.engine.refresh();
    await flushAsync();
    const marked = setting.savedStates.at(-1);
    if (!marked) throw new Error("expected a persisted state");
    expect(marked.futureCompletionAtMs).toBe(marker);
    await setting.engine.close();

    // A later write moves the cursor to within the marker's overlap.
    addRow(
      db,
      row("ses_root", "msg_genuine_wrote", marker - 60_000, { input: 5 }),
      marker - 60_000,
    );
    const advancing = harness(db, {
      now: marker - 60_000,
      loadSnapshot: async () => cloneState(marked),
    });
    await advancing.engine.home("24h");
    await advancing.engine.refresh();
    await flushAsync();
    const advanced = advancing.savedStates.at(-1);
    if (!advanced) throw new Error("expected a persisted state");
    expect(advanced.futureCompletionAtMs).toBe(marker);
    await advancing.engine.close();

    const calls: ReaderCall[] = [];
    const releasing = harness(db, {
      now: marker + 60_000,
      reader: createFakeReader(db, calls),
      loadSnapshot: async () => cloneState(advanced),
    });
    await releasing.engine.home("24h");
    await releasing.engine.refresh();
    const home = await releasing.engine.home("24h");
    expect(home.usage.totals.input).toBe(700 + 123 + 5);
    expect(
      calls.some(
        (call) => call.method === "loadRevisions" && call.params?.updatedSinceMs === undefined,
      ),
    ).toBe(false);
    await releasing.engine.close();
  });
});

describe("analytics engine: batched sync announcements", () => {
  it("announces again for each batch so the host can re-arm its cap", async () => {
    const syncStates: boolean[] = [];
    const inner = createFakeReader(baseDb(), []);
    let engine!: ReturnType<typeof createAnalyticsEngine>;
    let secondQueued = false;
    const reader: AnalyticsReader = {
      async withSnapshot(read) {
        if (!secondQueued) {
          secondQueued = true;
          // Queue another batch while this one is in flight.
          void engine.refresh();
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        return inner.withSnapshot(read);
      },
    };
    engine = createAnalyticsEngine({
      reader,
      now: () => NOW,
      snapshotPath: "memory.json",
      onSyncing: (value) => syncStates.push(value),
      loadSnapshot: async () => undefined,
      saveSnapshot: async () => true,
      loadPresentation: async () => undefined,
      savePresentation: async () => true,
    });

    await engine.refresh();

    expect(syncStates.filter(Boolean).length).toBeGreaterThanOrEqual(2);
    expect(syncStates.at(-1)).toBe(false);
    expect(syncStates.slice(0, -1).every((value) => value === true)).toBe(true);
    await engine.close();
  });

  it("backs off the next global attempt after a failure even if a scoped batch succeeds", async () => {
    const db = baseDb();
    const { engine, calls, setNow } = harness(db);
    await engine.home("24h");
    await flushAsync();
    setNow(NOW + INTERVAL + 1);
    db.status = "missing";
    await engine.refresh();
    await flushAsync();

    // A scoped read succeeds and must not re-open the global attempt window.
    db.status = "ok";
    await engine.project("p1", "24h");
    await flushAsync();
    const reads = calls.filter((call) => call.method === "withSnapshot").length;

    await engine.activity({
      intervals: [{ startMs: NOW - HOUR, endMs: NOW + 2 * HOUR }],
      providerIds: ["openai"],
    });
    await flushAsync();
    expect(calls.filter((call) => call.method === "withSnapshot")).toHaveLength(reads);
    await engine.close();
  });

  it("announces before every storage phase inside a batch", async () => {
    const db = baseDb();
    const seed = harness(db);
    await seed.engine.home("24h");
    await flushAsync();
    await seed.engine.close();
    const persisted = cloneState(seed.savedStates.at(-1)!);
    // A due repair forces both a revision projection and a payload read.
    persisted.lastFullRepairAtMs = NOW - 8 * 86_400_000;

    const sequence: string[] = [];
    const inner = createFakeReader(db, []);
    const reader: AnalyticsReader = {
      withSnapshot(read) {
        return inner.withSnapshot((snapshot) =>
          read(
            new Proxy(snapshot, {
              get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver);
                if (typeof value !== "function") return value;
                if (prop === "readMessageRevisions") {
                  return (params?: unknown) => {
                    sequence.push("revision");
                    return value.call(target, params);
                  };
                }
                if (prop === "readCompletedAssistantRows") {
                  return (params?: unknown) => {
                    sequence.push("payload");
                    return value.call(target, params);
                  };
                }
                return value.bind(target);
              },
            }),
          ),
        );
      },
    };
    const engine = createAnalyticsEngine({
      reader,
      now: () => NOW + INTERVAL + 1,
      snapshotPath: "memory.json",
      onSyncing: (value) => sequence.push(value ? "sync:true" : "sync:false"),
      loadSnapshot: async () => cloneState(persisted),
      saveSnapshot: async () => true,
      loadPresentation: async () => undefined,
      savePresentation: async () => true,
    });

    await engine.home("24h");
    await engine.refresh();
    await engine.close();

    const reads = sequence.flatMap((entry, index) =>
      entry === "revision" || entry === "payload" ? [index] : [],
    );
    expect(reads.length).toBeGreaterThan(0);
    for (const index of reads) expect(sequence[index - 1]).toBe("sync:true");
    expect(sequence.at(-1)).toBe("sync:false");
  });
});

it("syncs for the caller's range when it has no interests of its own", async () => {
  const { engine, calls } = harness(baseDb());

  await engine.refresh("30d");

  expect(calls.filter((call) => call.method === "loadCompletedRows")).not.toHaveLength(0);
  await engine.close();
});

it("rejects a forced refresh whose batch failed", async () => {
  const db = baseDb();
  const working = createFakeReader(db, []);
  let locked = false;
  const { engine } = harness(db, {
    reader: {
      ...working,
      withSnapshot: (read) => {
        if (locked) throw new Error("source is locked");
        return working.withSnapshot(read);
      },
    },
  });
  await engine.home("30d");
  locked = true;

  await expect(engine.refresh("30d")).rejects.toThrow();

  locked = false;
  await expect(engine.refresh("30d")).resolves.toBeUndefined();
  await engine.close();
});
