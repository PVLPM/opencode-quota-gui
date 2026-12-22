/**
 * Host-side Usage snapshot builder: account grouping, per-range axes, labels,
 * the deferred-attribution shape and the imported-activity sections.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  AccountingMetric,
  CostedTokens,
  ProviderCard,
  QuotaCardRow,
  UtcOffsetSpan,
} from "../src/contracts/dashboard.js";
import { isUsageActivitySnapshot, isUsageSnapshot } from "../src/contracts/dto-guards.js";
import type { RowId } from "../src/contracts/identity.js";
import { zoneOffsetSeconds } from "../src/contracts/time-zone.js";
import { USAGE_RANGE_KEYS } from "../src/contracts/usage.js";
import type { UsageActivityEntry, UsageActivityQuery } from "../src/contracts/usage-activity.js";
import {
  createUsageSnapshotBuilder,
  type UsageSnapshotBuilderOptions,
} from "../src/gui/usage-service.js";
import {
  openUsageStore,
  type UsageCycleInterruption,
  type UsageCycleSample,
  type UsageSeriesMetadata,
  type UsageStore,
} from "../src/lib/usage-store.js";
import { isUsageSnapshot as isUsageSnapshotV140 } from "./fixtures/dto-guards-1.4.0.js";

const BASE = Date.parse("2026-05-01T00:00:00.000Z");
const MINUTE = 60_000;
const at = (minutes: number): number => BASE + minutes * MINUTE;

/** The offset a table claims at `ms`, read the way the window reads it. */
function offsetAt(table: readonly UtcOffsetSpan[], ms: number): number {
  let offset = table[0]?.offsetSeconds ?? 0;
  for (const entry of table) {
    if (entry.fromMs > ms) break;
    offset = entry.offsetSeconds;
  }
  return offset;
}

let root: string;
let path: string;
let stores: UsageStore[];
let runSequence: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ocq-usage-service-"));
  path = join(root, "usage-history.sqlite");
  stores = [];
  runSequence = 0;
});

afterEach(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // best effort
    }
  }
  await rm(root, { recursive: true, force: true });
});

async function store(): Promise<UsageStore> {
  const opened = await openUsageStore(path);
  stores.push(opened);
  return opened;
}

function series(
  cardId: string,
  rowKey: string,
  overrides: Partial<UsageSeriesMetadata> = {},
): UsageSeriesMetadata {
  return {
    rowId: `${cardId}#${rowKey}`,
    cardId,
    rowKey,
    providerId: "anthropic",
    providerLabel: "Anthropic",
    label: "Quota",
    metricJson: JSON.stringify({ kind: "window", window: "five_hour" }),
    measurement: "provider-observed",
    source: "opencode-poll",
    ...overrides,
  };
}

function cardRow(
  cardId: string,
  rowKey: string,
  label: string,
  metric: AccountingMetric,
): QuotaCardRow {
  return {
    rowId: `${cardId}#${rowKey}` as RowId,
    label,
    kind: "percent",
    resultType: "quota",
    percentRemaining: 50,
    metric,
  };
}

function card(
  cardId: string,
  rows: QuotaCardRow[],
  overrides: Partial<ProviderCard> = {},
): ProviderCard {
  return {
    cardId: cardId as ProviderCard["cardId"],
    providerId: "anthropic",
    providerLabel: "Anthropic",
    labelSource: "provider",
    rows,
    errors: [],
    ...overrides,
  };
}

function record(
  db: UsageStore,
  atMs: number,
  items: readonly {
    series: UsageSeriesMetadata;
    remaining: number;
    resetAtMs?: number;
    capacityKey?: string;
  }[],
  interruptions: UsageCycleInterruption[] = [],
): void {
  const cards = new Map(
    items.map((item) => [
      item.series.cardId,
      { cardId: item.series.cardId, providerId: item.series.providerId, atMs },
    ]),
  );
  const samples: UsageCycleSample[] = items.map((item) => ({
    series: item.series,
    remainingPercent: item.remaining,
    measuredAtMs: atMs,
    ...(item.resetAtMs !== undefined ? { resetAtMs: item.resetAtMs } : {}),
    ...(item.capacityKey !== undefined ? { capacityKey: item.capacityKey } : {}),
  }));
  db.recordCycle({
    collectorRunId: `run-${runSequence}`,
    collectorSessionId: "session-1",
    intervalMs: MINUTE,
    observedCards: [...cards.values()],
    providerIds: [...new Set(items.map((item) => item.series.providerId))],
    samples,
    interruptions,
    nowMs: atMs,
  });
  runSequence += 1;
}

