import { describe, expect, it } from "vitest";
import { buildSyntheticUsageSnapshot } from "../scripts/fixtures/synthetic-usage.mjs";
import type {
  AnalyticsGroupSnapshot,
  ProjectSnapshot,
  QuotaSnapshot,
  Usage,
  UtcOffsetSpan,
} from "../src/contracts/dashboard.js";
import {
  isAnalyticsGroupSnapshot,
  isProjectSnapshot,
  isQuotaSnapshot,
  isSessionSnapshot,
  isUsageSnapshot,
} from "../src/contracts/dto-guards.js";
import { zoneOffsetSeconds } from "../src/contracts/time-zone.js";
import { createUsageAnalytics, type UsageAnalyticsDataset } from "../src/gui/aggregation.js";
import { createAnalyticsModel } from "../src/gui/analytics-model.js";
import { utcOffsetTable } from "../src/gui/time-zone.js";
import type {
  OpenCodeProjectInfo,
  OpenCodeRawAssistantRow,
  OpenCodeSessionInfo,
} from "../src/lib/opencode-storage.js";
import {
  isAnalyticsGroupSnapshot as isAnalyticsGroupSnapshotV140,
  isProjectSnapshot as isProjectSnapshotV140,
  isQuotaSnapshot as isQuotaSnapshotV140,
  isSessionSnapshot as isSessionSnapshotV140,
  isUsageSnapshot as isUsageSnapshotV140,
} from "./fixtures/dto-guards-1.4.0.js";

/**
 * The zone-offset table every dated payload carries.
 *
 * The Psychoscript window has no `Intl`, so a payload has to carry the offsets
 * that name its zone. Two things are asserted here: the table the host computes
 * names the right offset at every instant the payload dates (including a DST
 * transition inside its span), and the v1.4.0 client guards still accept a
 * payload that carries it.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** 2026-03-29T01:00:00Z: Europe/London's spring-forward and the +01:00 change. */
const LONDON_SPRING_FORWARD_MS = Date.UTC(2026, 2, 29, 1, 0, 0);
const NOW = Date.UTC(2026, 2, 30, 12, 0, 0);

/**
 * The most entries a table may carry: its probe budget, plus the transitions the
 * grid can refine inside that span. A table that grows with the days of its span
 * instead of with its transitions fails here.
 */
const MAX_PROBES_UNDER_TEST = 760;

