/**
 * Recorded-activity enrichment (D13): the second, independent Usage read.
 *
 * What is pinned here:
 * - the chart read never calls the worker or the importer;
 * - a card claims `account` scope only on positive presence-span evidence, and
 *   `provider` scope otherwise;
 * - one recorded step is counted once even where quota windows overlap;
 * - an uncertified, failed or missing read is a state, never zero;
 * - the harness activity that bills a card's provider merges into that card's
 *   total and its one model list, while a harness no card of that provider
 *   exists for keeps its own section;
 * - partial pricing stays partial.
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
} from "../src/contracts/dashboard.js";
import { isUsageActivitySnapshot, isUsageSnapshot } from "../src/contracts/dto-guards.js";
import type { RowId } from "../src/contracts/identity.js";
import { USAGE_HARNESS_QUOTA_PROVIDER, USAGE_RANGE_KEYS } from "../src/contracts/usage.js";
import type { UsageActivityEntry, UsageActivityQuery } from "../src/contracts/usage-activity.js";
import { createUsageActivityRetention } from "../src/gui/usage-activity-retention.js";
import { MISTRAL_API_BILLING_CUTOFF_MS } from "../src/gui/usage-attribution.js";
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

const BASE = Date.parse("2026-05-01T00:00:00.000Z");
const MINUTE = 60_000;
const at = (minutes: number): number => BASE + minutes * MINUTE;
const NOW = at(240);

let root: string;
let path: string;
let stores: UsageStore[];
let runSequence: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ocq-usage-activity-"));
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

function costed(input: number, apiEquivalentCostUsd: number | null, unpriced = 0): CostedTokens {
  return {
    input,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: input + unpriced,
    apiEquivalentCostUsd,
    unpricedTokens: unpriced,
    unknownTokens: 0,
  };
}

interface Step {
  atMs: number;
  providerId: string;
  modelId: string;
  tokenCount: number;
  costUsd: number | null;
  unpricedTokens?: number;
  stepCount?: number;
}

/** One aligned worker answer: a step lands in the interval that contains it. */
function activityReader(
  steps: readonly Step[],
  options: {
    complete?: boolean;
    unpricedTokens?: number;
    certifyUntilMs?: number;
    /** A global sync that can still complete this read is pending or running. */
    syncing?: boolean;
    /**
     * Answer every recorded step whatever provider ids were asked for, the way
     * the importer's store answers every enabled harness in one pass.
     */
    answerEveryProvider?: boolean;
  } = {},
) {
  const calls: UsageActivityQuery[] = [];
  const read = async (query: UsageActivityQuery) => {
    calls.push(query);
    return {
      intervals: query.intervals.map((interval) => {
        const inside = steps.filter(
          (step) =>
            step.atMs > interval.startMs &&
            step.atMs <= interval.endMs &&
            (options.answerEveryProvider === true || query.providerIds.includes(step.providerId)),
        );
        const groups = new Map<string, UsageActivityEntry>();
        for (const step of inside) {
          const key = `${step.providerId}\u0000${step.modelId}`;
          const existing = groups.get(key);
          const tokens = costed(step.tokenCount, step.costUsd, step.unpricedTokens ?? 0);
          if (existing === undefined) {
            groups.set(key, {
              providerId: step.providerId,
              modelId: step.modelId,
              tokens,
              stepCount: step.stepCount ?? 1,
            });
          } else {
            existing.tokens = {
              ...existing.tokens,
              input: existing.tokens.input + tokens.input,
              total: existing.tokens.total + tokens.total,
              unpricedTokens: existing.tokens.unpricedTokens + tokens.unpricedTokens,
              apiEquivalentCostUsd:
                existing.tokens.apiEquivalentCostUsd === null &&
                tokens.apiEquivalentCostUsd === null
                  ? null
                  : (existing.tokens.apiEquivalentCostUsd ?? 0) +
                    (tokens.apiEquivalentCostUsd ?? 0),
            };
            existing.stepCount += tokens.stepCount === 0 ? 0 : 1;
          }
        }
        return {
          startMs: interval.startMs,
          endMs: interval.endMs,
          entries: [...groups.values()],
          incomplete: inside.some((step) => (step.unpricedTokens ?? 0) > 0),
          unpricedTokens: inside.reduce((total, step) => total + (step.unpricedTokens ?? 0), 0),
          unknownTokens: 0,
        };
      }),
      // A stub read spans exactly what it was asked for, so it certifies it —
      // unless the caller pins the extent its index actually reaches.
      coverage: {
        complete:
          (options.complete ?? true) &&
          query.intervals.every(
            (interval) => interval.endMs <= (options.certifyUntilMs ?? Number.POSITIVE_INFINITY),
          ),
        stale: false,
        ...(options.syncing === true ? { syncing: true } : {}),
      },
    };
  };
  return { read, calls };
}

function build(db: UsageStore | undefined, overrides: Partial<UsageSnapshotBuilderOptions> = {}) {
  return createUsageSnapshotBuilder({
    ...(db !== undefined ? { store: db } : { path: join(root, "absent-usage-history.sqlite") }),
    now: () => NOW,
    timeZone: "UTC",
    ...overrides,
  });
}

function record(
  db: UsageStore,
  atMs: number,
  items: readonly { series: UsageSeriesMetadata; remaining: number; resetAtMs?: number }[],
  extras: {
    interruptions?: UsageCycleInterruption[];
    observedCards?: readonly { cardId: string; providerId: string; atMs: number }[];
  } = {},
): void {
  const cards = new Map<string, { cardId: string; providerId: string; atMs: number }>();
  for (const item of items) {
    cards.set(item.series.cardId, {
      cardId: item.series.cardId,
      providerId: item.series.providerId,
      atMs,
    });
  }
  for (const extra of extras.observedCards ?? []) cards.set(extra.cardId, extra);
  const samples: UsageCycleSample[] = items.map((item) => ({
    series: item.series,
    remainingPercent: item.remaining,
    measuredAtMs: atMs,
    ...(item.resetAtMs === undefined
      ? {}
      : { resetAtMs: item.resetAtMs, resetPrecision: "exact" as const }),
  }));
  db.recordCycle({
    collectorRunId: `run-${runSequence}`,
    collectorSessionId: "session-1",
    intervalMs: MINUTE,
    observedCards: [...cards.values()],
    providerIds: [...new Set([...cards.values()].map((card) => card.providerId))],
    samples,
    interruptions: extras.interruptions ?? [],
    nowMs: atMs,
  });
  runSequence += 1;
}

function cardRow(cardId: string, rowKey: string, metric: AccountingMetric): QuotaCardRow {
  return {
    rowId: `${cardId}#${rowKey}` as RowId,
    label: "5h",
    kind: "percent",
    resultType: "quota",
    percentRemaining: 50,
    metric,
  };
}

function liveCard(
  cardId: string,
  providerId: string,
  rows: QuotaCardRow[],
  overrides: Partial<ProviderCard> = {},
): ProviderCard {
  return {
    cardId: cardId as ProviderCard["cardId"],
    providerId,
    providerLabel: providerId === "openai" ? "OpenAI" : "Anthropic",
    labelSource: "provider",
    rows,
    errors: [],
    ...overrides,
  };
}

function accountEntry(snapshot: { accounts: readonly unknown[] }, accountKey: string) {
  return snapshot.accounts.find(
    (entry) => (entry as { accountKey: string }).accountKey === accountKey,
  ) as
    | {
        accountKey: string;
        state: string;
        scope?: "account" | "provider";
        tokens?: CostedTokens;
        stepCount?: number;
        incomplete?: boolean;
        /** A global sync that can still complete this card is running. */
        syncing?: boolean;
        /** The numbers come from an earlier read this one could not certify. */
        retainedAtMs?: number;
        windows?: {
          rowId: string;
          /** Billing pool ordinal: equal ordinals share one allowance. */
          pool?: number;
          intervals: {
            index: number;
            startMs: number;
            endMs: number;
            tokens: CostedTokens;
            stepCount: number;
            incomplete: boolean;
            unidentifiedTokens?: number;
            models?: {
              modelId: string;
              providerId?: string;
              tokens: CostedTokens;
              stepCount: number;
            }[];
          }[];
        }[];
      }
    | undefined;
}

describe("usage activity enrichment: read isolation", () => {
  it("never calls the worker or the importer from the chart read", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    let workerReads = 0;
    let importerReads = 0;
    const builder = build(db, {
      activity: async (query) => {
        workerReads += 1;
        return activityReader([]).read(query);
      },
      importedActivity: async (query) => {
        importerReads += 1;
        return activityReader([]).read(query);
      },
      importStatus: async () => [{ harness: "codex", enabled: true, status: "ok" }],
    });

    for (const range of USAGE_RANGE_KEYS) {
      const snapshot = await builder.usage({ range });
      expect(isUsageSnapshot(snapshot)).toBe(true);
      // The chart read carries no imported activity and no worker numbers.
      expect(snapshot.importedActivity).toBeUndefined();
    }

    expect(workerReads).toBe(0);
    expect(importerReads).toBe(0);
  });

  it("reads imported activity only from the enrichment read", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    let importerReads = 0;
    const builder = build(db, {
      importStatus: async () => [{ harness: "codex", enabled: true, status: "ok" }],
      importedActivity: async (query) => {
        importerReads += 1;
        return activityReader([]).read(query);
      },
    });

    await builder.usage({ range: "24h" });
    expect(importerReads).toBe(0);
    await builder.activity({ range: "24h" });
    expect(importerReads).toBe(1);
  });
});