function costed(input: number, apiEquivalentCostUsd: number): CostedTokens {
  return {
    input,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: input,
    apiEquivalentCostUsd,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

function entry(overrides: Partial<UsageActivityEntry> = {}): UsageActivityEntry {
  return {
    providerId: "anthropic",
    modelId: "claude-sonnet",
    effort: "high",
    tokens: costed(100, 1),
    stepCount: 2,
    ...overrides,
  };
}

function aligned(
  query: UsageActivityQuery,
  entries: (interval: { startMs: number; endMs: number }) => UsageActivityEntry[],
) {
  return {
    intervals: query.intervals.map((interval) => ({
      startMs: interval.startMs,
      endMs: interval.endMs,
      entries: entries(interval),
      incomplete: false,
      unpricedTokens: 0,
      unknownTokens: 0,
    })),
    // A stub read spans exactly what it was asked for, so it certifies it.
    coverage: { complete: true, stale: false },
  };
}

function build(db: UsageStore | undefined, overrides: Partial<UsageSnapshotBuilderOptions> = {}) {
  return createUsageSnapshotBuilder({
    // Without a store, point at a missing temp file: never the real private history.
    ...(db !== undefined ? { store: db } : { path: join(root, "absent-usage-history.sqlite") }),
    now: () => at(240),
    timeZone: "UTC",
    ...overrides,
  });
}

describe("usage snapshot: deferred attribution (v1.5.0)", () => {
  it("never reads analytics activity and reports every range as unattributed", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(1), [{ series: fiveHour, remaining: 70 }]);
    record(db, at(2), [{ series: fiveHour, remaining: 60 }]);

    // Model attribution is deferred, so the analytics activity seam is gone from
    // the builder contract. A legacy caller that still passes one must be
    // ignored: this seam counts and throws if it is ever read.
    let activityCalls = 0;
    const builder = createUsageSnapshotBuilder({
      store: db,
      now: () => at(3),
      timeZone: "UTC",
      activity: () => {
        activityCalls += 1;
        throw new Error("activity must not be read");
      },
    } as UsageSnapshotBuilderOptions);

    for (const range of USAGE_RANGE_KEYS) {
      const snapshot = await builder.usage({ range });
      expect(snapshot.range).toBe(range);
      // Deferred attribution is not a failed read.
      expect(snapshot.activityUnavailable).toBeUndefined();
      expect(snapshot.models).toEqual([]);
      const window = snapshot.accounts[0]?.windows[0];
      expect(window?.breakdown).toEqual([]);
      for (const interval of window?.intervals ?? []) {
        expect(interval.activity).toEqual([]);
        expect(interval.attributedBurnPercentPoints).toBe(0);
        expect(interval.unattributedBurnPercentPoints).toBe(interval.burnPercentPoints ?? 0);
        // No activity read happened, so no reason may be claimed.
        expect(interval.unattributedReason).toBeUndefined();
      }
      expect(window?.totals.attributedBurnPercentPoints).toBe(0);
      expect(window?.totals.unattributedBurnPercentPoints).toBe(
        window?.totals.observedBurnPercentPoints,
      );
    }
    expect(activityCalls).toBe(0);

    // Observed burn, points and links are unchanged by the deferral.
    const lifetime = await builder.usage({ range: "lifetime" });
    const window = lifetime.accounts[0]?.windows[0];
    expect(window?.points.map((point) => point.remainingPercent)).toEqual([80, 70, 60]);
    expect(window?.intervals.map((interval) => interval.burnPercentPoints)).toEqual([10, 10]);
    expect(window?.links).toEqual([{ kind: "observed" }, { kind: "observed" }]);
    expect(window?.totals).toEqual({
      observedBurnPercentPoints: 20,
      attributedBurnPercentPoints: 0,
      unattributedBurnPercentPoints: 20,
    });
    expect(lifetime.imports).toEqual([
      { harness: "claude-code", enabled: false, status: "disabled" },
      { harness: "codex", enabled: false, status: "disabled" },
    ]);
    // Imported activity left the chart read for the enrichment read (D13).
    expect(lifetime.importedActivity).toBeUndefined();
    expect(isUsageSnapshot(lifetime)).toBe(true);
  });

  it("keeps an unobserved link's own reason instead of blaming activity", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    const snapshot = await build(db, { now: () => at(3 * 24 * 60) }).usage({ range: "7d" });

    const window = snapshot.accounts[0]?.windows[0];
    expect(window?.links).toEqual([{ kind: "unobserved" }]);
    const interval = window?.intervals[0];
    // A monitoring gap is derived from the observations alone and survives the
    // deferral; it is not an attribution reason.
    expect(interval?.unattributedReason).toBe("unobserved-interval");
    expect(interval?.attributedBurnPercentPoints).toBe(0);
    expect(interval?.unattributedBurnPercentPoints).toBe(10);
    expect(interval?.activity).toEqual([]);
  });

  it("keeps imported harness activity in separate sections, never quota intervals or models", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", {
      label: "5h",
    });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(1), [{ series: fiveHour, remaining: 70 }]);

    const importedQueries: UsageActivityQuery[] = [];
    const builder = build(db, {
      importStatus: async () => [
        { harness: "claude-code", enabled: true, status: "ok" },
        { harness: "codex", enabled: true, status: "ok" },
      ],
      importedActivity: async (query) => {
        importedQueries.push(query);
        return aligned(query, () => [
          entry({
            providerId: "anthropic",
            modelId: "claude-sonnet-4-5",
            effort: "high",
            tokens: costed(300, 3),
            stepCount: 3,
          }),
          entry({
            providerId: "openai",
            modelId: "gpt-5.2-codex",
            effort: "xhigh",
            tokens: costed(200, 2),
            stepCount: 2,
          }),
        ]);
      },
    });
    const snapshot = await builder.usage({ range: "24h" });
    // Imported activity is served by the enrichment read, not the chart read.
    expect(importedQueries).toEqual([]);
    const enrichment = await builder.activity({ range: "24h" });

    expect(importedQueries).toHaveLength(1);
    expect(importedQueries[0]?.intervals).toEqual([enrichment.span]);
    expect(importedQueries[0]?.providerIds.sort()).toEqual(["anthropic", "openai"]);

    // Both harnesses are reported, each with its own model/effort totals.
    expect(enrichment.importedActivity.map((section) => section.harness)).toEqual([
      "claude-code",
      "codex",
    ]);
    const [claude, codex] = enrichment.importedActivity;
    expect(claude?.models).toMatchObject([
      {
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
        stepCount: 3,
        efforts: [{ effort: "high", stepCount: 3 }],
      },
    ]);
    expect(claude?.totals.apiEquivalentCostUsd).toBe(3);
    expect(claude?.stepCount).toBe(3);
    expect(codex?.models[0]?.modelId).toBe("gpt-5.2-codex");
    expect(codex?.totals.apiEquivalentCostUsd).toBe(2);

    // Nothing imported leaks into the quota side: the deferred model
    // dictionary stays empty and every quota interval keeps no activity.
    expect(snapshot.models).toEqual([]);
    const interval = snapshot.accounts[0]?.windows[0]?.intervals[0];
    expect(interval?.activity).toEqual([]);
    expect(interval?.attributedBurnPercentPoints).toBe(0);
    expect(interval?.unattributedBurnPercentPoints).toBe(10);
    expect(snapshot.accounts[0]?.windows[0]?.breakdown).toEqual([]);
    expect(isUsageSnapshot(snapshot)).toBe(true);
    expect(isUsageActivitySnapshot(enrichment)).toBe(true);
  });

  it("sums available imported costs instead of blanking a partially priced section", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(1), [{ series: fiveHour, remaining: 70 }]);

    const enrichment = await build(db, {
      importStatus: async () => [{ harness: "codex", enabled: true, status: "ok" }],
      importedActivity: async (query) =>
        aligned(query, () => [
          entry({
            providerId: "openai",
            modelId: "gpt-5",
            effort: "high",
            tokens: costed(200, 2),
            stepCount: 1,
          }),
          entry({
            providerId: "openai",
            modelId: "gpt-5",
            effort: "high",
            tokens: {
              ...costed(100, 0),
              apiEquivalentCostUsd: null,
              unpricedTokens: 100,
            },
            stepCount: 1,
          }),
        ]),
    }).activity({ range: "24h" });

    const section = enrichment.importedActivity[0];
    // Partial pricing mirrors CostedTokens: the priced read contributes, the
    // unpriced one is reported as incomplete instead of making the total null.
    expect(section?.models[0]?.tokens.apiEquivalentCostUsd).toBe(2);
    expect(section?.models[0]?.tokens.unpricedTokens).toBe(100);
    expect(section?.totals.apiEquivalentCostUsd).toBe(2);
    expect(section?.incomplete).toBe(true);
    expect(isUsageActivitySnapshot(enrichment)).toBe(true);
  });

  it("serves all imported history for lifetime without a live quota account", async () => {
    const importedQueries: UsageActivityQuery[] = [];
    const snapshot = await build(undefined, {
      importStatus: async () => [{ harness: "codex", enabled: true, status: "ok" }],
      importedActivity: async (query) => {
        importedQueries.push(query);
        return aligned(query, () => [
          entry({
            providerId: "openai",
            modelId: "gpt-5",
            effort: "high",
            tokens: costed(10, 1),
            stepCount: 1,
            firstAtMs: at(30),
            lastAtMs: at(120),
          }),
        ]);
      },
    }).activity({ range: "lifetime" });

    // Lifetime is all imported history, even when there is no live account
    // whose quota axis could have supplied a span.
    expect(importedQueries[0]?.intervals).toEqual([{ startMs: 0, endMs: at(240) }]);
    expect(snapshot.accounts).toEqual([]);
    expect(snapshot.importedActivity).toHaveLength(1);
    expect(snapshot.importedActivity[0]?.span).toEqual({ startMs: at(30), endMs: at(120) });
    expect(snapshot.importedActivity[0]?.totals.apiEquivalentCostUsd).toBe(1);
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });

  it("does not fabricate an imported span for current", async () => {
    const importedQueries: UsageActivityQuery[] = [];
    const snapshot = await build(undefined, {
      importStatus: async () => [{ harness: "codex", enabled: true, status: "ok" }],
      importedActivity: async (query) => {
        importedQueries.push(query);
        return aligned(query, () => [entry({ providerId: "openai", modelId: "gpt-5" })]);
      },
    }).activity({ range: "current" });

    expect(snapshot.accounts).toEqual([]);
    expect(snapshot.importedActivity).toEqual([]);
    expect(importedQueries).toEqual([]);
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });

  it("merges imported Codex quota history into the first of two live OpenAI accounts", async () => {
    const db = await store();
    const work = series("openai:aaaaaa", "window:five_hour|quota:percent", {
      providerId: "openai",
      providerLabel: "OpenAI",
    });
    const personal = series("openai:cccccc", "window:five_hour|quota:percent", {
      providerId: "openai",
      providerLabel: "OpenAI",
    });
    // Legacy/adversarial imported series that shares the live provider id: the
    // source, not the id string, decides which account it belongs to.
    const imported = series("codex-import:bbbbbb", "window:five_hour|quota:percent", {
      providerId: "openai",
      providerLabel: "OpenAI Codex (imported)",
      source: "codex-import",
    });
    // The import covers an hour the poll never observed, so the merged chart has
    // to carry both observers' readings rather than dropping either.
    record(db, at(0), [{ series: imported, remaining: 95 }]);
    record(db, at(10), [
      { series: work, remaining: 85 },
      { series: personal, remaining: 60 },
    ]);
    record(db, at(12), [
      { series: work, remaining: 75 },
      { series: personal, remaining: 50 },
    ]);

    const snapshot = await build(db).usage({ range: "24h" });

    // Owner decision: every imported scope merges into the one OpenAI card, in
    // the existing order, so the two live accounts stay and no third card
    // appears. Two live accounts still leave the reading's account unproven, so
    // the merged card claims none of them: it keeps the first account's own
    // identity, label and hash.
    expect(snapshot.accounts.map((account) => [account.accountKey, account.source])).toEqual([
      ["openai:aaaaaa", "opencode-poll"],
      ["openai:cccccc", "opencode-poll"],
    ]);
    const [first, second] = snapshot.accounts;
    expect(first?.providerLabel).toBe("OpenAI");
    expect(first?.accountLabel).toBe("OpenAI account aaaaaa");
    expect(first?.windows).toHaveLength(1);
    expect(first?.windows[0]?.rowId).toBe(work.rowId);
    expect(
      first?.windows[0]?.points.map((point) => [point.source, point.remainingPercent]),
    ).toEqual([
      ["codex-import", 95],
      ["opencode-poll", 85],
      ["opencode-poll", 75],
    ]);
    expect(second?.windows[0]?.points.map((point) => point.source)).toEqual([
      "opencode-poll",
      "opencode-poll",
    ]);
    for (const account of snapshot.accounts) {
      const interval = account.windows[0]?.intervals[0];
      expect(interval?.attributedBurnPercentPoints).toBe(0);
      expect(interval?.unattributedBurnPercentPoints).toBe(interval?.burnPercentPoints);
      expect(interval?.activity).toEqual([]);
    }
    expect(snapshot.models).toEqual([]);
  });

  /**
   * Owner decision: "merge all usage into one for now". A second import scope is
   * the same subscription observed from another login, so its windows join the
   * one OpenAI card too — by metric, so an identical `named:` Codex limit is one
   * chart rather than two.
   */
  it("merges every imported scope into one OpenAI card, keeping its first scope", async () => {
    const db = await store();
    const imported = (
      cardId: string,
      rowKey: string,
      overrides: Partial<UsageSeriesMetadata> = {},
    ): UsageSeriesMetadata =>
      series(cardId, rowKey, {
        providerId: "codex-import",
        providerLabel: "OpenAI Codex (imported)",
        source: "codex-import",
        ...overrides,
      });
    const named = {
      rowKey: "named:codex-152eb009ed2505d4|primary|43200",
      label: "Codex limit 152eb0 (primary 43200m)",
      metricJson: JSON.stringify({ kind: "named", name: "codex-152eb009ed2505d4|primary|43200" }),
    };
    const firstFiveHour = imported("codex-import:aaaaaa", "window:five_hour", { label: "5h" });
    const firstNamed = imported("codex-import:aaaaaa", named.rowKey, named);
    const secondFiveHour = imported("codex-import:bbbbbb", "window:five_hour", { label: "5h" });
    const secondNamed = imported("codex-import:bbbbbb", named.rowKey, named);
    record(db, at(0), [
      { series: firstFiveHour, remaining: 95 },
      { series: firstNamed, remaining: 40 },
    ]);
    record(db, at(10), [
      { series: secondFiveHour, remaining: 80 },
      { series: secondNamed, remaining: 30 },
    ]);

    const snapshot = await build(db).usage({ range: "24h" });

    // The first scope in the existing order carries the OpenAI identity and only
    // its own stored row ids survive; the second scope contributes windows and
    // readings, never a second card or a second row identity.
    expect(snapshot.accounts).toHaveLength(1);
    const [account] = snapshot.accounts;
    expect(account).toMatchObject({
      accountKey: "codex-import:aaaaaa",
      providerId: "openai",
      providerLabel: "OpenAI",
      source: "codex-import",
    });
    expect(account?.windows.map((window) => window.rowId)).toEqual([
      firstFiveHour.rowId,
      firstNamed.rowId,
    ]);
    expect(
      account?.windows.map((window) => window.points.map((point) => point.remainingPercent)),
    ).toEqual([
      [95, 80],
      [40, 30],
    ]);
    expect(account?.windows.map((window) => window.totals.observedBurnPercentPoints)).toEqual([
      15, 10,
    ]);
    expect(isUsageSnapshot(snapshot)).toBe(true);
  });

  it("keeps each account's own epoch history in current", async () => {
    const db = await store();
    const first = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    const second = series("anthropic:bbbbbb", "window:five_hour|quota:percent");
    for (const minute of [0, 1]) {
      record(db, at(minute), [
        { series: first, remaining: minute === 0 ? 80 : 70 },
        { series: second, remaining: 60 },
      ]);
    }

    const snapshot = await build(db, { now: () => at(3) }).usage({ range: "current" });

    expect(snapshot.accounts).toHaveLength(2);
    const byCardId = new Map(snapshot.accounts.map((account) => [account.accountKey, account]));
    const burnsOf = (cardId: string): (number | null)[] | undefined =>
      byCardId.get(cardId)?.windows[0]?.intervals.map((interval) => interval.burnPercentPoints);
    expect(burnsOf(first.cardId)).toEqual([10]);
    expect(burnsOf(second.cardId)).toEqual([0]);
  });

  it("keeps a lone conflicted run inspectable and carries its stored source", async () => {
    const db = await store();
    const codex = series("codex-import:aaaaaa", "window:five_hour|quota:percent", {
      providerId: "openai",
      providerLabel: "OpenAI Codex (imported)",
      source: "codex-import",
    });
    record(db, at(0), [{ series: codex, remaining: 80 }]);
    record(db, at(1), [{ series: codex, remaining: 80 }]);
    record(db, at(0.5), [{ series: codex, remaining: 40 }]);

    const snapshot = await build(db).usage({ range: "lifetime" });

    expect(isUsageSnapshot(snapshot)).toBe(true);
    const window = snapshot.accounts[0]?.windows[0];
    expect(window?.points.map((point) => point.source)).toEqual(["codex-import"]);
    expect(window?.intervals[0]).toMatchObject({
      fromPoint: 0,
      toPoint: 0,
      link: "boundary",
      burnPercentPoints: null,
      conflictAtMs: at(0.5),
    });
  });

  it("keeps a model-specific named window as its own series", async () => {
    const db = await store();
    const fable = series("claude-agent:cccccc", "named:Fable weekly|quota:percent", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
      label: "Fable weekly",
      metricJson: JSON.stringify({ kind: "named", name: "Fable weekly" }),
    });
    record(db, at(0), [{ series: fable, remaining: 80 }]);
    record(db, at(1), [{ series: fable, remaining: 70 }]);

    const snapshot = await build(db).usage({ range: "lifetime" });

    const window = snapshot.accounts[0]?.windows[0];
    expect(window?.rowId).toBe(fable.rowId);
    expect(window?.metric).toEqual({ kind: "named", name: "Fable weekly" });
    expect(window?.intervals[0]?.burnPercentPoints).toBe(10);
    expect(window?.intervals[0]?.attributedBurnPercentPoints).toBe(0);
    expect(window?.breakdown).toEqual([]);
    expect(snapshot.models).toEqual([]);
  });
});

