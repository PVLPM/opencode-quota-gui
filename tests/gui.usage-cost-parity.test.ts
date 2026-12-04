import { describe, expect, it, vi } from "vitest";

/**
 * Analytics and Usage must report the same money for the same OpenCode rows.
 *
 * They read one dataset through two implementations — the batch dataset
 * (`createUsageAnalytics`) and the incremental model (`createAnalyticsModel`)
 * whose grouped activity the Usage view totals — so a divergence is a real
 * defect, not a rounding difference. This locks the cost, the recorded-cost
 * provenance, the unpriced count and the upper-bound marker on both sides.
 *
 * The snapshot is synthetic so the upper-bound case is deterministic: a model
 * with no catalog cache-read rate charges prompt-cache hits at the input rate.
 */
vi.mock("../src/lib/modelsdev-pricing.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/modelsdev-pricing.js")>();
  const EXACT_PROVIDER = "parity-exact-labs";
  const FALLBACK_PROVIDER = "parity-fallback-labs";
  const FLAT_PROVIDER = "parity-flat-labs";
  const COSTS: Record<string, Record<string, number>> = {
    // Its own cache-read and cache-write rates: an exact price.
    "parity-exact-labs\u0000cached-1": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
    // No cache-read rate: cache hits are charged at the input rate.
    "parity-fallback-labs\u0000plain-1": { input: 2, output: 4 },
    // Known model without rates: only OpenCode's recorded cost can price it.
    "parity-flat-labs\u0000flat-1": {},
  };
  const key = (providerID: string, modelID: string) => `${providerID}\u0000${modelID}`;
  const known = new Set(Object.keys(COSTS));
  const priced = new Set(
    Object.entries(COSTS)
      .filter(([, rates]) => Object.keys(rates).length > 0)
      .map(([id]) => id),
  );
  const synthetic = new Set([EXACT_PROVIDER, FALLBACK_PROVIDER, FLAT_PROVIDER]);
  return {
    ...actual,
    hasProvider: (providerID: string) =>
      synthetic.has(providerID) || actual.hasProvider(providerID),
    isModelsDevProviderId: (providerID: string) =>
      synthetic.has(providerID) || actual.isModelsDevProviderId(providerID),
    hasModel: (providerID: string, modelID: string) =>
      known.has(key(providerID, modelID)) || actual.hasModel(providerID, modelID),
    hasCost: (providerID: string, modelID: string) =>
      priced.has(key(providerID, modelID)) || actual.hasCost(providerID, modelID),
    lookupCost: (providerID: string, modelID: string) => {
      const rates = COSTS[key(providerID, modelID)];
      return rates === undefined ? actual.lookupCost(providerID, modelID) : { ...rates };
    },
  };
});

import {
  addCostedTokens,
  type CostedTokens,
  emptyCostedTokens,
} from "../src/contracts/dashboard.js";
import { createUsageAnalytics, type UsageAnalyticsDataset } from "../src/gui/aggregation.js";
import { createAnalyticsModel } from "../src/gui/analytics-model.js";
import type {
  OpenCodeProjectInfo,
  OpenCodeRawAssistantRow,
  OpenCodeSessionInfo,
} from "../src/lib/opencode-storage.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const PROJECT_ID = "p1";
const SESSION_ID = "ses_parity";
const EXACT_ROW = { providerID: "parity-exact-labs", modelID: "cached-1" };
const FALLBACK_ROW = { providerID: "parity-fallback-labs", modelID: "plain-1" };
const FLAT_ROW = { providerID: "parity-flat-labs", modelID: "flat-1" };

function row(input: {
  messageID: string;
  completedAtMs: number;
  tokens: Partial<OpenCodeRawAssistantRow["tokens"]>;
  providerID?: string;
  modelID?: string;
  cost?: number;
}): OpenCodeRawAssistantRow {
  const result: OpenCodeRawAssistantRow = {
    sessionID: SESSION_ID,
    messageID: input.messageID,
    createdAtMs: input.completedAtMs - 1_000,
    completedAtMs: input.completedAtMs,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, ...input.tokens },
  };
  if (input.providerID !== undefined) result.providerID = input.providerID;
  if (input.modelID !== undefined) result.modelID = input.modelID;
  if (input.cost !== undefined) result.cost = input.cost;
  return result;
}

const SESSION: OpenCodeSessionInfo = {
  id: SESSION_ID,
  projectID: PROJECT_ID,
  title: "parity",
  time: { created: NOW - 10 * HOUR, updated: NOW - HOUR },
};