describe("usage activity enrichment: scope", () => {
  it("never claims account scope: a sole presence span is not account verification", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 1000,
        costUsd: 1,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    expect(entry?.state).toBe("recorded");
    // Nothing links a recorded step's credential to this card: presence spans
    // prove only that no rival was observed, so the claim is never made.
    expect(entry?.scope).toBe("provider");
    expect(entry?.tokens?.total).toBe(1000);
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });

  it("labels both cards provider-scoped when two accounts of one provider were observed", async () => {
    const db = await store();
    const work = series("openai:aaaaaa", "window:five_hour|quota:percent", {
      providerId: "openai",
      providerLabel: "OpenAI",
    });
    const personal = series("openai:bbbbbb", "window:five_hour|quota:percent", {
      providerId: "openai",
      providerLabel: "OpenAI",
    });
    record(db, at(0), [
      { series: work, remaining: 80 },
      { series: personal, remaining: 90 },
    ]);
    record(db, at(60), [
      { series: work, remaining: 70 },
      { series: personal, remaining: 85 },
    ]);
    const reader = activityReader([
      { atMs: at(30), providerId: "openai", modelId: "gpt-5", tokenCount: 2000, costUsd: 2 },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const workEntry = accountEntry(snapshot, "openai:aaaaaa");
    const personalEntry = accountEntry(snapshot, "openai:bbbbbb");
    expect(workEntry?.scope).toBe("provider");
    expect(personalEntry?.scope).toBe("provider");
    // Provider scope covers every account of the provider once, never twice.
    expect(workEntry?.tokens?.total).toBe(2000);
    expect(personalEntry?.tokens?.total).toBe(2000);
    // One provider query, not one per card.
    expect(reader.calls).toHaveLength(1);
  });

  it("treats a rival that only ever failed as present evidence", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }], {
      interruptions: [
        { cardId: "anthropic:bbbbbb", providerId: "anthropic", kind: "error", atMs: at(10) },
      ],
    });
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    expect(accountEntry(snapshot, "anthropic:aaaaaa")?.scope).toBe("provider");
  });

  it("stays provider-scoped when the rival's evidence ended before the range", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    // The rival was present two days before the 24h range starts.
    record(db, at(-3 * 24 * 60), [
      { series: series("anthropic:bbbbbb", "window:five_hour|quota:percent"), remaining: 50 },
    ]);
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    expect(accountEntry(snapshot, "anthropic:aaaaaa")?.scope).toBe("provider");
  });

  it("treats a configured rival with no recorded evidence yet as present", async () => {
    const db = await store();
    const fiveHour = series("openai:aaaaaa", "window:five_hour|quota:percent", {
      providerId: "openai",
      providerLabel: "OpenAI",
    });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const metric: AccountingMetric = { kind: "window", window: "five_hour" };
    const reader = activityReader([]);

    const snapshot = await build(db, {
      activity: reader.read,
      latestQuotaCards: () => [
        liveCard("openai:aaaaaa", "openai", [cardRow("openai:aaaaaa", "window:five_hour", metric)]),
        liveCard("openai:cccccc", "openai", [cardRow("openai:cccccc", "window:five_hour", metric)]),
      ],
    }).activity({ range: "24h" });

    expect(accountEntry(snapshot, "openai:aaaaaa")?.scope).toBe("provider");
  });
});