/**
 * Imported Codex rate limits are OpenAI readings of the OpenAI account, so the
 * account card the view shows is the provider's, not the importer's: they join
 * it while the account is not ambiguous, and one semantic window (5h, weekly)
 * stays one chart over both sources.
 */
describe("usage snapshot: imported Codex history in the OpenAI card", () => {
  const OPENAI = { providerId: "openai", providerLabel: "OpenAI" } as const;
  const IMPORT = {
    providerId: "codex-import",
    providerLabel: "OpenAI Codex (imported)",
    source: "codex-import",
  } as const;

  const imported = (
    cardId: string,
    rowKey: string,
    overrides: Partial<UsageSeriesMetadata> = {},
  ): UsageSeriesMetadata => series(cardId, rowKey, { ...IMPORT, ...overrides });

  it("shows the imported history inside the provider's only OpenAI account", async () => {
    const db = await store();
    const liveFiveHour = series("openai:aaaaaa", "window:five_hour|quota:percent", {
      ...OPENAI,
      label: "5h",
    });
    const liveWeek = series("openai:aaaaaa", "window:week|quota:percent", {
      ...OPENAI,
      label: "Weekly",
      metricJson: JSON.stringify({ kind: "window", window: "week" }),
    });
    const importFiveHour = imported("codex-import:90eb33", "window:five_hour|quota:percent", {
      label: "5h",
    });
    const importWeek = imported("codex-import:90eb33", "window:week|quota:percent", {
      label: "Week",
      metricJson: JSON.stringify({ kind: "window", window: "week" }),
    });
    // A Codex window the OpenAI provider itself never reports: it has no
    // counterpart to join, so it stays its own chart inside the same card.
    const codexOnly = imported("codex-import:90eb33", "named:codex-ffeedd|primary|43200", {
      label: "Codex limit ffeedd (primary 43200m)",
      metricJson: JSON.stringify({ kind: "named", name: "codex-ffeedd|primary|43200" }),
    });

    // The import covers the hours before the live poll ever observed the account.
    record(db, at(0), [
      { series: importFiveHour, remaining: 95 },
      { series: importWeek, remaining: 60 },
      { series: codexOnly, remaining: 40 },
    ]);
    record(db, at(2), [{ series: importFiveHour, remaining: 90 }]);
    record(db, at(10), [
      { series: liveFiveHour, remaining: 85 },
      { series: liveWeek, remaining: 55 },
      { series: codexOnly, remaining: 30 },
    ]);
    record(db, at(12), [{ series: liveFiveHour, remaining: 75 }]);

    const snapshot = await build(db).usage({ range: "24h" });

    expect(snapshot.accounts).toHaveLength(1);
    const [account] = snapshot.accounts;
    expect(account).toMatchObject({
      accountKey: "openai:aaaaaa",
      providerId: "openai",
      providerLabel: "OpenAI",
      source: "opencode-poll",
    });
    // One chart per semantic window: the provider's own row keeps its identity
    // and the imported readings are evidence inside it, never a second chart.
    expect(account?.windows.map((window) => window.rowId)).toEqual([
      liveFiveHour.rowId,
      liveWeek.rowId,
      codexOnly.rowId,
    ]);
    const [fiveHour, week, long] = account?.windows ?? [];
    expect(fiveHour?.points.map((point) => [point.source, point.remainingPercent])).toEqual([
      ["codex-import", 95],
      ["codex-import", 90],
      ["opencode-poll", 85],
      ["opencode-poll", 75],
    ]);
    expect(fiveHour?.totals.observedBurnPercentPoints).toBe(20);
    expect(week?.points.map((point) => [point.source, point.remainingPercent])).toEqual([
      ["codex-import", 60],
      ["opencode-poll", 55],
    ]);
    expect(week?.totals.observedBurnPercentPoints).toBe(5);
    expect(long?.rowId).toBe(codexOnly.rowId);
    expect(long?.label).toBe("Codex limit ffeedd (primary 43200m)");
    expect(long?.metric).toEqual({ kind: "named", name: "codex-ffeedd|primary|43200" });
    expect(long?.totals.observedBurnPercentPoints).toBe(10);
    expect(isUsageSnapshot(snapshot)).toBe(true);
  });

  /**
   * The owner's own stored rows, verbatim. The poll appends the row's result
   * discriminator to the row key (`window:five_hour|rate_limit:percent`) and the
   * importer stores the bare key (`window:five_hour`), so matching by row-key
   * text drew the same window twice: two "5h" charts plus "Weekly" and "Week".
   * One semantic window is one chart whatever either observer calls the row.
   */
  it("joins two observers' rows of one window by metric, not by row-key text", async () => {
    const db = await store();
    const liveFiveHour = series("openai:aaaaaa", "window:five_hour|rate_limit:percent", {
      ...OPENAI,
      label: "5h",
    });
    const liveWeek = series("openai:aaaaaa", "window:week|rate_limit:percent", {
      ...OPENAI,
      label: "Weekly",
      metricJson: JSON.stringify({ kind: "window", window: "week" }),
    });
    const importFiveHour = imported("codex-import:90eb33", "window:five_hour", { label: "5h" });
    const importWeek = imported("codex-import:90eb33", "window:week", {
      label: "Week",
      metricJson: JSON.stringify({ kind: "window", window: "week" }),
    });
    const codexWindow = imported(
      "codex-import:90eb33",
      "named:codex-152eb009ed2505d4|primary|43200",
      {
        label: "Codex limit 152eb0 (primary 43200m)",
        metricJson: JSON.stringify({ kind: "named", name: "codex-152eb009ed2505d4|primary|43200" }),
      },
    );

    // The import covers the hours before the live poll ever observed the account.
    record(db, at(0), [
      { series: importFiveHour, remaining: 95 },
      { series: importWeek, remaining: 60 },
      { series: codexWindow, remaining: 40 },
    ]);
    record(db, at(10), [
      { series: liveFiveHour, remaining: 85 },
      { series: liveWeek, remaining: 55 },
      { series: codexWindow, remaining: 30 },
    ]);
    record(db, at(12), [{ series: liveFiveHour, remaining: 80 }]);

    const snapshot = await build(db).usage({ range: "24h" });

    expect(snapshot.accounts).toHaveLength(1);
    const [account] = snapshot.accounts;
    // Three charts, not five: one per semantic window. The live row keeps the
    // window's identity, the label the provider gave it and its metric.
    expect(account?.windows.map((window) => [window.rowId, window.label])).toEqual([
      [liveFiveHour.rowId, "5h"],
      [liveWeek.rowId, "Weekly"],
      [codexWindow.rowId, "Codex limit 152eb0 (primary 43200m)"],
    ]);
    const [fiveHour, week] = account?.windows ?? [];
    expect(fiveHour?.metric).toEqual({ kind: "window", window: "five_hour" });
    expect(fiveHour?.points.map((point) => [point.source, point.remainingPercent])).toEqual([
      ["codex-import", 95],
      ["opencode-poll", 85],
      ["opencode-poll", 80],
    ]);
    expect(fiveHour?.totals.observedBurnPercentPoints).toBe(15);
    expect(week?.metric).toEqual({ kind: "window", window: "week" });
    expect(week?.points.map((point) => [point.source, point.remainingPercent])).toEqual([
      ["codex-import", 60],
      ["opencode-poll", 55],
    ]);
    expect(isUsageSnapshot(snapshot)).toBe(true);
  });

  /**
   * A row stored before its provider declared a metric has nothing but its row
   * key, so the join falls back to the key without its `<resultType>:<kind>`
   * discriminator. A named window's own bars (`|primary|43200`) are part of its
   * name, never a discriminator: two of them stay two charts.
   */
  it("falls back to the bare row key when neither observer stored a metric", async () => {
    const db = await store();
    const noMetric = { metricJson: undefined };
    const liveFiveHour = series("openai:aaaaaa", "window:five_hour|rate_limit:percent", {
      ...OPENAI,
      label: "5h",
      ...noMetric,
    });
    const importFiveHour = imported("codex-import:90eb33", "window:five_hour", {
      label: "5h",
      ...noMetric,
    });
    const firstNamed = imported(
      "codex-import:90eb33",
      "named:codex-152eb009ed2505d4|primary|43200",
      { ...noMetric, label: "Codex limit primary" },
    );
    const secondNamed = imported(
      "codex-import:90eb33",
      "named:codex-152eb009ed2505d4|secondary|10080",
      { ...noMetric, label: "Codex limit secondary" },
    );
    record(db, at(0), [
      { series: importFiveHour, remaining: 90 },
      { series: firstNamed, remaining: 40 },
      { series: secondNamed, remaining: 80 },
    ]);
    record(db, at(10), [
      { series: liveFiveHour, remaining: 80 },
      { series: firstNamed, remaining: 30 },
      { series: secondNamed, remaining: 70 },
    ]);

    const snapshot = await build(db).usage({ range: "24h" });

    const [account] = snapshot.accounts;
    expect(account?.windows.map((window) => window.rowId)).toEqual([
      liveFiveHour.rowId,
      firstNamed.rowId,
      secondNamed.rowId,
    ]);
    expect(account?.windows[0]?.points.map((point) => point.source)).toEqual([
      "codex-import",
      "opencode-poll",
    ]);
  });

  it("presents the imported history as the OpenAI card when no live account exists", async () => {
    const db = await store();
    const fiveHour = imported("codex-import:90eb33", "window:five_hour|quota:percent", {
      label: "5h",
    });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(1), [{ series: fiveHour, remaining: 70 }]);

    const snapshot = await build(db).usage({ range: "24h" });

    expect(snapshot.accounts).toHaveLength(1);
    const [account] = snapshot.accounts;
    // The normal provider identity, never the importer's label: the mark and
    // the name are the OpenAI card's. The account label stays the neutral hash
    // label, because no live card names this account.
    expect(account).toMatchObject({
      accountKey: "codex-import:90eb33",
      providerId: "openai",
      providerLabel: "OpenAI",
      accountLabel: "OpenAI account 90eb33",
      source: "codex-import",
    });
    // Presentation only: the stored row keeps its own id and its own source.
    expect(account?.windows[0]?.rowId).toBe(fiveHour.rowId);
    expect(account?.windows[0]?.points.map((point) => point.source)).toEqual([
      "codex-import",
      "codex-import",
    ]);
    expect(account?.windows[0]?.intervals[0]?.burnPercentPoints).toBe(10);
    expect(isUsageSnapshot(snapshot)).toBe(true);
  });

  it("keeps a disagreeing imported reading as conflict evidence", async () => {
    const db = await store();
    const live = series("openai:aaaaaa", "window:five_hour|quota:percent", {
      ...OPENAI,
      label: "5h",
    });
    const importedFiveHour = imported("codex-import:90eb33", "window:five_hour|quota:percent", {
      label: "5h",
    });
    // The poll observed 80% across the span; the import read 40% inside it.
    record(db, at(0), [{ series: live, remaining: 80 }]);
    record(db, at(2), [{ series: live, remaining: 80 }]);
    record(db, at(1), [{ series: importedFiveHour, remaining: 40 }]);

    const snapshot = await build(db).usage({ range: "lifetime" });

    const window = snapshot.accounts[0]?.windows[0];
    expect(window?.rowId).toBe(live.rowId);
    // The disagreement is stored evidence the chart marks uncertain, not a
    // second step and not a measured 40-point consumption.
    expect(window?.conflicts).toEqual([{ atMs: at(1) }]);
    expect(window?.points.map((point) => point.source)).toEqual(["opencode-poll"]);
    expect(window?.totals.observedBurnPercentPoints).toBe(0);
    expect(window?.intervals[0]).toMatchObject({
      fromPoint: 0,
      toPoint: 0,
      link: "boundary",
      burnPercentPoints: null,
      conflictAtMs: at(1),
    });
  });

  it("does not duplicate an imported reading the live poll already covered", async () => {
    const db = await store();
    const live = series("openai:aaaaaa", "window:five_hour|quota:percent", {
      ...OPENAI,
      label: "5h",
    });
    const importedFiveHour = imported("codex-import:90eb33", "window:five_hour|quota:percent", {
      label: "5h",
    });
    record(db, at(0), [{ series: live, remaining: 80 }]);
    record(db, at(2), [{ series: live, remaining: 80 }]);
    record(db, at(1), [{ series: importedFiveHour, remaining: 80 }]);

    const snapshot = await build(db).usage({ range: "lifetime" });

    const window = snapshot.accounts[0]?.windows[0];
    // The same value at an instant the polled run already states is the same
    // measurement, so it adds neither a point nor a conflict.
    expect(window?.points).toHaveLength(1);
    expect(window?.conflicts).toBeUndefined();
    expect(window?.intervals[0]).toMatchObject({
      fromPoint: 0,
      toPoint: 0,
      link: "observed",
      burnPercentPoints: 0,
    });
    expect(window?.coverage.sampleCount).toBe(2);
  });
});