function assistantRow(
  sessionID: string,
  messageID: string,
  createdAtMs: number,
  completedAtMs: number,
): OpenCodeRawAssistantRow {
  return {
    sessionID,
    messageID,
    createdAtMs,
    completedAtMs,
    tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function sessionInfo(id: string, projectID: string, createdMs: number): OpenCodeSessionInfo {
  return {
    id,
    title: `Session ${id}`,
    projectID,
    time: { created: createdMs, updated: createdMs },
  };
}

function projectInfo(id: string): OpenCodeProjectInfo {
  return { id, name: `Project ${id}`, directories: ["/work"], worktrees: [] };
}

/** One project, one session, one step — enough for every dated payload. */
function makeDataset(): UsageAnalyticsDataset {
  const session = sessionInfo("session-1", "project-1", LONDON_SPRING_FORWARD_MS - HOUR_MS);
  const project = projectInfo("project-1");
  return {
    sessions: { [session.id]: session },
    projects: { [project.id]: project },
    messages: [assistantRow("session-1", "message-1", LONDON_SPRING_FORWARD_MS - HOUR_MS, NOW)],
    compactions: [],
  };
}

function analytics() {
  return createUsageAnalytics(makeDataset(), { timeZone: "Europe/London" });
}

/** The grouped answer's own model: `createUsageAnalytics` exposes home/project/session only. */
function groupedAnswer(): AnalyticsGroupSnapshot {
  const model = createAnalyticsModel({ timeZone: "Europe/London" });
  const dataset = makeDataset();
  model.setMetadata(dataset.sessions, dataset.projects);
  model.apply(dataset.messages, []);
  return model.groups({ range: "7d", dimension: "model" }, NOW);
}

/**
 * The offset the table claims at an instant, read the way the window reads it:
 * the last entry that has started.
 */
function offsetAt(table: readonly UtcOffsetSpan[], ms: number): number {
  let offset = table[0]?.offsetSeconds ?? 0;
  for (const entry of table) {
    if (entry.fromMs > ms) break;
    offset = entry.offsetSeconds;
  }
  return offset;
}

describe("utcOffsetTable", () => {
  it("names the real offset at every second across a spring-forward transition", () => {
    const table = utcOffsetTable(
      [LONDON_SPRING_FORWARD_MS - DAY_MS, LONDON_SPRING_FORWARD_MS + DAY_MS],
      "Europe/London",
    );

    // The instant before the change is still GMT; the change itself is BST.
    expect(offsetAt(table, LONDON_SPRING_FORWARD_MS - 1000)).toBe(0);
    expect(offsetAt(table, LONDON_SPRING_FORWARD_MS)).toBe(3600);
    // Every entry starts at a real transition, not at a probe that noticed one.
    const transitions = table.filter((entry) => entry.offsetSeconds === 3600);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]?.fromMs).toBe(LONDON_SPRING_FORWARD_MS);
  });

  it("is sorted, starts before the earliest instant and runs past the latest", () => {
    const earliest = Date.UTC(2026, 0, 1);
    const latest = Date.UTC(2026, 6, 1);
    const table = utcOffsetTable([latest, earliest], "America/New_York");

    expect(table.length).toBeGreaterThan(1);
    expect(table[0]?.fromMs).toBeLessThan(earliest);
    expect(table[table.length - 1]?.fromMs).toBeLessThan(latest);
    for (let index = 1; index < table.length; index += 1) {
      expect(table[index]!.fromMs).toBeGreaterThan(table[index - 1]!.fromMs);
    }
    // The last entry covers the latest instant, so nothing falls off the end.
    expect(offsetAt(table, latest)).toBe(zoneOffsetSeconds(latest, "America/New_York"));
  });

  it("keeps a half-hour DST shift, which is not a whole-hour change", () => {
    const table = utcOffsetTable(
      [Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31)],
      "Australia/Lord_Howe",
    );
    const offsets = new Set(table.map((entry) => entry.offsetSeconds));
    expect(offsets).toEqual(new Set([39600, 37800]));
  });

  it("collapses a zone without transitions to one entry", () => {
    const table = utcOffsetTable([Date.UTC(2025, 0, 1), Date.UTC(2026, 0, 1)], "Asia/Kolkata");
    expect(table).toEqual([{ fromMs: expect.any(Number), offsetSeconds: 19800 }]);
  });

  it("bounds the probes for an instant far past the platform's rules", () => {
    // An error's retry time near the end of the epoch used to cost one `Intl`
    // read per day of the span — a quarter of a million years of them — and the
    // payload that carried it never came back. The grid stretches instead.
    const farFuture = 9e15;
    const table = utcOffsetTable([NOW, farFuture], "Europe/London");

    expect(table.length).toBeGreaterThan(1);
    expect(table.length).toBeLessThanOrEqual(MAX_PROBES_UNDER_TEST);
    // Past the window the nearest entry dates it: the table's own edge.
    expect(offsetAt(table, farFuture)).toBe(table[table.length - 1]!.offsetSeconds);
    for (let index = 1; index < table.length; index += 1) {
      expect(table[index]!.fromMs).toBeGreaterThan(table[index - 1]!.fromMs);
      expect(Number.isInteger(table[index]!.offsetSeconds)).toBe(true);
    }
  });

  it("starts a table for an instant past the window at the window's edge", () => {
    expect(utcOffsetTable([9e15], "UTC")).toEqual([
      { fromMs: Date.UTC(2100, 0, 1), offsetSeconds: 0 },
    ]);
  });

  it("falls back to UTC for a zone the platform refuses, and to nothing for no instant", () => {
    expect(utcOffsetTable([NOW], "Not/AZone")).toEqual([
      { fromMs: expect.any(Number), offsetSeconds: 0 },
    ]);
    expect(utcOffsetTable([], "Europe/London")).toEqual([]);
    expect(utcOffsetTable([Number.NaN], "Europe/London")).toEqual([]);
  });
});