describe("usage activity enrichment: totals", () => {
  it("counts one recorded step once across overlapping quota windows", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    const weekly = series("anthropic:aaaaaa", "window:week|quota:percent", {
      metricJson: JSON.stringify({ kind: "window", window: "week" }),
    });
    // Both windows cover the same hour, so the step belongs to both charts.
    record(db, at(0), [
      { series: fiveHour, remaining: 80 },
      { series: weekly, remaining: 60 },
    ]);
    record(db, at(60), [
      { series: fiveHour, remaining: 70 },
      { series: weekly, remaining: 55 },
    ]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 700,
        costUsd: 7,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    // The card total is the union of its windows, counted once — not 700 twice.
    expect(entry?.tokens?.total).toBe(700);
    expect(entry?.tokens?.apiEquivalentCostUsd).toBe(7);
    // Each window still reports the interval that holds the step.
    const perWindow = entry?.windows?.map((window) => ({
      rowId: window.rowId,
      withTokens: window.intervals.filter((interval) => interval.tokens.total > 0).length,
    }));
    expect(perWindow).toEqual([
      { rowId: fiveHour.rowId, withTokens: 1 },
      { rowId: weekly.rowId, withTokens: 1 },
    ]);
  });

  it("counts the card's own plotted span, not the whole range", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    // The card's history only begins four hours into a one-day range: nothing
    // before that was ever plotted, so nothing there is this card's total.
    record(db, at(180), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(240), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([
      // Recorded before this card had any reading in the range.
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 900,
        costUsd: 9,
      },
      // Recorded between two plotted readings.
      {
        atMs: at(200),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 700,
        costUsd: 7,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    // The breakdown names the same span the plot covers: its first recorded
    // reading to now. A turn from before that span is not this card's.
    expect(entry?.tokens?.total).toBe(700);
    const windows = entry?.windows ?? [];
    expect(windows).toHaveLength(1);
    const intervals = windows[0]?.intervals ?? [];
    expect(intervals[0]?.startMs).toBe(at(180));
    // The one window covers the whole plotted span, so the window total and the
    // card total are the same number by construction.
    const windowTotal = intervals.reduce((total, interval) => total + interval.tokens.total, 0);
    expect(windowTotal).toBe(entry?.tokens?.total);
  });

  it("marks a partially priced total incomplete and keeps its unpriced tokens", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 500,
        costUsd: 5,
        unpricedTokens: 400,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    expect(entry?.tokens?.total).toBe(900);
    expect(entry?.tokens?.apiEquivalentCostUsd).toBe(5);
    expect(entry?.incomplete).toBe(true);
  });

  it("counts recorded tokens without a model identity as unpriced, never as a price", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    const snapshot = await build(db, {
      activity: async (query) => ({
        // One segment carries a step whose model id was never recorded.
        intervals: query.intervals.map((interval, index) => ({
          startMs: interval.startMs,
          endMs: interval.endMs,
          entries: [],
          incomplete: index === 1,
          unpricedTokens: 0,
          unknownTokens: 0,
          // The segment between the two plotted readings belongs to the card's
          // span; the one before the first reading does not.
          ...(index === 1 ? { unidentifiedTokens: 250, unidentifiedSteps: 1 } : {}),
        })),
        coverage: { complete: true, stale: false },
      }),
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    // The named token stack stays empty; the recorded tokens are counted beside
    // it because their kind was never recorded.
    expect(entry?.tokens?.total).toBe(0);
    expect((entry as { unidentifiedTokens?: number } | undefined)?.unidentifiedTokens).toBe(250);
    expect(entry?.tokens?.apiEquivalentCostUsd).toBeNull();
    expect(entry?.incomplete).toBe(true);
  });

  it("shows interval totals only for the rows their activity can be billed to", async () => {
    const db = await store();
    const vibeBudget = series("mistral:aaaaaa", "named:Vibe budget", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "Vibe budget" }),
    });
    const apiBudget = series("mistral:aaaaaa", "named:API budget", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "API budget" }),
    });
    record(db, at(0), [
      { series: vibeBudget, remaining: 80 },
      { series: apiBudget, remaining: 70 },
    ]);
    record(db, at(60), [
      { series: vibeBudget, remaining: 70 },
      { series: apiBudget, remaining: 60 },
    ]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "mistral",
        modelId: "mistral-large",
        tokenCount: 1200,
        costUsd: 12,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "mistral:aaaaaa");
    expect(entry?.state).toBe("recorded");
    const windows = entry?.windows ?? [];
    const totalsOf = (rowId: string) => {
      const window = windows.find((candidate) => candidate.rowId === rowId);
      return {
        tokens: window?.intervals.reduce((sum, interval) => sum + interval.tokens.total, 0),
        stepCount: window?.intervals.reduce((sum, interval) => sum + interval.stepCount, 0),
      };
    };
    // This era is before the owner's 2026-12-01 split, so OpenCode's Mistral
    // API activity still billed the Vibe subscription allowance.
    expect(totalsOf(vibeBudget.rowId)).toEqual({ tokens: 1200, stepCount: 1 });
    // The Studio row bills post-split activity only: this era is a measured
    // zero on it, never a copy of the card's total and never double counted.
    expect(totalsOf(apiBudget.rowId)).toEqual({ tokens: 0, stepCount: 0 });
    expect(entry?.tokens?.total).toBe(1200);
  });

  it("splits the Mistral rows where the billing cutoff falls inside the range", async () => {
    const db = await store();
    const base = MISTRAL_API_BILLING_CUTOFF_MS;
    const minute = (value: number): number => base + value * MINUTE;
    const vibeBudget = series("mistral:aaaaaa", "named:Vibe budget", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "Vibe budget" }),
    });
    const apiBudget = series("mistral:aaaaaa", "named:API budget", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "API budget" }),
    });
    record(db, minute(-120), [
      { series: vibeBudget, remaining: 80 },
      { series: apiBudget, remaining: 70 },
    ]);
    record(db, minute(120), [
      { series: vibeBudget, remaining: 70 },
      { series: apiBudget, remaining: 60 },
    ]);
    const reader = activityReader([
      {
        atMs: minute(-40),
        providerId: "vibe-agent",
        modelId: "devstral-medium",
        tokenCount: 100,
        costUsd: 1,
      },
      {
        atMs: minute(-30),
        providerId: "mistral",
        modelId: "mistral-large",
        tokenCount: 200,
        costUsd: 2,
      },
      {
        atMs: minute(10),
        providerId: "mistral",
        modelId: "mistral-small",
        tokenCount: 400,
        costUsd: 4,
      },
      {
        atMs: minute(30),
        providerId: "vibe-agent",
        modelId: "mistral-medium",
        tokenCount: 800,
        costUsd: 8,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read, now: () => minute(240) }).activity({
      range: "24h",
    });

    const entry = accountEntry(snapshot, "mistral:aaaaaa");
    const windows = entry?.windows ?? [];
    const windowOf = (rowId: string) => windows.find((candidate) => candidate.rowId === rowId);
    const totalsOf = (rowId: string) => {
      const window = windowOf(rowId);
      return {
        tokens: window?.intervals.reduce((sum, interval) => sum + interval.tokens.total, 0),
        stepCount: window?.intervals.reduce((sum, interval) => sum + interval.stepCount, 0),
      };
    };
    // Vibe through ACP always bills the allowance: its step before the cutoff
    // and its step after it both land there.
    expect(totalsOf(vibeBudget.rowId)).toEqual({ tokens: 1100, stepCount: 3 });
    // Only the post-cutoff API step bills the Studio row.
    expect(totalsOf(apiBudget.rowId)).toEqual({ tokens: 400, stepCount: 1 });
    // One recorded step feeds exactly one Mistral row, so the card total is the
    // sum of both rows and never a step counted twice.
    expect(entry?.tokens?.total).toBe(1500);
    expect(entry?.stepCount).toBe(4);

    // The one chart interval that straddles the cutoff is split for the rows
    // instead of being claimed whole by whichever period it starts in: the
    // Vibe row keeps its own steps on both sides, the Studio row the API step.
    const vibeIntervals = windowOf(vibeBudget.rowId)?.intervals ?? [];
    const apiIntervals = windowOf(apiBudget.rowId)?.intervals ?? [];
    const straddling = vibeIntervals.find(
      (interval) => interval.startMs < base && interval.endMs > base,
    );
    expect(straddling?.tokens.total).toBe(1100);
    expect(straddling?.stepCount).toBe(3);
    expect(apiIntervals[straddling?.index ?? -1]?.tokens.total).toBe(400);
    expect(apiIntervals[straddling?.index ?? -1]?.stepCount).toBe(1);
  });

  it("narrows a model-scoped row to the models that row bills", async () => {
    const db = await store();
    const fable = series("claude-agent:aaaaaa", "named:Fable weekly", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
      metricJson: JSON.stringify({ kind: "named", name: "Fable weekly" }),
    });
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
    });
    record(db, at(0), [
      { series: fable, remaining: 80 },
      { series: fiveHour, remaining: 70 },
    ]);
    record(db, at(60), [
      { series: fable, remaining: 70 },
      { series: fiveHour, remaining: 60 },
    ]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "claude-agent",
        modelId: "claude-fable-5",
        tokenCount: 100,
        costUsd: 1,
      },
      {
        atMs: at(30),
        providerId: "claude-agent",
        modelId: "claude-sonnet-4-5",
        tokenCount: 900,
        costUsd: 9,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const windows = accountEntry(snapshot, "claude-agent:aaaaaa")?.windows ?? [];
    const fableTotals = windows.find((window) => window.rowId === fable.rowId);
    const fiveHourTotals = windows.find((window) => window.rowId === fiveHour.rowId);
    // The Fable weekly row is model-scoped, so only its own models' tokens land
    // on it; the whole-provider 5h window keeps every model.
    expect(fableTotals?.intervals.some((interval) => interval.tokens.total === 100)).toBe(true);
    expect(fableTotals?.intervals.every((interval) => interval.tokens.total <= 100)).toBe(true);
    expect(fiveHourTotals?.intervals.some((interval) => interval.tokens.total === 1000)).toBe(true);
  });

  it("aligns interval totals with the chart's own intervals", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 300,
        costUsd: 3,
      },
    ]);
    const builder = build(db, { activity: reader.read });

    const chart = await builder.usage({ range: "24h" });
    const enrichment = await builder.activity({ range: "24h" });

    const chartWindow = chart.accounts[0]?.windows[0];
    const activityWindow = accountEntry(enrichment, "anthropic:aaaaaa")?.windows?.[0];
    expect(activityWindow?.intervals).toHaveLength(chartWindow?.intervals.length ?? 0);
    activityWindow?.intervals.forEach((interval, index) => {
      expect(interval.index).toBe(index);
      expect(interval.startMs).toBe(chartWindow?.intervals[index]?.startMs);
      expect(interval.endMs).toBe(chartWindow?.intervals[index]?.endMs);
    });
  });
});

describe("usage activity enrichment: billing pools", () => {
  const poolOf = (entry: ReturnType<typeof accountEntry>, rowId: string): number | undefined =>
    entry?.windows?.find((window) => window.rowId === rowId)?.pool;

  it("puts the windows of one subscription in one pool", async () => {
    const db = await store();
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
    });
    const weekly = series("claude-agent:aaaaaa", "window:week", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
      metricJson: JSON.stringify({ kind: "window", window: "week" }),
    });
    record(db, at(0), [
      { series: fiveHour, remaining: 80 },
      { series: weekly, remaining: 60 },
    ]);
    record(db, at(60), [
      { series: fiveHour, remaining: 70 },
      { series: weekly, remaining: 55 },
    ]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "claude-agent",
        modelId: "claude-sonnet-4-5",
        tokenCount: 900,
        costUsd: 9,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });
    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    // The five-hour and weekly limits draw on the same subscription allowance.
    expect(poolOf(entry, fiveHour.rowId)).toBeDefined();
    expect(poolOf(entry, weekly.rowId)).toBe(poolOf(entry, fiveHour.rowId));
  });

  it("keeps a model-scoped window in its broader window's pool", async () => {
    const db = await store();
    const weekly = series("claude-agent:aaaaaa", "window:week", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
      metricJson: JSON.stringify({ kind: "window", window: "week" }),
    });
    const fable = series("claude-agent:aaaaaa", "named:Fable weekly", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
      metricJson: JSON.stringify({ kind: "named", name: "Fable weekly" }),
    });
    record(db, at(0), [
      { series: weekly, remaining: 60 },
      { series: fable, remaining: 80 },
    ]);
    record(db, at(60), [
      { series: weekly, remaining: 55 },
      { series: fable, remaining: 70 },
    ]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "claude-agent",
        modelId: "claude-fable-5",
        tokenCount: 100,
        costUsd: 1,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });
    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    // Fable weekly is a subset of the weekly allowance, not another pool.
    expect(poolOf(entry, fable.rowId)).toBe(poolOf(entry, weekly.rowId));
  });

  it("keeps the Vibe allowance and the Studio budget apart", async () => {
    const db = await store();
    const vibe = series("mistral:aaaaaa", "named:Vibe budget", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "Vibe budget" }),
    });
    const studio = series("mistral:aaaaaa", "named:API budget", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "API budget" }),
    });
    record(db, at(0), [
      { series: vibe, remaining: 80 },
      { series: studio, remaining: 70 },
    ]);
    record(db, at(60), [
      { series: vibe, remaining: 70 },
      { series: studio, remaining: 60 },
    ]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "mistral",
        modelId: "mistral-large",
        tokenCount: 1200,
        costUsd: 12,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });
    const entry = accountEntry(snapshot, "mistral:aaaaaa");
    const vibePool = poolOf(entry, vibe.rowId);
    const studioPool = poolOf(entry, studio.rowId);
    expect(vibePool).toBeDefined();
    expect(studioPool).toBeDefined();
    expect(studioPool).not.toBe(vibePool);
  });

  it("keeps two model families apart when no window is broader", async () => {
    const db = await store();
    const gemini = series("google-agy:aaaaaa", "named:Gemini Models weekly", {
      providerId: "google-agy",
      providerLabel: "Antigravity",
      metricJson: JSON.stringify({ kind: "named", name: "Gemini Models weekly" }),
    });
    const claude = series("google-agy:aaaaaa", "named:Claude and GPT models weekly", {
      providerId: "google-agy",
      providerLabel: "Antigravity",
      metricJson: JSON.stringify({ kind: "named", name: "Claude and GPT models weekly" }),
    });
    record(db, at(0), [
      { series: gemini, remaining: 80 },
      { series: claude, remaining: 70 },
    ]);
    record(db, at(60), [
      { series: gemini, remaining: 70 },
      { series: claude, remaining: 60 },
    ]);
    const reader = activityReader([
      {
        atMs: at(30),
        providerId: "google-agy",
        modelId: "gemini-3-pro",
        tokenCount: 500,
        costUsd: 5,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });
    const entry = accountEntry(snapshot, "google-agy:aaaaaa");
    const geminiPool = poolOf(entry, gemini.rowId);
    const claudePool = poolOf(entry, claude.rowId);
    expect(geminiPool).toBeDefined();
    expect(claudePool).toBeDefined();
    expect(claudePool).not.toBe(geminiPool);
  });
});