describe("usage snapshot: current hides windows the live plan no longer reports", () => {
  const CARD = "anthropic:aaaaaa";
  const fiveHourMetric: AccountingMetric = { kind: "window", window: "five_hour" };
  const weekMetric: AccountingMetric = { kind: "window", window: "week" };
  const fiveHour = series(CARD, "window:five_hour|quota:percent", { label: "5h" });
  const week = series(CARD, "window:week|quota:percent", {
    label: "Week",
    metricJson: JSON.stringify(weekMetric),
  });

  async function history(): Promise<UsageStore> {
    const db = await store();
    record(db, at(0), [
      { series: fiveHour, remaining: 80 },
      { series: week, remaining: 60 },
    ]);
    record(db, at(1), [
      { series: fiveHour, remaining: 75 },
      { series: week, remaining: 55 },
    ]);
    return db;
  }

  const fiveHourRow = () => cardRow(CARD, "window:five_hour|quota:percent", "5h", fiveHourMetric);

  it("hides a window the clean live card no longer reports, in current only", async () => {
    const db = await history();
    const live = () => [card(CARD, [fiveHourRow()])];

    const current = await build(db, { now: () => at(2), latestQuotaCards: live }).usage({
      range: "current",
    });
    expect(current.accounts[0]?.windows.map((window) => window.metric)).toEqual([fiveHourMetric]);

    for (const range of ["24h", "7d", "30d", "lifetime"] as const) {
      const snapshot = await build(db, { now: () => at(2), latestQuotaCards: live }).usage({
        range,
      });
      expect(snapshot.accounts[0]?.windows.map((window) => window.metric)).toEqual([
        fiveHourMetric,
        weekMetric,
      ]);
    }
  });

  it("hides nothing without a clean live card", async () => {
    const db = await history();
    const cases: ProviderCard[] = [
      card(CARD, [fiveHourRow()], { stale: true }),
      card(CARD, [fiveHourRow()], { errors: [{ label: "Anthropic", message: "failed" }] }),
      card(CARD, [fiveHourRow()], {
        errors: [{ label: "Anthropic", message: "wait", attemptOutcome: "cooldown" }],
      }),
      card(CARD, [fiveHourRow()], {
        errors: [{ label: "Anthropic", message: "filtered", kind: "intentional-filter" }],
      }),
      card(CARD, []),
      // Credits alone: a balance names no window, so it says nothing about them.
      card(CARD, [
        {
          rowId: `${CARD}#component:credits|balance:quantity` as RowId,
          label: "Credits",
          kind: "quantity",
          resultType: "balance",
        },
      ]),
      // Configured, but nothing observed yet: a status line is not a quota read.
      card(CARD, [
        {
          ...fiveHourRow(),
          rowId: `${CARD}#rate_limit:none` as RowId,
          metric: undefined,
          kind: "value",
          resultType: "status",
        },
      ]),
    ];
    for (const live of cases) {
      const snapshot = await build(db, {
        now: () => at(2),
        latestQuotaCards: () => [live],
      }).usage({ range: "current" });
      expect(snapshot.accounts[0]?.windows).toHaveLength(2);
    }

    // Before the first poll there is no live card at all: nothing is hidden.
    const cold = await build(db, { now: () => at(2) }).usage({ range: "current" });
    expect(cold.accounts[0]?.windows).toHaveLength(2);
  });

  it("brings the window back as soon as a live read reports it again", async () => {
    const db = await history();
    const absent = await build(db, {
      now: () => at(2),
      latestQuotaCards: () => [card(CARD, [fiveHourRow()])],
    }).usage({ range: "current" });
    expect(absent.accounts[0]?.windows.map((window) => window.metric)).toEqual([fiveHourMetric]);

    // The same semantic window under another observer's row-key text counts too.
    const back = await build(db, {
      now: () => at(2),
      latestQuotaCards: () => [
        card(CARD, [
          cardRow(CARD, "window:five_hour|rate_limit:percent", "5h", fiveHourMetric),
          cardRow(CARD, "window:week|rate_limit:percent", "Week", weekMetric),
        ]),
      ],
    }).usage({ range: "current" });
    expect(back.accounts[0]?.windows.map((window) => window.metric)).toEqual([
      fiveHourMetric,
      weekMetric,
    ]);
  });

  it("omits an account with no window left in current", async () => {
    const db = await history();
    const unrelated = () => [
      card(CARD, [
        cardRow(CARD, "window:day|quota:percent", "Day", { kind: "window", window: "day" }),
      ]),
    ];

    const current = await build(db, {
      now: () => at(2),
      latestQuotaCards: unrelated,
    }).usage({ range: "current" });
    expect(current.accounts).toEqual([]);

    const lifetime = await build(db, {
      now: () => at(2),
      latestQuotaCards: unrelated,
    }).usage({ range: "lifetime" });
    expect(lifetime.accounts[0]?.windows).toHaveLength(2);
  });

  describe("the OpenAI card that absorbs Codex imports", () => {
    const OPENAI_CARD = "openai:aaaaaa";
    const SECOND_OPENAI = "openai:bbbbbb";
    const IMPORT_CARD = "codex-import:90eb33";
    const namedMetric: AccountingMetric = {
      kind: "named",
      name: "codex-152eb009ed2505d4|primary|43200",
    };
    const OPENAI = { providerId: "openai", providerLabel: "OpenAI" } as const;
    const IMPORT = {
      providerId: "codex-import",
      providerLabel: "OpenAI Codex (imported)",
      source: "codex-import",
    } as const;

    const liveFiveHour = series(OPENAI_CARD, "window:five_hour|rate_limit:percent", {
      ...OPENAI,
      label: "5h",
    });
    const importNamed = series(IMPORT_CARD, "named:codex-152eb009ed2505d4|primary|43200", {
      ...IMPORT,
      label: "Codex limit",
      metricJson: JSON.stringify(namedMetric),
    });
    const secondNamed = series(
      SECOND_OPENAI,
      "named:codex-152eb009ed2505d4|primary|43200|rate_limit:percent",
      { ...OPENAI, label: "Codex limit", metricJson: JSON.stringify(namedMetric) },
    );

    async function openAIHistory(secondLogin: boolean): Promise<UsageStore> {
      const db = await store();
      record(db, at(0), [{ series: importNamed, remaining: 40 }]);
      record(db, at(1), [
        { series: liveFiveHour, remaining: 80 },
        ...(secondLogin ? [{ series: secondNamed, remaining: 45 }] : []),
      ]);
      return db;
    }

    const liveRow = () =>
      cardRow(OPENAI_CARD, "window:five_hour|rate_limit:percent", "5h", fiveHourMetric);
    const namedRow = () =>
      cardRow(
        SECOND_OPENAI,
        "named:codex-152eb009ed2505d4|primary|43200|rate_limit:percent",
        "Codex limit",
        namedMetric,
      );

    async function currentMetrics(
      db: UsageStore,
      cards: ProviderCard[] | undefined,
    ): Promise<(AccountingMetric | undefined)[]> {
      const snapshot = await build(db, {
        now: () => at(2),
        latestQuotaCards: () => cards,
      }).usage({ range: "current" });
      return (snapshot.accounts[0]?.windows ?? []).map((window) => window.metric);
    }

    it("hides an import-only window only when every live OpenAI login is clean and silent", async () => {
      const one = await openAIHistory(false);
      expect(await currentMetrics(one, [card(OPENAI_CARD, [liveRow()], OPENAI)])).toEqual([
        fiveHourMetric,
      ]);

      const two = await openAIHistory(true);
      const reporting = [
        card(OPENAI_CARD, [liveRow()], OPENAI),
        card(SECOND_OPENAI, [namedRow()], OPENAI),
      ];
      // A second clean login that reports the window keeps it.
      expect(await currentMetrics(two, reporting)).toEqual([fiveHourMetric, namedMetric]);
      // A second login that is not clean proves nothing about the window.
      const unclean = [card(OPENAI_CARD, [liveRow()], OPENAI), card(SECOND_OPENAI, [], OPENAI)];
      expect(await currentMetrics(two, unclean)).toEqual([fiveHourMetric, namedMetric]);
    });

    it("hides no import-only window when no live OpenAI login exists", async () => {
      const db = await store();
      record(db, at(0), [{ series: importNamed, remaining: 40 }]);
      const snapshot = await build(db, { now: () => at(2) }).usage({ range: "current" });
      expect(snapshot.accounts[0]?.windows.map((window) => window.metric)).toEqual([namedMetric]);
    });

    it("keeps a window the live primary reports together with its imported evidence", async () => {
      const db = await store();
      const importFiveHour = series(IMPORT_CARD, "window:five_hour", {
        ...IMPORT,
        label: "5h",
      });
      record(db, at(0), [{ series: importFiveHour, remaining: 60 }]);
      record(db, at(10), [
        { series: liveFiveHour, remaining: 80 },
        // A disagreeing imported reading at the same instant is evidence of the
        // one window its primary keeps, never a second chart.
        { series: importFiveHour, remaining: 40 },
      ]);
      record(db, at(12), [{ series: liveFiveHour, remaining: 70 }]);

      const snapshot = await build(db, {
        now: () => at(13),
        latestQuotaCards: () => [card(OPENAI_CARD, [liveRow()], OPENAI)],
      }).usage({ range: "current" });

      // The live primary reports the window, so it stays one window: the import
      // is merged as evidence and never becomes a chart of its own.
      expect(snapshot.accounts[0]?.windows.map((window) => window.rowId)).toEqual([
        liveFiveHour.rowId,
      ]);
    });
  });
});