describe("payloads carry the table", () => {
  it("covers every bucket boundary of the Usage it ships", () => {
    const usage = analytics().home("24h", NOW).usage;
    const table = usage.utcOffsets ?? [];

    expect(table.length).toBeGreaterThan(0);
    // A bucket that opens or closes on a transition must read the right side.
    for (const bucket of usage.buckets) {
      for (const instant of [bucket.startMs, bucket.endMs]) {
        expect(offsetAt(table, instant)).toBe(zoneOffsetSeconds(instant, usage.timeZone));
      }
    }
    expect(table.map((entry) => entry.offsetSeconds)).toContain(3600);
  });

  it("covers the step instants of the session it ships", () => {
    const session = analytics().session("session-1");
    const table = session.utcOffsets ?? [];

    expect(table.length).toBeGreaterThan(0);
    for (const step of session.steps) {
      for (const instant of [step.atMs, step.createdAtMs]) {
        if (instant === undefined) continue;
        expect(offsetAt(table, instant)).toBe(zoneOffsetSeconds(instant, session.timeZone));
      }
    }
  });

  it("covers the boundaries of a grouped answer", () => {
    const groups = groupedAnswer();
    const table = groups.utcOffsets ?? [];

    expect(table.length).toBeGreaterThan(0);
    for (const bucket of groups.buckets) {
      for (const instant of [bucket.startMs, bucket.endMs]) {
        expect(offsetAt(table, instant)).toBe(zoneOffsetSeconds(instant, groups.timeZone));
      }
    }
  });
});

/**
 * A quota answer the guards accept, with one reset a month out and one on the
 * other side of a DST change: the table has to reach both.
 */
function quotaSnapshot(): QuotaSnapshot {
  const cards: QuotaSnapshot["providers"]["cards"] = [
    {
      cardId: "openai:test",
      providerId: "openai",
      providerLabel: "OpenAI",
      labelSource: "provider",
      rows: [
        {
          rowId: "openai:5h",
          label: "5h",
          kind: "percent",
          resultType: "rate_limit",
          percentUsed: 10,
          resetAtIso: new Date(NOW + 30 * DAY_MS).toISOString(),
        },
      ],
      errors: [],
    },
  ];
  return {
    generatedAtMs: NOW,
    stale: false,
    timeZone: "Europe/London",
    utcOffsets: utcOffsetTable([NOW, NOW + 30 * DAY_MS], "Europe/London"),
    providers: { cards, enabledProviders: "auto", polledAtMs: NOW },
  };
}