describe("usage activity enrichment: recorded tokens per model", () => {
  it("lists the interval's models so their tokens add up to its own total", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([
      {
        atMs: at(20),
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
        tokenCount: 1000,
        costUsd: 1,
      },
      {
        atMs: at(40),
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
        tokenCount: 500,
        costUsd: 0.5,
      },
      {
        atMs: at(50),
        providerId: "anthropic",
        modelId: "claude-haiku-4-5",
        tokenCount: 300,
        costUsd: 0.1,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const interval = accountEntry(snapshot, "anthropic:aaaaaa")?.windows?.[0]?.intervals[0];
    expect(interval?.tokens.total).toBe(1800);
    // Two recorded steps of one model are one row; the heaviest model leads.
    expect(
      interval?.models?.map((model) => [model.modelId, model.tokens.total, model.stepCount]),
    ).toEqual([
      ["claude-sonnet-4-5", 1500, 2],
      ["claude-haiku-4-5", 300, 1],
    ]);
    // Recorded counts, not shares: the rows are the interval total, once.
    expect(interval?.models?.reduce((sum, model) => sum + model.tokens.total, 0)).toBe(
      interval?.tokens.total,
    );
    // One runtime route bills this row, so the model names its provider.
    expect(interval?.models?.map((model) => model.providerId)).toEqual(["anthropic", "anthropic"]);
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });

  it("counts a model once when one interval spans several elementary segments", async () => {
    const db = await store();
    const openai = { providerId: "openai", providerLabel: "OpenAI" };
    const early = series("openai:aaaaaa", "window:five_hour|quota:percent", openai);
    const late = series("openai:bbbbbb", "window:five_hour|quota:percent", openai);
    // The sibling's two runs land inside the early account's own interval, so
    // that interval is read from three elementary segments, not one.
    record(db, at(0), [{ series: early, remaining: 80, resetAtMs: at(400) }]);
    record(db, at(60), [{ series: late, remaining: 80, resetAtMs: at(500) }]);
    record(db, at(90), [{ series: late, remaining: 60, resetAtMs: at(500) }]);
    record(db, at(180), [{ series: early, remaining: 50, resetAtMs: at(400) }]);
    const reader = activityReader([
      { atMs: at(30), providerId: "openai", modelId: "gpt-5", tokenCount: 1000, costUsd: 1 },
      { atMs: at(75), providerId: "openai", modelId: "gpt-5-mini", tokenCount: 40, costUsd: 0.04 },
      { atMs: at(120), providerId: "openai", modelId: "gpt-5", tokenCount: 300, costUsd: 0.3 },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "current" });

    const windows = accountEntry(snapshot, "openai:aaaaaa")?.windows ?? [];
    expect(windows[0]?.intervals).toHaveLength(1);
    const interval = windows[0]?.intervals[0];
    expect(interval?.tokens.total).toBe(1340);
    expect(interval?.stepCount).toBe(3);
    // One row per model across all three segments: the two `gpt-5` steps are
    // summed, never counted once per segment.
    expect(
      interval?.models?.map((model) => [model.modelId, model.tokens.total, model.stepCount]),
    ).toEqual([
      ["gpt-5", 1300, 2],
      ["gpt-5-mini", 40, 1],
    ]);
    // The sibling card still shows only the step inside its own interval.
    expect(accountEntry(snapshot, "openai:bbbbbb")?.windows?.[0]?.intervals[0]?.models).toEqual([
      expect.objectContaining({ modelId: "gpt-5-mini", stepCount: 1 }),
    ]);
  });

  it("leaves a model that recorded no tokens off the rows", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([
      { atMs: at(20), providerId: "anthropic", modelId: "claude-opus", tokenCount: 0, costUsd: 0 },
      {
        atMs: at(40),
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
        tokenCount: 700,
        costUsd: 7,
      },
    ]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const interval = accountEntry(snapshot, "anthropic:aaaaaa")?.windows?.[0]?.intervals[0];
    // The step is still a step, so the interval's count keeps it; only the
    // zero-token model is left out instead of printed as a `0 tokens` line.
    expect(interval?.stepCount).toBe(2);
    expect(interval?.models).toEqual([
      expect.objectContaining({ modelId: "claude-sonnet-4-5", stepCount: 1 }),
    ]);
    expect(interval?.models?.reduce((sum, model) => sum + model.tokens.total, 0)).toBe(
      interval?.tokens.total,
    );
  });

  it("keeps tokens without a model identity out of the rows", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    const snapshot = await build(db, {
      activity: async (query) => ({
        intervals: query.intervals.map((interval) => ({
          startMs: interval.startMs,
          endMs: interval.endMs,
          entries: [
            {
              providerId: "anthropic",
              modelId: "claude-sonnet-4-5",
              tokens: costed(500, 5),
              stepCount: 1,
            },
          ],
          incomplete: true,
          unpricedTokens: 0,
          unknownTokens: 0,
          unidentifiedTokens: 250,
          unidentifiedSteps: 1,
        })),
        coverage: { complete: true, stale: false },
      }),
    }).activity({ range: "24h" });

    const interval = accountEntry(snapshot, "anthropic:aaaaaa")?.windows?.[0]?.intervals[0];
    // The named stack stays the model's own; the unnamed tokens are reported
    // beside it, so a row sum of the models never claims them.
    expect(interval?.tokens.total).toBe(500);
    expect(interval?.unidentifiedTokens).toBe(250);
    expect(interval?.models?.map((model) => model.tokens.total)).toEqual([500]);
  });
});

describe("usage activity enrichment: a window that ends in the future", () => {
  it("queries only up to the read time and keeps the chart's projected axis", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    // The epoch is still open: its scheduled reset is two hours after the read.
    record(db, at(0), [{ series: fiveHour, remaining: 80, resetAtMs: at(360) }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70, resetAtMs: at(360) }]);
    const reader = activityReader(
      [
        {
          atMs: at(30),
          providerId: "anthropic",
          modelId: "claude-sonnet",
          tokenCount: 600,
          costUsd: 6,
        },
      ],
      // The worker certifies only a span its index already reaches.
      { certifyUntilMs: NOW },
    );
    const builder = build(db, { activity: reader.read });

    const chart = await builder.usage({ range: "current" });
    const window = chart.accounts[0]?.windows[0];
    // The chart still projects the whole open window, future reset included.
    expect(window?.axis.endMs).toBe(at(360));
    expect(window?.intervals[0]).toMatchObject({ startMs: at(0), endMs: at(60) });

    const snapshot = await builder.activity({ range: "current" });
    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    // A future-ended window no longer suppresses the whole provider's activity.
    expect(entry?.state).toBe("recorded");
    expect(entry?.tokens?.total).toBe(600);
    // Interval totals stay keyed to the chart's interval ordinal and bounds.
    expect(entry?.windows?.[0]?.intervals[0]).toMatchObject({
      index: 0,
      startMs: at(0),
      endMs: at(60),
    });
    expect(entry?.windows?.[0]?.intervals[0]?.tokens.total).toBe(600);
    // Never a request the index cannot certify.
    expect(reader.calls).toHaveLength(1);
    expect(reader.calls[0]?.intervals.every((interval) => interval.endMs <= NOW)).toBe(true);
  });
});