describe("usage snapshot: history availability", () => {
  it("distinguishes a fresh install from an unreadable history database", async () => {
    const fresh = await build(undefined, { path: join(root, "missing.sqlite") }).usage({
      range: "7d",
    });
    expect(fresh.historyUnavailable).toBeUndefined();
    expect(fresh.accounts).toEqual([]);

    await writeFile(path, "not a usage-history database");
    const broken = await build(undefined, { path }).usage({ range: "7d" });
    expect(broken.historyUnavailable).toBe(true);
    expect(broken.accounts).toEqual([]);
    expect(isUsageSnapshot(broken)).toBe(true);
  });

  it("creates nothing for a missing history database", async () => {
    const missing = join(root, "missing", "usage-history.sqlite");
    const snapshot = await build(undefined, { path: missing }).usage({ range: "24h" });

    expect(snapshot.accounts).toEqual([]);
    expect(snapshot.models).toEqual([]);
    expect(snapshot.activityUnavailable).toBeUndefined();
    expect(snapshot.span).toEqual({ startMs: at(240) - 24 * 60 * MINUTE, endMs: at(240) });
    expect(existsSync(missing)).toBe(false);
  });
});

describe("usage snapshot: ranges and coverage", () => {
  it("uses each series' own latest epoch for the current range", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    const day = series("anthropic:aaaaaa", "window:day|quota:percent", {
      label: "Day",
      metricJson: JSON.stringify({ kind: "window", window: "day" }),
    });
    const values = [
      { fiveHour: 90, day: 70 },
      { fiveHour: 80, day: 65 },
      { fiveHour: 95, day: 60 },
      { fiveHour: 90, day: 55 },
    ];
    values.forEach((value, minute) => {
      record(db, at(minute), [
        { series: fiveHour, remaining: value.fiveHour },
        { series: day, remaining: value.day },
      ]);
    });

    const snapshot = await build(db, { now: () => at(4) }).usage({ range: "current" });

    expect(snapshot.span).toBeUndefined();
    const windows = snapshot.accounts[0]?.windows ?? [];
    expect(windows.map((window) => window.rowId)).toEqual([fiveHour.rowId, day.rowId]);
    expect(windows[0]?.points.map((point) => point.remainingPercent)).toEqual([95, 90]);
    expect(windows[0]?.axis).toEqual({ startMs: at(2), endMs: at(4) });
    expect(windows[1]?.points.map((point) => point.remainingPercent)).toEqual([70, 65, 60, 55]);
    expect(windows[1]?.axis).toEqual({ startMs: at(0), endMs: at(4) });
  });

  it("starts the current axis at a proven exact reset", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    record(db, at(0), [{ series: fiveHour, remaining: 80, resetAtMs: at(1) }]);
    record(db, at(2), [{ series: fiveHour, remaining: 95, resetAtMs: at(4) }]);

    const snapshot = await build(db, { now: () => at(3) }).usage({ range: "current" });

    const window = snapshot.accounts[0]?.windows[0];
    // The window began at the provider's exact reset, so the axis covers the
    // prefix that was never observed while the point stays where it was seen.
    expect(window?.axis).toEqual({ startMs: at(1), endMs: at(4) });
    expect(window?.points.map((point) => point.remainingPercent)).toEqual([95]);
    expect(window?.points[0]?.startMs).toBe(at(2));
    expect(window?.coverage.firstObservedAtMs).toBe(at(2));
    expect(window?.totals.observedBurnPercentPoints).toBe(0);
  });

  it("does not start the current axis at a reset contradicted inside the preceding run", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    record(db, at(0), [{ series: fiveHour, remaining: 80, resetAtMs: at(1) }]);
    // A different value reported at the same instant is conflict evidence
    // inside the run that opened the latest epoch. That run is start evidence,
    // not a displayed point, so the read must include its conflict range too.
    record(db, at(0), [{ series: fiveHour, remaining: 55 }]);
    record(db, at(2), [{ series: fiveHour, remaining: 95, resetAtMs: at(4) }]);

    const snapshot = await build(db, { now: () => at(3) }).usage({ range: "current" });

    const window = snapshot.accounts[0]?.windows[0];
    // The preceding run cannot be trusted, so the window start is unproven: the
    // axis starts at the first observation instead of the exact reset.
    expect(window?.axis).toEqual({ startMs: at(2), endMs: at(4) });
    expect(window?.points.map((point) => point.remainingPercent)).toEqual([95]);
  });

  it("keeps the full requested axis when observation is incomplete", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    const now = at(3 * 24 * 60);
    const snapshot = await build(db, { now: () => now }).usage({ range: "7d" });

    expect(snapshot.span).toEqual({ startMs: now - 7 * 24 * 60 * MINUTE, endMs: now });
    const window = snapshot.accounts[0]?.windows[0];
    expect(window?.axis).toEqual(snapshot.span);
    expect(window?.coverage.firstObservedAtMs).toBe(at(0));
    expect(window?.coverage.lastObservedAtMs).toBe(at(60));
    expect(window?.coverage.observedMs).toBe(0);
    expect(window?.links).toEqual([{ kind: "unobserved" }]);
    expect(window?.totals).toEqual({
      observedBurnPercentPoints: 10,
      attributedBurnPercentPoints: 0,
      unattributedBurnPercentPoints: 10,
    });
  });

  it("orders windows by the live card's row order", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    const day = series("anthropic:aaaaaa", "window:day|quota:percent", {
      label: "Day",
      metricJson: JSON.stringify({ kind: "window", window: "day" }),
    });
    for (const minute of [0, 1, 2]) {
      record(db, at(minute), [
        { series: fiveHour, remaining: 90 - minute * 10 },
        { series: day, remaining: 70 - minute * 5 },
      ]);
    }

    const ordered = await build(db, {
      now: () => at(2),
      latestQuotaCards: () => [
        card("anthropic:aaaaaa", [
          cardRow("anthropic:aaaaaa", "window:day|quota:percent", "Day live", {
            kind: "window",
            window: "day",
          }),
          cardRow("anthropic:aaaaaa", "window:five_hour|quota:percent", "5h live", {
            kind: "window",
            window: "five_hour",
          }),
        ]),
      ],
    }).usage({ range: "lifetime" });

    expect(ordered.accounts[0]?.windows.map((window) => window.label)).toEqual([
      "Day live",
      "5h live",
    ]);
    // Live cards order and label the windows; observed burn stays untouched and
    // the deferred dictionary stays empty.
    expect(
      ordered.accounts[0]?.windows.map((window) => window.totals.observedBurnPercentPoints),
    ).toEqual([10, 20]);
    expect(ordered.models).toEqual([]);
  });
});