describe("the v1.4.0 client guards still accept the payloads", () => {
  /**
   * The claim is compatibility with the client that read these payloads before
   * `utcOffsets` existed, so the guards asked are that release's own, vendored
   * from `74e8fcfd:src/contracts/dto-guards.ts` into `tests/fixtures/
   * dto-guards-1.4.0.ts`. Asking the current guards proves nothing: they are the
   * ones that were taught to read the field.
   *
   * Those guards enumerate the fields they know and ignore every other key, so
   * a v1.4.0 client reads a payload carrying `utcOffsets` exactly as it read the
   * same payload without it. That equivalence is what the tests below assert:
   * the verdict is `true` both ways, and it is the same verdict.
   */
  function verdictWithAndWithoutTable(
    guard: (value: unknown) => boolean,
    payload: object,
  ): { withTable: boolean; withoutTable: boolean } {
    const { utcOffsets, ...without } = payload as { utcOffsets?: unknown };
    expect(utcOffsets).toBeDefined();
    return { withTable: guard(payload), withoutTable: guard(without) };
  }

  /** A project answer keeps its table on the Usage it nests, not on itself. */
  function projectVerdict(guard: (value: unknown) => boolean, payload: ProjectSnapshot) {
    const { utcOffsets, ...usage } = payload.usage as Usage;
    expect(utcOffsets).toBeDefined();
    return { withTable: guard(payload), withoutTable: guard({ ...payload, usage }) };
  }

  it("accepts the Usage a project answer ships", () => {
    const project = analytics().project("project-1", "24h", NOW);
    expect(projectVerdict(isProjectSnapshot, project)).toEqual({
      withTable: true,
      withoutTable: true,
    });
    expect(projectVerdict(isProjectSnapshotV140, project)).toEqual({
      withTable: true,
      withoutTable: true,
    });
  });

  it("accepts the SessionSnapshot", () => {
    const session = analytics().session("session-1");
    expect(verdictWithAndWithoutTable(isSessionSnapshot, session)).toEqual({
      withTable: true,
      withoutTable: true,
    });
    expect(verdictWithAndWithoutTable(isSessionSnapshotV140, session)).toEqual({
      withTable: true,
      withoutTable: true,
    });
  });

  it("accepts the AnalyticsGroupSnapshot", () => {
    expect(verdictWithAndWithoutTable(isAnalyticsGroupSnapshot, groupedAnswer())).toEqual({
      withTable: true,
      withoutTable: true,
    });
    expect(verdictWithAndWithoutTable(isAnalyticsGroupSnapshotV140, groupedAnswer())).toEqual({
      withTable: true,
      withoutTable: true,
    });
  });

  it("accepts the QuotaSnapshot", () => {
    expect(verdictWithAndWithoutTable(isQuotaSnapshot, quotaSnapshot())).toEqual({
      withTable: true,
      withoutTable: true,
    });
    expect(verdictWithAndWithoutTable(isQuotaSnapshotV140, quotaSnapshot())).toEqual({
      withTable: true,
      withoutTable: true,
    });
  });

  /**
   * The Usage history payload is the fifth dated answer, and one the field was
   * added to later than the other four. A `current` payload (no span) is the
   * shape whose axes carry a future reset, so it is the one whose table reaches
   * furthest; a v1.4.0 client still reads it exactly as it read the payload
   * without the key.
   */
  it("accepts a current Usage history payload carrying the table", () => {
    const payload = {
      ...buildSyntheticUsageSnapshot({ range: "current", nowMs: NOW }),
      timeZone: "Europe/London",
      utcOffsets: utcOffsetTable([NOW - 2 * DAY_MS, NOW + 2 * DAY_MS], "Europe/London"),
    };

    expect(payload.span).toBeUndefined();
    expect(payload.utcOffsets?.length).toBeGreaterThan(1);
    expect(isUsageSnapshot(payload)).toBe(true);
    expect(verdictWithAndWithoutTable(isUsageSnapshotV140, payload)).toEqual({
      withTable: true,
      withoutTable: true,
    });
  });

  /**
   * The vendored guard is that release's guard, not a stand-in that says yes:
   * it rejects a payload whose known fields are wrong, and it never looks at
   * the key it predates — even when the table is nonsense. The current guard
   * rejects that same nonsense, which is the one behaviour the field added.
   */
  it("rejects what v1.4.0 rejected, and never inspects the key it predates", () => {
    const quota = quotaSnapshot();
    const nonsense = [{ fromMs: "later" }];

    expect(isQuotaSnapshotV140({ ...quota, stale: "no" })).toBe(false);
    expect(isQuotaSnapshotV140({ ...quota, providers: { cards: {} } })).toBe(false);
    expect(isQuotaSnapshotV140({ ...quota, utcOffsets: undefined })).toBe(true);

    expect(isQuotaSnapshotV140({ ...quota, utcOffsets: nonsense })).toBe(true);
    expect(isQuotaSnapshot({ ...quota, utcOffsets: nonsense })).toBe(false);

    // The Usage guard is the same kind of guard, not a stub that says yes: a
    // payload whose own fields are malformed fails both the vendored release's
    // guard and the current one.
    const usage = buildSyntheticUsageSnapshot({ range: "current", nowMs: NOW });
    expect(isUsageSnapshotV140({ ...usage, generatedAtMs: "now" })).toBe(false);
    expect(isUsageSnapshot({ ...usage, generatedAtMs: "now" })).toBe(false);

    const session = analytics().session("session-1");
    expect(isSessionSnapshotV140({ ...session, focusSessionId: 7 })).toBe(false);
    expect(isSessionSnapshotV140({ ...session, utcOffsets: nonsense })).toBe(true);
  });

  it("rejects a table that is out of order, unrounded or out of range", () => {
    const quota = quotaSnapshot();
    const second = { fromMs: NOW + 60_000, offsetSeconds: 3600 };

    expect(isQuotaSnapshot({ ...quota, utcOffsets: [second, { ...second, fromMs: NOW }] })).toBe(
      false,
    );
    expect(
      isQuotaSnapshot({ ...quota, utcOffsets: [{ fromMs: NOW, offsetSeconds: 3599.5 }] }),
    ).toBe(false);
    expect(
      isQuotaSnapshot({ ...quota, utcOffsets: [{ fromMs: NOW, offsetSeconds: 90_000 }] }),
    ).toBe(false);
    // A repeated start would make the offset at that instant a search accident.
    expect(isQuotaSnapshot({ ...quota, utcOffsets: [second, { ...second }] })).toBe(false);
  });
});