describe("usage activity enrichment: each card's own time range", () => {
  it("totals each account over its own axis when one provider's current windows differ", async () => {
    const db = await store();
    const openai = { providerId: "openai", providerLabel: "OpenAI" };
    const early = series("openai:aaaaaa", "window:five_hour|quota:percent", openai);
    const late = series("openai:bbbbbb", "window:five_hour|quota:percent", openai);
    // Current axes: the early account covers 0..250 min, the late one 150..400.
    record(db, at(0), [{ series: early, remaining: 80, resetAtMs: at(250) }]);
    record(db, at(60), [{ series: early, remaining: 70, resetAtMs: at(250) }]);
    record(db, at(150), [{ series: late, remaining: 80, resetAtMs: at(400) }]);
    record(db, at(200), [{ series: late, remaining: 70, resetAtMs: at(400) }]);
    const reader = activityReader([
      // Only inside the early account's axis.
      { atMs: at(30), providerId: "openai", modelId: "gpt-5", tokenCount: 1000, costUsd: 1 },
      // Inside both axes.
      { atMs: at(170), providerId: "openai", modelId: "gpt-5", tokenCount: 300, costUsd: 0.3 },
    ]);
    const builder = build(db, { activity: reader.read });

    const chart = await builder.usage({ range: "current" });
    const axis = (key: string) =>
      chart.accounts.find((account) => account.accountKey === key)?.windows[0]?.axis;
    expect(axis("openai:aaaaaa")).toEqual({ startMs: at(0), endMs: at(250) });
    expect(axis("openai:bbbbbb")).toEqual({ startMs: at(150), endMs: at(400) });

    const snapshot = await builder.activity({ range: "current" });
    // Still one shared provider read.
    expect(reader.calls).toHaveLength(1);
    const earlyEntry = accountEntry(snapshot, "openai:aaaaaa");
    const lateEntry = accountEntry(snapshot, "openai:bbbbbb");
    expect(earlyEntry?.scope).toBe("provider");
    expect(lateEntry?.scope).toBe("provider");
    expect(earlyEntry?.tokens?.total).toBe(1300);
    expect(earlyEntry?.stepCount).toBe(2);
    // The step before the late account's axis began is not shown on its card.
    expect(lateEntry?.tokens?.total).toBe(300);
    expect(lateEntry?.tokens?.apiEquivalentCostUsd).toBeCloseTo(0.3);
    expect(lateEntry?.stepCount).toBe(1);
  });
});

describe("usage activity enrichment: a card whose span was never queried", () => {
  it("reports unavailable, never a recorded zero, beside a sibling with a certified read", async () => {
    const db = await store();
    const openai = { providerId: "openai", providerLabel: "OpenAI" };
    const expired = series("openai:aaaaaa", "window:five_hour|quota:percent", openai);
    const open = series("openai:bbbbbb", "window:five_hour|quota:percent", openai);
    // The first account's window resets exactly at the read time.
    record(db, at(0), [{ series: expired, remaining: 80, resetAtMs: NOW }]);
    record(db, at(60), [{ series: expired, remaining: 70, resetAtMs: NOW }]);
    record(db, at(150), [{ series: open, remaining: 80, resetAtMs: at(400) }]);
    record(db, at(200), [{ series: open, remaining: 70, resetAtMs: at(400) }]);
    const reader = activityReader([
      { atMs: at(170), providerId: "openai", modelId: "gpt-5", tokenCount: 300, costUsd: 0.3 },
    ]);
    const builder = build(db, { activity: reader.read });

    const chart = await builder.usage({ range: "current" });
    const expiredAxis = chart.accounts.find((account) => account.accountKey === "openai:aaaaaa")
      ?.windows[0]?.axis;
    const snapshot = await builder.activity({ range: "current" });

    // The successor window starts at the read time: nothing of it was queried.
    expect(expiredAxis).toEqual({ startMs: NOW, endMs: NOW });
    expect(accountEntry(snapshot, "openai:bbbbbb")?.tokens?.total).toBe(300);
    expect(accountEntry(snapshot, "openai:aaaaaa")?.state).toBe("unavailable");
    expect(accountEntry(snapshot, "openai:aaaaaa")?.tokens).toBeUndefined();
  });
});

describe("usage activity enrichment: missing is not zero", () => {
  it("reports unavailable when no worker read exists", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    const snapshot = await build(db).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    expect(entry?.state).toBe("unavailable");
    expect(entry?.tokens).toBeUndefined();
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });

  it("reports unavailable when the coverage is not certified", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const reader = activityReader([], { complete: false });

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    expect(accountEntry(snapshot, "anthropic:aaaaaa")?.state).toBe("unavailable");
  });

  it("shows what an uncertified read did record, without calling it a pricing gap", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const steps = [
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 600,
        costUsd: 0.6,
      },
    ];

    const snapshot = await build(db, {
      activity: activityReader(steps, { complete: false }).read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "anthropic:aaaaaa");
    expect(entry?.state).toBe("recorded");
    expect(entry?.tokens?.total).toBe(600);
    // A missing source is named as such, never printed as an unpriced total:
    // every answered token has a price.
    expect(entry?.incomplete).toBe(false);
    expect(entry?.unavailableHarnesses).toEqual(["opencode"]);
    expect(entry?.windows?.[0]?.intervals.every((interval) => !interval.incomplete)).toBe(true);
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });

  it("marks a card busy while a global sync that can still complete it runs", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const steps = [
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 600,
        costUsd: 0.6,
      },
    ];

    const running = await build(db, {
      activity: activityReader(steps, { complete: false, syncing: true }).read,
    }).activity({ range: "24h" });
    expect(accountEntry(running, "anthropic:aaaaaa")?.syncing).toBe(true);
    expect(isUsageActivitySnapshot(running)).toBe(true);

    // A certified answer is final even if a wider sync is still running.
    const certified = await build(db, {
      activity: activityReader(steps, { syncing: true }).read,
    }).activity({ range: "24h" });
    expect(accountEntry(certified, "anthropic:aaaaaa")?.syncing).toBeUndefined();

    // A failed sync is not running: the card names the missing source instead.
    const failed = await build(db, {
      activity: activityReader(steps, { complete: false }).read,
    }).activity({ range: "24h" });
    expect(accountEntry(failed, "anthropic:aaaaaa")?.syncing).toBeUndefined();
  });

  it("keeps the harness history when the worker read fails", async () => {
    const db = await store();
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour|quota:percent", {
      providerId: "claude-agent",
      providerLabel: "Claude Agent",
    });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const imported = activityReader(
      [{ atMs: at(30), providerId: "anthropic", modelId: "claude-opus-5-5", tokenCount: 900 }],
      { answerEveryProvider: true },
    );

    const snapshot = await build(db, {
      activity: async () => {
        throw new Error("worker gone");
      },
      importStatus: async () => [{ harness: "claude-code", enabled: true, status: "ok" }],
      importedActivity: async (query) => {
        const result = await imported.read(query);
        return {
          ...result,
          intervals: result.intervals.map((interval) => ({
            ...interval,
            entries: interval.entries.map((entry) => ({ ...entry, harness: "claude-code" })),
          })),
        };
      },
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    expect(entry?.state).toBe("recorded");
    expect(entry?.tokens?.total).toBe(900);
    expect(entry?.sources).toEqual(["claude-code"]);
    // The imported step carried no price at all, so the total is genuinely
    // incomplete; the missing OpenCode source is named separately.
    expect(entry?.incomplete).toBe(true);
    expect(entry?.unavailableHarnesses).toEqual(["opencode"]);
  });

  it("reports unavailable when the worker answer is misaligned or rejects", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);

    const misaligned = await build(db, {
      activity: async (query) => ({
        intervals: query.intervals.map((interval) => ({
          startMs: interval.startMs,
          endMs: interval.endMs + 1,
          entries: [],
          incomplete: false,
          unpricedTokens: 0,
          unknownTokens: 0,
        })),
        coverage: { complete: true, stale: false },
      }),
    }).activity({ range: "24h" });
    expect(accountEntry(misaligned, "anthropic:aaaaaa")?.state).toBe("unavailable");

    const rejected = await build(db, {
      activity: async () => {
        throw new Error("worker gone");
      },
    }).activity({ range: "24h" });
    expect(accountEntry(rejected, "anthropic:aaaaaa")?.state).toBe("unavailable");
  });

  it("reports not-recorded for a card no OpenCode runtime provider bills", async () => {
    const db = await store();
    const cliSeries = series("antigravity-cli:aaaaaa", "named:gemini-weekly|quota:percent", {
      providerId: "antigravity-cli",
      providerLabel: "Antigravity CLI",
    });
    record(db, at(0), [{ series: cliSeries, remaining: 80 }]);
    record(db, at(60), [{ series: cliSeries, remaining: 70 }]);
    const reader = activityReader([]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "antigravity-cli:aaaaaa");
    expect(entry?.state).toBe("not-recorded");
    // A card with no activity billing scope is never queried.
    expect(reader.calls).toEqual([]);
  });

  it("reports not-recorded for imported quota history", async () => {
    const db = await store();
    const imported = series("codex-import:session-1", "named:week|quota:percent", {
      providerId: "openai",
      providerLabel: "Codex",
      source: "codex-import",
    });
    record(db, at(0), [{ series: imported, remaining: 80 }]);
    record(db, at(60), [{ series: imported, remaining: 70 }]);
    const reader = activityReader([]);

    const snapshot = await build(db, { activity: reader.read }).activity({ range: "24h" });

    expect(accountEntry(snapshot, "codex-import:session-1")?.state).toBe("not-recorded");
    expect(reader.calls).toEqual([]);
  });

  it("keeps a harness its own section when no card of its quota provider exists", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const worker = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 1000,
        costUsd: 1,
      },
    ]);
    const importer = activityReader([
      {
        atMs: at(40),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 9000,
        costUsd: 9,
      },
    ]);

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: async () => [{ harness: "claude-code", enabled: true, status: "ok" }],
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    // The Claude Code harness bills the Claude Agent provider (`claude-agent`),
    // and no card of that provider exists, so no card may claim its tokens: the
    // local recorder's own total stays the card's, and the harness keeps the
    // standalone section the view renders for exactly this case.
    expect(accountEntry(snapshot, "anthropic:aaaaaa")?.tokens?.total).toBe(1000);
    expect(accountEntry(snapshot, "anthropic:aaaaaa")?.sources).toEqual(["opencode"]);
    expect(snapshot.importedActivity).toHaveLength(1);
    expect(snapshot.importedActivity[0]?.harness).toBe("claude-code");
    expect(snapshot.importedActivity[0]?.totals.total).toBe(9000);
    // The imported query never reaches the OpenCode worker ids.
    expect(importer.calls[0]?.providerIds).toEqual(["anthropic"]);
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });
});