describe("usage snapshot: the server zone's offset table", () => {
  /** Europe/London's spring-forward: 29 March 2026, 01:00Z, +00:00 → +01:00. */
  const SPRING_FORWARD_MS = Date.UTC(2026, 2, 29, 1, 0, 0);

  it("carries two spans across a DST-crossing range, one on each side", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    const firstMs = Date.UTC(2026, 2, 27, 12, 0, 0);
    const nowMs = Date.UTC(2026, 2, 30, 12, 0, 0);
    record(db, firstMs, [{ series: fiveHour, remaining: 80 }]);
    record(db, nowMs, [{ series: fiveHour, remaining: 60 }]);

    const snapshot = await build(db, {
      now: () => nowMs,
      timeZone: "Europe/London",
    }).usage({ range: "7d" });
    const table = snapshot.utcOffsets ?? [];

    expect(table.map((entry) => entry.offsetSeconds)).toEqual([0, 3600]);
    // The transition is the exact instant the zone changed, not a probe that saw it.
    expect(table[1]?.fromMs).toBe(SPRING_FORWARD_MS);
    // The table starts before the range and runs past it, so no instant on any
    // window's axis is clamped to the nearest entry.
    expect(table[0]?.fromMs).toBeLessThan(snapshot.span?.startMs ?? firstMs);
    expect(offsetAt(table, nowMs + 2 * 24 * 60 * MINUTE)).toBe(
      table[table.length - 1]?.offsetSeconds,
    );
    for (const window of snapshot.accounts.flatMap((account) => account.windows)) {
      for (const instant of [window.axis.startMs, window.axis.endMs]) {
        expect(offsetAt(table, instant)).toBe(zoneOffsetSeconds(instant, "Europe/London"));
      }
    }
  });

  it("covers a current axis that runs to a future reset past the table's margin", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    // A seven-day reset rather than one two days out: the table's own margin
    // (`src/gui/time-zone.ts:37`) stops two days after the read and never reaches
    // the 29 March change, so this fails if the window axes are dropped from
    // `usageInstants`.
    const observedMs = Date.UTC(2026, 2, 25, 12, 0, 0);
    const resetAtMs = Date.UTC(2026, 3, 1, 12, 0, 0);
    record(db, observedMs, [{ series: fiveHour, remaining: 70, resetAtMs }]);

    const snapshot = await build(db, {
      now: () => observedMs + 60 * MINUTE,
      timeZone: "Europe/London",
    }).usage({ range: "current" });
    const table = snapshot.utcOffsets ?? [];
    const window = snapshot.accounts[0]?.windows[0];

    expect(snapshot.span).toBeUndefined();
    // The axis is the open epoch, which ends at the provider's reset: past the
    // transition, and inside the table rather than past its last entry.
    expect(window?.axis).toEqual({ startMs: observedMs, endMs: resetAtMs });
    expect(table.map((entry) => entry.offsetSeconds)).toEqual([0, 3600]);
    for (const instant of [window?.axis.startMs, window?.axis.endMs]) {
      if (instant === undefined) continue;
      expect(offsetAt(table, instant)).toBe(zoneOffsetSeconds(instant, "Europe/London"));
    }
    // The reset itself reads BST, which the table would miss without the axis.
    expect(offsetAt(table, resetAtMs)).toBe(3600);
    // The fifth dated answer, and one v1.4.0's own guard must still accept with
    // the table on it, exactly as it accepts it without the key.
    expect(isUsageSnapshotV140(snapshot)).toBe(true);
    const { utcOffsets, ...withoutTable } = snapshot;
    expect(utcOffsets).toBeDefined();
    expect(isUsageSnapshotV140(withoutTable)).toBe(true);
  });

  it("covers the whole lifetime extent, from its first reading to the read time", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent", { label: "5h" });
    const firstMs = Date.UTC(2026, 0, 5, 8, 0, 0);
    const nowMs = Date.UTC(2026, 2, 30, 12, 0, 0);
    record(db, firstMs, [{ series: fiveHour, remaining: 90 }]);
    record(db, nowMs, [{ series: fiveHour, remaining: 40 }]);

    const snapshot = await build(db, {
      now: () => nowMs,
      timeZone: "Europe/London",
    }).usage({ range: "lifetime" });
    const table = snapshot.utcOffsets ?? [];
    const window = snapshot.accounts[0]?.windows[0];

    expect(snapshot.span).toBeUndefined();
    expect(window?.axis).toEqual({ startMs: firstMs, endMs: nowMs });
    expect(table.map((entry) => entry.offsetSeconds)).toEqual([0, 3600]);
    // The table's own edges bracket the extent, so the first reading and the
    // read time both read the real offset rather than a clamped neighbour.
    expect(table[0]?.fromMs).toBeLessThan(firstMs);
    expect(offsetAt(table, firstMs)).toBe(zoneOffsetSeconds(firstMs, "Europe/London"));
    expect(offsetAt(table, nowMs)).toBe(zoneOffsetSeconds(nowMs, "Europe/London"));
  });
});