const PROJECT: OpenCodeProjectInfo = {
  id: PROJECT_ID,
  name: "parity",
  directories: [],
  worktrees: [],
};

function dataset(messages: OpenCodeRawAssistantRow[]): UsageAnalyticsDataset {
  return {
    sessions: { [SESSION_ID]: SESSION },
    projects: { [PROJECT_ID]: PROJECT },
    messages,
    compactions: [],
  };
}

/** The incremental model, primed with the same rows the batch dataset holds. */
function incremental(messages: OpenCodeRawAssistantRow[]) {
  const model = createAnalyticsModel();
  model.setMetadata({ [SESSION_ID]: SESSION }, { [PROJECT_ID]: PROJECT });
  model.apply(messages, []);
  return model;
}

/** The Usage view's own total: every grouped activity entry, added up. */
function usageTotal(
  model: ReturnType<typeof createAnalyticsModel>,
  providerIds: string[],
): CostedTokens {
  const result = model.activity({
    intervals: [{ startMs: NOW - 24 * HOUR, endMs: NOW }],
    providerIds,
  });
  const total = emptyCostedTokens();
  for (const entry of result.intervals[0]?.entries ?? []) addCostedTokens(total, entry.tokens);
  return total;
}

const ROWS = [
  // 1,000 × $3 + 4,000 × $0.30, per million: an exact $0.0042.
  row({
    messageID: "msg_exact",
    completedAtMs: NOW - 3 * HOUR,
    tokens: { input: 1_000, cacheRead: 4_000 },
    ...EXACT_ROW,
  }),
  // 2,000 × $2 + 8,000 × $2 (input-rate cache hits): $0.02, an upper bound.
  row({
    messageID: "msg_fallback",
    completedAtMs: NOW - 2 * HOUR,
    tokens: { input: 2_000, cacheRead: 8_000 },
    ...FALLBACK_ROW,
  }),
  // The snapshot knows the route but has no rates: OpenCode's own $0.35.
  row({
    messageID: "msg_recorded",
    completedAtMs: NOW - HOUR,
    tokens: { input: 5_000, output: 1_000 },
    cost: 0.35,
    ...FLAT_ROW,
  }),
];

const PROVIDER_IDS = [EXACT_ROW.providerID, FALLBACK_ROW.providerID, FLAT_ROW.providerID];

describe("Analytics and Usage cost parity", () => {
  it("gives the same cost, provenance and marker for the same OpenCode rows", () => {
    const batch = createUsageAnalytics(dataset(ROWS)).home("24h", NOW).usage.totals;
    const model = incremental(ROWS);
    const analytics = model.home("24h", NOW).usage.totals;
    const usage = usageTotal(model, PROVIDER_IDS);

    expect(batch.total).toBe(21_000);
    expect(analytics).toEqual(batch);
    expect(usage.total).toBe(analytics.total);
    expect(usage.apiEquivalentCostUsd).toBeCloseTo(analytics.apiEquivalentCostUsd as number, 10);
    // $0.0042 + $0.02 priced from the catalog, plus the recorded $0.35.
    expect(analytics.apiEquivalentCostUsd).toBeCloseTo(0.3742, 10);
    expect(analytics.recordedCostUsd).toBeCloseTo(0.35, 10);
    expect(analytics.recordedCostTokens).toBe(6_000);
    expect(analytics.unpricedTokens).toBe(0);
    expect(analytics.unknownTokens).toBe(0);
    expect(usage.recordedCostUsd).toBeCloseTo(0.35, 10);
    // The fallback model's cache hits are the reason, on both surfaces.
    expect(analytics.upperBound).toBe(true);
    expect(usage.upperBound).toBe(true);
  });

  it("leaves both totals exact when no row needed the input-rate fallback", () => {
    const exactOnly = [ROWS[0] as OpenCodeRawAssistantRow, ROWS[2] as OpenCodeRawAssistantRow];
    const batch = createUsageAnalytics(dataset(exactOnly)).home("24h", NOW).usage.totals;
    const model = incremental(exactOnly);
    const analytics = model.home("24h", NOW).usage.totals;
    const usage = usageTotal(model, PROVIDER_IDS);

    expect(analytics).toEqual(batch);
    expect(analytics.upperBound).toBeUndefined();
    expect(usage.upperBound).toBeUndefined();
    expect(usage.apiEquivalentCostUsd).toBeCloseTo(analytics.apiEquivalentCostUsd as number, 10);
  });
});