describe("usage activity enrichment: imported harness activity in the intervals", () => {
  const CLAUDE = { providerId: "claude-agent", providerLabel: "Claude Agent" } as const;
  const OPENAI = { providerId: "openai", providerLabel: "OpenAI" } as const;
  const IMPORT = {
    providerId: "codex-import",
    providerLabel: "OpenAI Codex (imported)",
    source: "codex-import",
  } as const;
  const enabled = (harness: "claude-code" | "codex") => async () => [
    { harness, enabled: true, status: "ok" as const },
  ];

  it("adds the harness activity of the card's own provider to each interval", async () => {
    const db = await store();
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour|quota:percent", CLAUDE);
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    // OpenCode recorded a little Haiku; the owner's day ran through a Claude Code
    // harness as Opus, and the chart tooltip has to account for both.
    const worker = activityReader([
      {
        atMs: at(20),
        providerId: "claude-agent",
        modelId: "claude-haiku-4-5",
        tokenCount: 1000,
        costUsd: 0.1,
      },
    ]);
    const importer = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-opus-5-5",
        tokenCount: 1_200_000,
        costUsd: 0.4,
      },
    ]);

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: enabled("claude-code"),
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    expect(entry?.state).toBe("recorded");
    // The card total is the provider's whole picture: the local recorder's
    // 1,000 Haiku tokens and the harness's 1.2M Opus tokens are one number,
    // and the sources note names both recorders.
    expect(entry?.tokens?.total).toBe(1_201_000);
    expect(entry?.tokens.apiEquivalentCostUsd).toBeCloseTo(0.5);
    expect(entry?.stepCount).toBe(2);
    expect(entry?.sources).toEqual(["opencode", "claude-code"]);
    expect(entry?.unavailableHarnesses).toBeUndefined();
    // The breakdown is one model list for the provider: both sources' models,
    // heaviest first, merged by model identity.
    expect(entry?.models?.map((model) => [model.modelId, model.tokens.total])).toEqual([
      ["claude-opus-5-5", 1_200_000],
      ["claude-haiku-4-5", 1000],
    ]);
    const [interval] = entry?.windows?.[0]?.intervals ?? [];
    expect(interval?.tokens.total).toBe(1_201_000);
    expect(interval?.tokens.apiEquivalentCostUsd).toBeCloseTo(0.5);
    expect(interval?.stepCount).toBe(2);
    expect(interval?.incomplete).toBe(false);
    // Both observers' models, heaviest first, and the rows add up to the total.
    expect(
      interval?.models?.map((model) => [model.modelId, model.tokens.total, model.providerId]),
    ).toEqual([
      ["claude-opus-5-5", 1_200_000, "anthropic"],
      ["claude-haiku-4-5", 1000, "claude-agent"],
    ]);
    // The import is read over this card's own segments — the same ones the
    // worker answered — and only for the harness that bills it.
    expect(importer.calls.map((call) => call.intervals)).toContainEqual(worker.calls[0]?.intervals);
    expect(importer.calls.map((call) => call.providerIds)).toContainEqual(["anthropic"]);
  });

  /**
   * The owner's card listed `opus` and `claude-opus-5-5` as two models. They are
   * one model: OpenCode records the runtime alias, the transcript records the
   * full id, and the alias table the pricing resolver already uses is the only
   * list of those names. The model list applies it instead of growing a second
   * table.
   */
  it("merges a Claude runtime alias with its full model id into one row", async () => {
    const db = await store();
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour|quota:percent", CLAUDE);
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const worker = activityReader([
      {
        atMs: at(20),
        providerId: "claude-agent",
        modelId: "opus",
        tokenCount: 494_000,
        costUsd: 4,
      },
      {
        atMs: at(40),
        providerId: "claude-agent",
        modelId: "sonnet",
        tokenCount: 1000,
        costUsd: 0.1,
      },
    ]);
    const importer = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-opus-5-5",
        tokenCount: 500_000,
        costUsd: 5,
      },
    ]);

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: enabled("claude-code"),
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    // One row for the model, whichever recorder named it.
    expect(entry?.models?.map((model) => [model.modelId, model.tokens.total])).toEqual([
      ["claude-opus-5-5", 994_000],
      ["claude-sonnet-5-5", 1000],
    ]);
    const [interval] = entry?.windows?.[0]?.intervals ?? [];
    expect(interval?.models?.map((model) => model.modelId).sort()).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]);
    // Nothing was invented: the rows still add up to the card's own total.
    expect(entry?.models?.reduce((total, model) => total + model.tokens.total, 0)).toBe(
      entry?.tokens?.total,
    );
  });

  /**
   * Vibe Agent is an OpenCode ACP runtime: OpenCode records its turns itself and
   * no importer reads Vibe history, so the turns it billed to the Mistral card
   * are counted once. This pins that no harness is ever billed to that card,
   * which is what would make them two.
   */
  it("never merges an imported harness into a Vibe Agent card", async () => {
    const db = await store();
    const fiveHour = series("mistral:aaaaaa", "named:Vibe budget|budget:percent", {
      providerId: "mistral",
      providerLabel: "Mistral Vibe",
      metricJson: JSON.stringify({ kind: "named", name: "Vibe budget" }),
    });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    // The Mistral row is billed by the OpenCode routes `mistral` and
    // `vibe-agent`; the ACP turns the owner ran are the `vibe-agent` ones.
    const worker = activityReader([
      {
        atMs: at(20),
        providerId: "vibe-agent",
        modelId: "deepseek-v4-1-flash-1017",
        tokenCount: 27_000_000,
        costUsd: 27,
      },
    ]);
    // Both harnesses are enabled and answer; neither bills a Vibe Agent card.
    const importer = activityReader(
      [
        {
          atMs: at(30),
          providerId: "anthropic",
          modelId: "claude-opus-5-5",
          tokenCount: 900_000,
          costUsd: 9,
        },
        {
          atMs: at(40),
          providerId: "openai",
          modelId: "gpt-5.2-codex",
          tokenCount: 800_000,
          costUsd: 8,
        },
      ],
      { answerEveryProvider: true },
    );

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: async () => [
        { harness: "claude-code", enabled: true, status: "ok" },
        { harness: "codex", enabled: true, status: "ok" },
      ],
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "mistral:aaaaaa");
    // Exactly the local recorder's once-counted turn: no harness contributed.
    expect(entry?.tokens?.total).toBe(27_000_000);
    expect(entry?.stepCount).toBe(1);
    expect(entry?.sources).toEqual(["opencode"]);
    expect(entry?.models?.map((model) => model.modelId)).toEqual(["deepseek-v4-1-flash-1017"]);
    // The importer is asked only for the providers a harness prices (anthropic,
    // openai) and never for this card's routes, so no OpenCode-run turn can
    // enter it twice.
    for (const call of importer.calls) {
      expect(call.providerIds.some((id) => id === "vibe-agent" || id === "mistral")).toBe(false);
    }
    expect(Object.keys(USAGE_HARNESS_QUOTA_PROVIDER)).toEqual(["claude-code", "codex"]);
  });

  it("keeps the other harness's rows out of a card and totals a Codex-only window", async () => {
    const db = await store();
    const fiveHour = series("openai:aaaaaa", "window:five_hour|rate_limit:percent", {
      ...OPENAI,
      label: "5h",
    });
    // A Codex window the OpenAI provider never reports: one chart of its own
    // inside the same card, which still gets its Codex tokens per interval.
    const codexWindow = series(
      "codex-import:90eb33",
      "named:codex-152eb009ed2505d4|primary|43200",
      {
        ...IMPORT,
        label: "Codex limit 152eb0 (primary 43200m)",
        metricJson: JSON.stringify({ kind: "named", name: "codex-152eb009ed2505d4|primary|43200" }),
      },
    );
    record(db, at(0), [
      { series: fiveHour, remaining: 80 },
      { series: codexWindow, remaining: 40 },
    ]);
    record(db, at(180), [
      { series: fiveHour, remaining: 70 },
      { series: codexWindow, remaining: 30 },
    ]);
    const worker = activityReader([
      {
        atMs: at(20),
        providerId: "codex",
        modelId: "gpt-5.2-codex",
        tokenCount: 2000,
        costUsd: 0.2,
      },
    ]);
    // The importer answers every enabled harness at once, exactly like the store,
    // so a card has to drop the rows of the harness it does not bill.
    const importer = activityReader(
      [
        {
          atMs: at(30),
          providerId: "openai",
          modelId: "gpt-5.2-codex",
          tokenCount: 500_000,
          costUsd: 2,
        },
        {
          atMs: at(40),
          providerId: "anthropic",
          modelId: "claude-opus-5-5",
          tokenCount: 900_000,
          costUsd: 9,
        },
      ],
      { answerEveryProvider: true },
    );

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: enabled("codex"),
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "openai:aaaaaa");
    expect(entry?.windows?.map((window) => window.rowId)).toEqual([
      fiveHour.rowId,
      codexWindow.rowId,
    ]);
    // The card total merges the local recorder's 2,000 tokens with the harness's
    // 500,000 into one number for the provider.
    expect(entry?.tokens?.total).toBe(502_000);
    expect(entry?.sources).toEqual(["opencode", "codex"]);
    // One model recorded by both sources is one row that names no single
    // provider, and the Claude Code rows this card does not bill are gone.
    expect(
      entry?.models?.map((model) => [model.modelId, model.tokens.total, model.providerId]),
    ).toEqual([["gpt-5.2-codex", 502_000, undefined]]);
    for (const window of entry?.windows ?? []) {
      const [interval] = window.intervals;
      expect(interval?.tokens.total).toBe(502_000);
      expect(interval?.stepCount).toBe(2);
      // One model recorded by both sources stays one row, and the Claude Code
      // rows this card does not bill are gone entirely.
      expect(interval?.models?.map((model) => [model.modelId, model.tokens.total])).toEqual([
        ["gpt-5.2-codex", 502_000],
      ]);
    }
  });

  it("adds nothing when the harness that bills the card is switched off", async () => {
    const db = await store();
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour|quota:percent", CLAUDE);
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const worker = activityReader([
      {
        atMs: at(20),
        providerId: "claude-agent",
        modelId: "claude-haiku-4-5",
        tokenCount: 1000,
        costUsd: 0.1,
      },
    ]);
    const importer = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-opus-5-5",
        tokenCount: 1_200_000,
        costUsd: 0.4,
      },
    ]);

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: async () => [{ harness: "claude-code", enabled: false, status: "disabled" }],
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    expect(entry?.tokens?.total).toBe(1000);
    expect(entry?.sources).toEqual(["opencode"]);
    const [interval] = entry?.windows?.[0]?.intervals ?? [];
    expect(interval?.tokens.total).toBe(1000);
    expect(importer.calls).toEqual([]);
  });

  it("keeps the interval on OpenCode's numbers when the imported read fails", async () => {
    const db = await store();
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour|quota:percent", CLAUDE);
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const worker = activityReader([
      {
        atMs: at(20),
        providerId: "claude-agent",
        modelId: "claude-haiku-4-5",
        tokenCount: 1000,
        costUsd: 0.1,
      },
    ]);

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: enabled("claude-code"),
      importedActivity: async () => {
        throw new Error("importer gone");
      },
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    // Imported activity is additive: a failure never hides the local numbers,
    // and it never becomes a zero that looks like a measurement either. The
    // card keeps OpenCode's totals and names the harness it could not read.
    expect(entry?.state).toBe("recorded");
    expect(entry?.tokens?.total).toBe(1000);
    expect(entry?.sources).toEqual(["opencode"]);
    expect(entry?.unavailableHarnesses).toEqual(["claude-code"]);
    expect(entry?.models?.map((model) => [model.modelId, model.tokens.total])).toEqual([
      ["claude-haiku-4-5", 1000],
    ]);
    expect(entry?.windows?.[0]?.intervals[0]?.tokens.total).toBe(1000);
  });

  it("gives a card with no OpenCode route the activity its harness recorded", async () => {
    const db = await store();
    const fiveHour = series("codex-import:90eb33", "window:five_hour", {
      ...IMPORT,
      label: "5h",
    });
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const importer = activityReader([
      {
        atMs: at(30),
        providerId: "openai",
        modelId: "gpt-5.2-codex",
        tokenCount: 500_000,
        costUsd: 2,
      },
    ]);

    const snapshot = await build(db, {
      // No worker at all: the card is imported history presented as OpenAI's.
      importStatus: enabled("codex"),
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "codex-import:90eb33");
    expect(entry?.state).toBe("recorded");
    expect(entry?.providerId).toBe("openai");
    // The card has no OpenCode route, so its recorded total is the harness
    // activity of its own span — the OpenAI picture the import is part of.
    expect(entry?.tokens?.total).toBe(500_000);
    expect(entry?.sources).toEqual(["codex"]);
    expect(entry?.models?.map((model) => [model.modelId, model.tokens.total])).toEqual([
      ["gpt-5.2-codex", 500_000],
    ]);
    expect(entry?.windows?.[0]?.intervals[0]?.tokens.total).toBe(500_000);
    expect(entry?.scope).toBe("provider");
  });

  it("counts one harness step once across overlapping quota windows", async () => {
    const db = await store();
    // Two overlapping windows of one card: a step inside both must raise the
    // card's merged total once, never once per window that covers it.
    const fiveHour = series("claude-agent:aaaaaa", "window:five_hour|quota:percent", CLAUDE);
    const weekly = series("claude-agent:aaaaaa", "window:week|quota:percent", CLAUDE);
    record(db, at(0), [
      { series: fiveHour, remaining: 80 },
      { series: weekly, remaining: 60 },
    ]);
    record(db, at(60), [
      { series: fiveHour, remaining: 70 },
      { series: weekly, remaining: 50 },
    ]);
    const worker = activityReader([]);
    const importer = activityReader([
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-opus-5-5",
        tokenCount: 1_200_000,
        costUsd: 0.4,
      },
    ]);

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: enabled("claude-code"),
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    const entry = accountEntry(snapshot, "claude-agent:aaaaaa");
    expect(entry?.tokens?.total).toBe(1_200_000);
    expect(entry?.stepCount).toBe(1);
    expect(entry?.sources).toEqual(["claude-code"]);
  });

  it("gives every OpenAI card the Codex tokens of its own span", async () => {
    const db = await store();
    // Two OpenAI logins: neither card can prove the Codex history was its
    // account's, and the owner accepted that both show it for their span.
    const work = series("openai:aaaaaa", "window:five_hour|rate_limit:percent", {
      ...OPENAI,
      label: "5h",
    });
    const personal = series("openai:bbbbbb", "window:five_hour|rate_limit:percent", {
      ...OPENAI,
      label: "5h",
    });
    record(db, at(0), [
      { series: work, remaining: 80 },
      { series: personal, remaining: 80 },
    ]);
    record(db, at(60), [
      { series: work, remaining: 70 },
      { series: personal, remaining: 70 },
    ]);
    const worker = activityReader([]);
    const importer = activityReader([
      {
        atMs: at(30),
        providerId: "openai",
        modelId: "gpt-5.2-codex",
        tokenCount: 500_000,
        costUsd: 2,
      },
    ]);

    const snapshot = await build(db, {
      activity: worker.read,
      importStatus: enabled("codex"),
      importedActivity: importer.read,
    }).activity({ range: "24h" });

    // Both cards share one activity group, so one imported read answers their
    // shared segment set; the snapshot's own harness-section read is the only
    // other call, and each card's total counts the step once for its span.
    expect(importer.calls.filter((call) => call.intervals.length > 1)).toHaveLength(1);
    for (const key of ["openai:aaaaaa", "openai:bbbbbb"]) {
      const entry = accountEntry(snapshot, key);
      expect(entry?.state).toBe("recorded");
      expect(entry?.tokens?.total).toBe(500_000);
      expect(entry?.sources).toEqual(["codex"]);
      expect(entry?.models?.map((model) => [model.modelId, model.tokens.total])).toEqual([
        ["gpt-5.2-codex", 500_000],
      ]);
    }
  });
});