describe("usage snapshot: labels", () => {
  it("names identity-less import sessions as unknown accounts, told apart by session", async () => {
    const db = await store();
    const first = series("codex-import:unknown:aa11bb22cc33", "window:five_hour|quota:percent", {
      providerLabel: "Codex",
    });
    const second = series("codex-import:unknown:dd44ee55ff66", "window:five_hour|quota:percent", {
      providerLabel: "Codex",
    });
    const bare = series("codex-import:unknown", "window:week|quota:percent", {
      providerLabel: "Codex",
    });
    record(db, at(0), [
      { series: first, remaining: 80 },
      { series: second, remaining: 60 },
      { series: bare, remaining: 50 },
    ]);

    const snapshot = await build(db, { now: () => at(1) }).usage({ range: "lifetime" });
    expect(snapshot.accounts.map((account) => account.accountLabel).sort()).toEqual([
      "Codex unknown account",
      "Codex unknown account aa11bb",
      "Codex unknown account dd44ee",
    ]);
  });

  it("uses live card labels only and neutral labels without a live card", async () => {
    const db = await store();
    const fiveHour = series("anthropic:abcdef123456", "window:five_hour|quota:percent", {
      providerLabel: "Anthropic",
      label: "Stored 5h",
      accountLabel: "secret@example.com",
      planLabel: "Stored Plan",
    });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);

    const stored = await build(db, { now: () => at(1) }).usage({ range: "lifetime" });
    const storedAccount = stored.accounts[0];
    expect(storedAccount?.providerLabel).toBe("Anthropic");
    expect(storedAccount?.accountLabel).toBe("Anthropic account abcdef");
    expect(storedAccount?.planLabel).toBeUndefined();
    expect(storedAccount?.windows[0]?.label).toBe("Stored 5h");
    expect(JSON.stringify(stored)).not.toContain("secret@example.com");
    expect(JSON.stringify(stored)).not.toContain("Stored Plan");

    const live = await build(db, {
      now: () => at(1),
      latestQuotaCards: () => [
        card(
          "anthropic:abcdef123456",
          [
            cardRow("anthropic:abcdef123456", "window:five_hour|quota:percent", "5h live", {
              kind: "window",
              window: "five_hour",
            }),
          ],
          { accountLabel: "Live Account", planLabel: "Live Plan", providerLabel: "Live Provider" },
        ),
      ],
    }).usage({ range: "lifetime" });
    expect(live.accounts[0]).toMatchObject({
      providerLabel: "Live Provider",
      accountLabel: "Live Account",
      planLabel: "Live Plan",
    });
    expect(live.accounts[0]?.windows[0]?.label).toBe("5h live");
  });
});