describe("usage activity enrichment: history availability", () => {
  it("answers an empty account list without inventing activity", async () => {
    const missing = join(root, "absent-usage-history.sqlite");
    const snapshot = await build(undefined, {
      activity: activityReader([]).read,
    }).activity({ range: "24h" });
    expect(existsSync(missing)).toBe(false);
    expect(snapshot.accounts).toEqual([]);
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
  });
});

/**
 * The owner's report: a cold open waited for the slow enrichment, and one card
 * could be blank while its sibling had numbers. Both are one state — a read that
 * cannot certify a card right now — so the last known numbers are kept and
 * served instead of an empty header.
 */
describe("usage activity enrichment: the last known snapshot", () => {
  it("keeps a card's last known numbers when this read cannot certify it", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const retention = createUsageActivityRetention({ path: join(root, "activity.json") });
    const steps = [
      { atMs: at(30), providerId: "anthropic", modelId: "claude-sonnet", tokenCount: 600 },
    ];

    const first = await build(db, { activity: activityReader(steps).read, retention }).activity({
      range: "24h",
    });
    expect(accountEntry(first, "anthropic:aaaaaa")?.tokens?.total).toBe(600);
    expect(accountEntry(first, "anthropic:aaaaaa")?.retainedAtMs).toBeUndefined();

    // The worker fails this read: this card cannot be certified, but its numbers
    // were recorded a moment ago and stay on screen instead of going blank.
    const failing = async (): Promise<never> => {
      throw new Error("worker unavailable");
    };
    const second = await build(db, { activity: failing, retention }).activity({ range: "24h" });

    const entry = accountEntry(second, "anthropic:aaaaaa");
    expect(entry?.state).toBe("recorded");
    expect(entry?.tokens?.total).toBe(600);
    expect(entry?.retainedAtMs).toBe(first.generatedAtMs);

    // A partial answer is no better than the certified one it would replace.
    const third = await build(db, {
      activity: activityReader([{ ...steps[0]!, tokenCount: 10 }], { complete: false }).read,
      retention,
    }).activity({ range: "24h" });
    expect(accountEntry(third, "anthropic:aaaaaa")?.tokens?.total).toBe(600);
    expect(accountEntry(third, "anthropic:aaaaaa")?.retainedAtMs).toBe(first.generatedAtMs);
  });

  /**
   * A retained card keeps its last known numbers, but "busy" follows the sync,
   * not the age of the numbers: a finished or failed sync stops the spinner.
   */
  it("ties a retained card's sync marker to the running sync, never to the file", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const path = join(root, "activity-syncing.json");
    const retention = createUsageActivityRetention({ path });
    const steps = [
      {
        atMs: at(30),
        providerId: "anthropic",
        modelId: "claude-sonnet",
        tokenCount: 600,
        costUsd: 0.6,
      },
    ];

    const first = await build(db, { activity: activityReader(steps).read, retention }).activity({
      range: "24h",
    });

    // A partial read while the global sync runs: numbers retained, busy.
    const running = await build(db, {
      activity: activityReader(steps, { complete: false, syncing: true }).read,
      retention,
    }).activity({ range: "24h" });
    const busy = accountEntry(running, "anthropic:aaaaaa");
    expect(busy?.retainedAtMs).toBe(first.generatedAtMs);
    expect(busy?.syncing).toBe(true);

    // The sync failed: the numbers stay last known, the sync marker does not.
    const failed = await build(db, {
      activity: activityReader(steps, { complete: false }).read,
      retention,
    }).activity({ range: "24h" });
    const settled = accountEntry(failed, "anthropic:aaaaaa");
    expect(settled?.retainedAtMs).toBe(first.generatedAtMs);
    expect(settled?.syncing).toBeUndefined();

    // The marker is a display state: the persisted file never keeps it.
    const persisted = createUsageActivityRetention({ path }).read("24h");
    expect(
      accountEntry(persisted ?? { accounts: [] }, "anthropic:aaaaaa")?.syncing,
    ).toBeUndefined();
  });

  /**
   * A week of polling is seventeen thousand elementary intervals on the owner's
   * history — over four megabytes — while the first paint needs one sum per
   * window. The persisted snapshot is that sum, so writing it on every
   * enrichment read stays cheap.
   */
  it("persists one total per window instead of every elementary interval", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    for (let minute = 0; minute <= 60; minute += 10) {
      record(db, at(minute), [{ series: fiveHour, remaining: 80 - minute / 10 }]);
    }
    const path = join(root, "activity.json");
    const steps = [
      { atMs: at(5), providerId: "anthropic", modelId: "claude-sonnet", tokenCount: 100 },
      { atMs: at(25), providerId: "anthropic", modelId: "claude-sonnet", tokenCount: 200 },
      { atMs: at(45), providerId: "anthropic", modelId: "claude-sonnet", tokenCount: 300 },
    ];
    const retention = createUsageActivityRetention({ path });

    const written = await build(db, {
      activity: activityReader(steps).read,
      retention,
    }).activity({ range: "24h" });
    const live = accountEntry(written, "anthropic:aaaaaa");
    expect(live?.windows?.[0]?.intervals.length ?? 0).toBeGreaterThan(1);

    const retained = createUsageActivityRetention({ path }).read("24h");
    const entry = accountEntry(retained ?? { accounts: [] }, "anthropic:aaaaaa");
    expect(entry?.windows?.[0]?.intervals).toHaveLength(1);
    // The pool is the window's identity, so the first paint groups as it did live.
    expect(entry?.windows?.[0]?.pool).toBeDefined();
    expect(entry?.windows?.[0]?.pool).toBe(live?.windows?.[0]?.pool);
    // The window's own total is what its header prints, so the sum is the one
    // number the retained snapshot has to keep.
    const interval = entry?.windows?.[0]?.intervals[0];
    expect(interval?.tokens.total).toBe(
      live?.windows?.[0]?.intervals.reduce((total, part) => total + part.tokens.total, 0),
    );
    expect(interval?.stepCount).toBe(3);
    // The card's own total is untouched: the breakdown still agrees with it.
    expect(entry?.tokens?.total).toBe(600);
  });

  it("keeps one persisted snapshot per range and ignores a file it cannot trust", async () => {
    const db = await store();
    const fiveHour = series("anthropic:aaaaaa", "window:five_hour|quota:percent");
    record(db, at(0), [{ series: fiveHour, remaining: 80 }]);
    record(db, at(60), [{ series: fiveHour, remaining: 70 }]);
    const path = join(root, "activity.json");
    const steps = [
      { atMs: at(30), providerId: "anthropic", modelId: "claude-sonnet", tokenCount: 600 },
    ];
    const retention = createUsageActivityRetention({ path });

    const written = await build(db, {
      activity: activityReader(steps).read,
      retention,
    }).activity({ range: "24h" });
    // The read resolves once the derived file is in place, so the next cold
    // open is served from it.
    expect(existsSync(path)).toBe(true);
    const reopened = createUsageActivityRetention({ path });
    expect(reopened.read("24h")?.accounts).toHaveLength(written.accounts.length);
    // Another range has nothing retained.
    expect(reopened.read("30d")).toBeUndefined();

    // A derived file is rebuildable: a payload that is not one is not served.
    await writeFile(path, "{ nonsense", "utf8");
    expect(createUsageActivityRetention({ path }).read("24h")).toBeUndefined();
    await retention.write(written);
  });
});