describe("usage snapshot: a plan last observed before a finite range", () => {
  const A = "limit:100:requests|plan:a";
  const B = "limit:100:requests|plan:b";
  const NONE = "limit:100:requests";
  /** A day and four hours after the first reading: 24h starts at `at(240)`. */
  const now = at(24 * 60 + 240);
  const poll = series("openai:aaaaaa", "window:five_hour|quota:percent", {
    providerId: "openai",
    providerLabel: "OpenAI",
  });

  async function window24h(db: UsageStore) {
    const snapshot = await build(db, { now: () => now }).usage({ range: "24h" });
    return snapshot.accounts[0]?.windows[0];
  }

  it.each([
    ["on the run before the range", [[0, 90, A]]],
    [
      "further back than the run before the range",
      [
        [0, 95, A],
        [10, 90, NONE],
      ],
    ],
  ] as const)("marks the change when the old plan is %s", async (_name, earlier) => {
    const db = await store();
    for (const [minute, remaining, capacityKey] of earlier) {
      record(db, at(minute), [{ series: poll, remaining, capacityKey }]);
    }
    record(db, at(300), [{ series: poll, remaining: 80, capacityKey: NONE }]);
    record(db, at(310), [{ series: poll, remaining: 50, capacityKey: B }]);

    const window = await window24h(db);

    expect(window?.links).toEqual([
      { kind: "boundary", boundary: "identity-change", change: "plan" },
    ]);
    expect(window?.points.map((point) => point.remainingPercent)).toEqual([80, 50]);
    expect(window?.axis).toEqual({ startMs: at(240), endMs: now });
    expect(window?.totals.observedBurnPercentPoints).toBe(0);
  });

  it("does the same on a merged window without comparing the run before the range", async () => {
    const db = await store();
    const imported = series("codex-import:bbbbbb", "window:five_hour|quota:percent", {
      providerId: "codex-import",
      providerLabel: "OpenAI Codex (imported)",
      source: "codex-import",
    });
    record(db, at(0), [{ series: poll, remaining: 90, capacityKey: A }]);
    record(db, at(20), [{ series: poll, remaining: 90, capacityKey: A }]);
    // One imported run spanning the range start and disagreeing with the poll
    // run that ended before it.
    record(db, at(10), [{ series: imported, remaining: 85 }]);
    record(db, at(250), [{ series: imported, remaining: 85 }]);
    record(db, at(300), [{ series: poll, remaining: 80, capacityKey: NONE }]);
    record(db, at(310), [{ series: poll, remaining: 50, capacityKey: B }]);

    const window = await window24h(db);

    expect(window?.points.map((point) => [point.source, point.remainingPercent])).toEqual([
      ["codex-import", 85],
      ["opencode-poll", 80],
      ["opencode-poll", 50],
    ]);
    expect(window?.links.at(-1)).toEqual({
      kind: "boundary",
      boundary: "identity-change",
      change: "plan",
    });
    expect(window?.conflicts).toBeUndefined();
    expect(window?.totals.observedBurnPercentPoints).toBe(5);
  });
});