describe("usage activity enrichment: current hides windows the live plan no longer reports", () => {
  it("drops the hidden window's exclusive provider scope from the activity read", async () => {
    const db = await store();
    const base = MISTRAL_API_BILLING_CUTOFF_MS;
    const minute = (value: number): number => base + value * MINUTE;
    const vibeBudget = series("mistral:aaaaaa", "named:Vibe budget|budget:percent", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "Vibe budget" }),
    });
    const apiBudget = series("mistral:aaaaaa", "named:API budget|budget:percent", {
      providerId: "mistral",
      providerLabel: "Mistral",
      metricJson: JSON.stringify({ kind: "named", name: "API budget" }),
    });
    record(db, minute(-120), [
      { series: vibeBudget, remaining: 80 },
      { series: apiBudget, remaining: 70 },
    ]);
    record(db, minute(120), [
      { series: vibeBudget, remaining: 70 },
      { series: apiBudget, remaining: 60 },
    ]);
    // The live plan reports only the Studio API budget row: the Vibe row is no
    // longer available, and only it ever bills the `vibe-agent` route.
    const live = liveCard(
      "mistral:aaaaaa",
      "mistral",
      [
        cardRow("mistral:aaaaaa", "named:API budget|budget:percent", {
          kind: "named",
          name: "API budget",
        }),
      ],
      { providerLabel: "Mistral" },
    );

    const reader = activityReader([]);
    const current = await build(db, {
      activity: reader.read,
      now: () => minute(240),
      latestQuotaCards: () => [live],
    }).activity({ range: "current" });

    const asked = reader.calls.flatMap((call) => call.providerIds);
    expect(asked).toContain("mistral");
    expect(asked).not.toContain("vibe-agent");
    expect(
      accountEntry(current, "mistral:aaaaaa")
        ?.windows?.map((window) => window.rowId)
        .sort(),
    ).toEqual([apiBudget.rowId].sort());

    // A longer range keeps the whole history, so the same read asks for both.
    const wide = activityReader([]);
    await build(db, { activity: wide.read, now: () => minute(240) }).activity({ range: "24h" });
    expect(wide.calls.flatMap((call) => call.providerIds)).toContain("vibe-agent");
  });
});
