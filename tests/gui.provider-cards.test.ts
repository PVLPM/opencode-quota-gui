/**
 * P3B — provider card mapping and read-source composition (design spec §6
 * R17–R20, plan P3 step 1).
 *
 * Card mapping runs on synthetic `QuotaProviderResult` fixtures (no provider
 * queries, no database). Composition tests drive `createDashboardReadSource`
 * through its plain-callback DI seams with the real analytics factory.
 */
import { describe, expect, it } from "vitest";

import {
  type BankedResetAvailability,
  OPENAI_CREDITS_INFO,
  OPENAI_CREDITS_ROW_KEY,
  OPENAI_RESETS_INFO,
  OPENAI_RESETS_ROW_KEY,
} from "../src/contracts/openai-quota.js";
import { effectiveHiddenRowIds } from "../src/contracts/row-visibility.js";
import type { UsageAnalyticsDataset } from "../src/gui/aggregation.js";
import {
  buildCardId,
  buildProviderScopeCardId,
  hashQuotaCardIdentity,
  PROVIDER_SCOPE_IDENTITY_KEY,
  rowIdForEntry,
} from "../src/gui/identity.js";
import {
  buildProviderCards,
  type ProviderCardPreferences,
  quotaEntryIsHidden,
} from "../src/gui/provider-cards.js";
import { detectQuotaNotifications } from "../src/gui/quota-notification-detector.js";
import { createDashboardReadSource, DashboardSourceError } from "../src/gui/sources.js";
import type {
  AccountingPercentageBasis,
  AccountingResultType,
  AccountingWindow,
  FixedWindowProjectionEvidence,
  QuotaPercentEntry,
  QuotaProviderResult,
  QuotaToastEntry,
} from "../src/lib/entries.js";
import type { OpenCodeRawAssistantRow } from "../src/lib/opencode-storage.js";
import type { QuotaStatusLiveProbe } from "../src/lib/quota-render-data.js";
import {
  DEFAULT_CONFIG,
  DEFAULT_NATIVE_QUOTA_NOTIFICATION_POLICY,
  type QuotaToastConfig,
} from "../src/lib/types.js";
import { buildSessionHeaderView } from "../src/native/session-header-model.js";
import { visibleCards } from "../src/ui/view-model.js";

const NOW = Date.UTC(2026, 9, 18, 12, 0, 0); // 2026-10-18T12:00:00Z
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const SUMMARY: ProviderCardPreferences = { accountingDetail: "summary" };

const TEST_ACCOUNTING = {
  resultType: "quota" satisfies AccountingResultType,
  acquisitionMethod: "remote_api" as const,
  ownership: "maintained" as const,
  authority: "provider_reported" as const,
};

function futureIso(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function percentEntry(params: {
  sourceId?: string;
  name?: string;
  window?: AccountingWindow;
  percentRemaining?: number;
  resultType?: AccountingResultType;
  rowKey?: string;
  resetTimeIso?: string;
  fixedWindow?: FixedWindowProjectionEvidence;
  basis?: AccountingPercentageBasis;
  basisInBadge?: boolean;
  metricName?: string;
}): QuotaPercentEntry {
  const accounting: QuotaPercentEntry["accounting"] = {
    ...TEST_ACCOUNTING,
    resultType: params.resultType ?? "quota",
  };
  if (params.sourceId !== undefined) accounting.sourceId = params.sourceId;

  const entry: QuotaPercentEntry = {
    kind: "percent",
    name: params.name ?? "Weekly",
    percentRemaining: params.percentRemaining ?? 62.5,
    accounting,
    semantic: {
      metric:
        params.metricName === undefined
          ? { kind: "window", window: params.window ?? "week" }
          : { kind: "named", name: params.metricName },
      prominence: "primary",
    },
  };
  if (params.basisInBadge === true) entry.basisInBadge = true;
  if (params.rowKey !== undefined) entry.rowKey = params.rowKey;
  if (params.resetTimeIso !== undefined) entry.resetTimeIso = params.resetTimeIso;
  if (params.fixedWindow !== undefined) entry.fixedWindow = params.fixedWindow;
  if (params.basis !== undefined) entry.basis = params.basis;
  return entry;
}

function valueEntry(params: {
  sourceId?: string;
  name: string;
  label: string;
  rowKey: string;
  value: string;
  resultType: AccountingResultType;
  bankedResets?: BankedResetAvailability;
}): QuotaToastEntry {
  const accounting: QuotaToastEntry["accounting"] = {
    ...TEST_ACCOUNTING,
    resultType: params.resultType,
  };
  if (params.sourceId !== undefined) accounting.sourceId = params.sourceId;
  return {
    kind: "value",
    name: params.name,
    group: "OpenAI",
    label: params.label,
    rowKey: params.rowKey,
    value: params.value,
    accounting,
    ...(params.bankedResets !== undefined ? { bankedResets: params.bankedResets } : {}),
  } as QuotaToastEntry;
}

function result(overrides: Partial<QuotaProviderResult> = {}): QuotaProviderResult {
  return { attempted: true, entries: [], errors: [], ...overrides };
}

function probe(providerId: string, value: QuotaProviderResult): QuotaStatusLiveProbe {
  return { providerId, result: value };
}

function cardsFor(probes: readonly QuotaStatusLiveProbe[]): ReturnType<typeof buildProviderCards> {
  return buildProviderCards({ probes, preferences: SUMMARY, nowMs: NOW });
}

function baseConfig(overrides: Partial<QuotaToastConfig> = {}): QuotaToastConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    dashboard: { ...DEFAULT_CONFIG.dashboard, ...overrides.dashboard },
  };
}

const EMPTY_DATASET: UsageAnalyticsDataset = {
  sessions: {},
  projects: {},
  messages: [],
  compactions: [],
};

function messageRow(tokens: Partial<OpenCodeRawAssistantRow["tokens"]>): OpenCodeRawAssistantRow {
  return {
    sessionID: "ses_1",
    messageID: "msg_1",
    createdAtMs: NOW - 1_000,
    completedAtMs: NOW - 100,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, ...tokens },
  };
}

const DATASET: UsageAnalyticsDataset = {
  sessions: {
    ses_1: {
      id: "ses_1",
      title: "Alpha work",
      projectID: "p1",
      time: { created: NOW - 3 * HOUR_MS, updated: NOW - 1_800_000 },
    },
  },
  projects: { p1: { id: "p1", name: "Alpha", directories: [], worktrees: [] } },
  messages: [messageRow({ input: 10, output: 5 })],
  compactions: [],
};

interface HarnessOptions {
  config?: QuotaToastConfig;
  dataset?: UsageAnalyticsDataset;
  probes?: QuotaStatusLiveProbe[];
  nowMs?: number;
}

function createHarness(options: HarnessOptions = {}) {
  const config = options.config ?? baseConfig();
  const dataset = options.dataset ?? EMPTY_DATASET;
  const collectorCalls: Array<{ config: QuotaToastConfig; nowMs: number }> = [];
  const datasetCalls = { count: 0 };
  const source = createDashboardReadSource({
    client: {
      config: {
        providers: async () => ({ data: { providers: [] } }),
        get: async () => ({ data: {} }),
      },
    },
    workspaceRoot: "C:/synthetic-workspace",
    configDir: "C:/synthetic-config",
    now: () => options.nowMs ?? NOW,
    loadConfig: async () => config,
    loadDataset: async () => {
      datasetCalls.count += 1;
      return dataset;
    },
    collectProviderResults: async (input) => {
      collectorCalls.push(input);
      return options.probes ?? [];
    },
  });
  return { source, config, dataset, collectorCalls, datasetCalls };
}

describe("gui provider cards — account mapping", () => {
  it("preserves structured retry deadline and intentional-filter provenance", () => {
    const cards = buildProviderCards({
      probes: [
        probe(
          "anthropic",
          result({
            errors: [
              {
                label: "Filtered",
                message: "Skipped",
                kind: "intentional-filter",
                retryAtMs: NOW + 60_000,
                failureCategory: "provider_api",
              },
            ],
          }),
        ),
      ],
      preferences: SUMMARY,
      nowMs: NOW,
    });
    expect(cards[0]?.errors).toEqual([
      {
        label: "Filtered",
        message: "Skipped",
        kind: "intentional-filter",
        retryAtMs: NOW + 60_000,
        failureCategory: "provider_api",
      },
    ]);
  });
  it("projects Panel accounts in provider order, omitting failed and hidden cards but keeping healthy unmapped tokens", () => {
    const panelCards = buildProviderCards({
      probes: [
        probe(
          "deepseek",
          result({
            accounts: [
              { sourceId: "a", label: "A" },
              { sourceId: "b", label: "B" },
            ],
            entries: [
              percentEntry({
                sourceId: "a",
                name: "5h",
                window: "five_hour",
                rowKey: "window:five_hour",
              }),
              percentEntry({
                sourceId: "b",
                name: "5h",
                window: "five_hour",
                rowKey: "window:five_hour",
              }),
            ],
            errors: [{ sourceId: "b", label: "Error", message: "Failed" }],
          }),
        ),
        probe("openai", result({ entries: [percentEntry({ rowKey: "window:weekly" })] })),
      ],
      preferences: { ...SUMMARY, providerOrder: ["openai", "deepseek"] },
      nowMs: NOW,
    });
    expect(panelCards.map((card) => [card.providerId, card.accountLabel])).toEqual([
      ["openai", undefined],
      ["deepseek", "A"],
      ["deepseek", "B"],
    ]);
    const hiddenCards = [panelCards[0]!.cardId];
    const panel = visibleCards(panelCards, hiddenCards);
    const view = buildSessionHeaderView({
      snapshot: {
        generatedAtMs: NOW,
        stale: false,
        timeZone: "UTC",
        providers: { cards: panelCards, enabledProviders: "auto", polledAtMs: NOW },
      },
      hiddenCards,
      hiddenRows: [],
      preferences: { percentMode: "used", detailed: false, providerOrder: ["openai", "deepseek"] },
      nowMs: NOW,
    });
    expect(panel.map((card) => card.accountLabel)).toEqual(["A", "B"]);
    expect(view.cards.map((card) => card.cardId)).toEqual([panel[0]!.cardId]);
    expect(view.cards[0]?.rings).toEqual([]);
  });
  it("maps a sanitized plan separately without changing account, card, or row identity", () => {
    const mapped = (label: string, planLabel?: string) =>
      cardsFor([
        probe(
          "copilot",
          result({
            accounts: [{ sourceId: "raw-plan", label, planLabel }],
            entries: [percentEntry({ sourceId: "raw-plan" })],
          }),
        ),
      ])[0];
    const original = mapped("Personal");
    const planned = mapped("Personal", "  Plus\n\u001b[31m plan\u001b[0m  ");
    expect(planned?.planLabel).toBe("Plus plan");
    expect(planned?.accountLabel).toBe("Personal");
    expect(planned?.labelSource).toBe(original?.labelSource);
    const renamed = mapped("Work", "Enterprise");
    for (const card of [planned, renamed]) {
      expect(card?.cardId).toBe(original?.cardId);
      expect(card?.rows.map((row) => row.rowId)).toEqual(original?.rows.map((row) => row.rowId));
    }
    expect(original).not.toHaveProperty("planLabel");
    expect(mapped("Personal", " \n\u001b[0m ")).not.toHaveProperty("planLabel");
  });

  it("maps every discovered account to its own card with opaque ids and no aliases", () => {
    const cards = cardsFor([
      probe(
        "anthropic",
        result({
          accounts: [
            { sourceId: "raw-a", label: "Work" },
            { sourceId: "raw-b", label: "Personal", active: true },
          ],
          entries: [
            percentEntry({
              sourceId: "raw-a",
              name: "5h",
              window: "five_hour",
              percentRemaining: 80,
            }),
            percentEntry({
              sourceId: "raw-b",
              name: "5h",
              window: "five_hour",
              percentRemaining: 20,
            }),
          ],
          errors: [{ label: "Auth", message: "token refresh failed", sourceId: "raw-b" }],
        }),
      ),
    ]);

    expect(cards.map((card) => card.accountLabel)).toEqual(["Work", "Personal"]);
    expect(cards.map((card) => card.labelSource)).toEqual(["connection", "connection"]);
    expect(cards.map((card) => card.providerId)).toEqual(["anthropic", "anthropic"]);
    expect(cards.map((card) => card.providerLabel)).toEqual(["Anthropic", "Anthropic"]);
    expect(cards[0]?.rows.map((row) => row.percentRemaining)).toEqual([80]);
    expect(cards[1]?.rows.map((row) => row.percentRemaining)).toEqual([20]);
    expect(cards[0]?.errors).toEqual([]);
    expect(cards[1]?.errors).toEqual([
      { label: "Auth", message: "token refresh failed", retryable: undefined },
    ]);

    const serialized = JSON.stringify(cards);
    expect(serialized).not.toContain("raw-a");
    expect(serialized).not.toContain("raw-b");
    expect(new Set(cards.map((card) => card.cardId)).size).toBe(2);
  });

  it("keeps zero-entry accounts visible and attaches known failures by sourceId", () => {
    const cards = cardsFor([
      probe(
        "copilot",
        result({
          accounts: [{ sourceId: "raw-zero" }, { sourceId: "raw-ok", label: "Main" }],
          entries: [percentEntry({ sourceId: "raw-ok", window: "month", percentRemaining: 50 })],
          errors: [{ label: "Sync", message: "login expired", sourceId: "raw-zero" }],
        }),
      ),
    ]);

    expect(cards.map((card) => card.accountLabel)).toEqual(["Account 1", "Main"]);
    expect(cards.map((card) => card.labelSource)).toEqual(["account", "connection"]);
    expect(cards[0]?.rows).toEqual([]);
    expect(cards[0]?.errors.map((error) => error.label)).toEqual(["Sync"]);
    expect(cards[1]?.rows).toHaveLength(1);
    expect(cards[1]?.errors).toEqual([]);
  });

  it("renders a provider-level failure as one provider card and invents no account", () => {
    const cards = cardsFor([
      probe(
        "xai",
        result({
          attempted: false,
          errors: [{ label: "Network", message: "ECONNREFUSED" }],
        }),
      ),
    ]);

    expect(cards).toHaveLength(1);
    const [card] = cards;
    expect(card?.accountLabel).toBeUndefined();
    expect(card?.labelSource).toBe("provider");
    expect(card?.providerLabel).toBe("xAI");
    expect(card?.rows).toEqual([]);
    expect(card?.errors.map((error) => error.label)).toEqual(["Network"]);
  });

  it("adds a provider card beside account cards for unscoped content only", () => {
    const cards = cardsFor([
      probe(
        "openai",
        result({
          accounts: [{ sourceId: "raw-openai", label: "Plus" }],
          entries: [
            percentEntry({ sourceId: "raw-openai", window: "week" }),
            percentEntry({ sourceId: "raw-unknown", window: "month" }),
          ],
          errors: [{ label: "Provider", message: "upstream unavailable" }],
        }),
      ),
    ]);

    expect(cards.map((card) => card.accountLabel)).toEqual([undefined, "Plus"]);
    expect(cards.map((card) => card.labelSource)).toEqual(["provider", "connection"]);
    expect(cards[0]?.rows.map((row) => row.metric)).toEqual([{ kind: "window", window: "month" }]);
    expect(cards[0]?.errors.map((error) => error.label)).toEqual(["Provider"]);
    expect(cards[1]?.rows.map((row) => row.metric)).toEqual([{ kind: "window", window: "week" }]);
    expect(cards[1]?.errors).toEqual([]);
  });

  it("deduplicates duplicate row keys and duplicate account descriptors without duplicating ids", () => {
    const duplicateDescriptor = cardsFor([
      probe(
        "zai",
        result({
          accounts: [
            { sourceId: "raw-dup", label: "First" },
            { sourceId: "raw-dup", label: "Second" },
          ],
        }),
      ),
    ]);
    expect(duplicateDescriptor).toHaveLength(1);
    expect(duplicateDescriptor[0]?.accountLabel).toBe("First");

    const duplicateRows = cardsFor([
      probe(
        "zai",
        result({
          attempted: true,
          entries: [
            percentEntry({ name: "First row" }),
            percentEntry({ name: "Second row" }),
            percentEntry({ name: "Spend row", resultType: "spend" }),
          ],
        }),
      ),
    ]);
    const rows = duplicateRows[0]?.rows ?? [];
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.label)).toEqual(["Weekly quota", "Weekly spend"]);
    expect(new Set(rows.map((row) => row.rowId)).size).toBe(rows.length);
  });

  it("keeps card and row ids stable across account label renames and reordering", () => {
    const first = cardsFor([
      probe(
        "copilot",
        result({
          accounts: [
            { sourceId: "raw-one", label: "Alpha" },
            { sourceId: "raw-two", label: "Beta" },
          ],
          entries: [percentEntry({ sourceId: "raw-one", window: "week" })],
        }),
      ),
    ]);
    const originalCard = first.find((card) => card.accountLabel === "Alpha");
    const originalRow = originalCard?.rows[0];

    const second = cardsFor([
      probe(
        "copilot",
        result({
          accounts: [
            { sourceId: "raw-two", label: "Renamed Beta" },
            { sourceId: "raw-one", label: "Renamed Alpha" },
          ],
          entries: [percentEntry({ sourceId: "raw-one", window: "week" })],
        }),
      ),
    ]);
    expect(second.map((card) => card.accountLabel)).toEqual(["Renamed Beta", "Renamed Alpha"]);
    const renamedCard = second[1];
    expect(renamedCard).toBeDefined();
    expect(renamedCard?.cardId).toBe(originalCard?.cardId);
    expect(renamedCard?.rows[0]?.rowId).toBe(originalRow?.rowId);
  });

  it("maps all four entry kinds with typed numbers and existing labels", () => {
    const resetInTwoDays = futureIso(2 * DAY_MS);
    const resetInOneDay = futureIso(DAY_MS);
    const cards = cardsFor([
      probe(
        "kimi",
        result({
          accounts: [{ sourceId: "raw-k", label: "Kimi" }],
          entries: [
            percentEntry({
              sourceId: "raw-k",
              window: "five_hour",
              percentRemaining: 62.5,
              resetTimeIso: resetInTwoDays,
            }),
            {
              kind: "value",
              name: "Credits balance",
              value: "42 GB",
              accounting: { ...TEST_ACCOUNTING, resultType: "spend", sourceId: "raw-k" },
              rowKey: "named:credits",
              resetTimeIso: resetInOneDay,
            } satisfies QuotaToastEntry,
            {
              kind: "quantity",
              name: "Remaining credits",
              quantity: { decimal: "12.50", unit: { kind: "currency", code: "USD" } },
              accounting: { ...TEST_ACCOUNTING, resultType: "spend", sourceId: "raw-k" },
              semantic: {
                metric: { kind: "component", component: "remaining_credits" },
                prominence: "primary",
              },
            } satisfies QuotaToastEntry,
            {
              kind: "boolean",
              name: "Availability",
              value: true,
              accounting: { ...TEST_ACCOUNTING, resultType: "status", sourceId: "raw-k" },
              semantic: { metric: { kind: "named", name: "Status" }, prominence: "primary" },
            } satisfies QuotaToastEntry,
          ],
        }),
      ),
    ]);

    const rows = cards[0]?.rows ?? [];
    expect(rows).toHaveLength(4);

    const [percent, value, quantity, boolean] = rows;
    expect(percent?.kind).toBe("percent");
    expect(percent?.percentRemaining).toBe(62.5);
    expect(percent?.percentUsed).toBe(37.5);
    expect(percent?.resultType).toBe("quota");
    expect(percent?.metric).toEqual({ kind: "window", window: "five_hour" });
    expect(percent?.label).toBe("5h quota");
    expect(percent?.countdown).toBe("2d0h0m");
    expect(percent?.resetAtIso).toBe(resetInTwoDays);

    expect(value?.kind).toBe("value");
    expect(value?.value).toBe("42 GB");
    expect(value?.label).toBe("Credits balance");
    expect(value?.metric).toBeUndefined();
    expect(value?.countdown).toBe("1d0h0m");

    expect(quantity?.kind).toBe("quantity");
    expect(quantity?.quantity).toEqual({
      decimal: "12.50",
      unit: { kind: "currency", code: "USD" },
    });
    expect(quantity?.resultType).toBe("spend");
    expect(quantity?.metric).toEqual({ kind: "component", component: "remaining_credits" });
    expect(quantity?.value).toBeUndefined();

    expect(boolean?.kind).toBe("boolean");
    expect(boolean?.booleanValue).toBe(true);
    expect(boolean?.resultType).toBe("status");
    expect(boolean?.metric).toEqual({ kind: "named", name: "Status" });
  });

  it("computes percentUsed from percentRemaining without clamping provider values", () => {
    const cards = cardsFor([
      probe(
        "minimax",
        result({
          entries: [
            percentEntry({ window: "week", percentRemaining: -20.5 }),
            percentEntry({ window: "month", percentRemaining: 130 }),
          ],
        }),
      ),
    ]);
    const rows = cards[0]?.rows ?? [];
    expect(rows.map((row) => row.percentRemaining)).toEqual([-20.5, 130]);
    expect(rows.map((row) => row.percentUsed)).toEqual([120.5, -30]);
  });

  it("projects GUI runway from validated fixed-window evidence without a preference", () => {
    const endsAtIso = new Date(NOW + 12 * HOUR_MS).toISOString();
    const fixedWindow: FixedWindowProjectionEvidence = {
      kind: "fixed_window",
      startedAtIso: new Date(NOW - HOUR_MS).toISOString(),
      observedAtIso: new Date(NOW - 1_800_000).toISOString(),
      endsAtIso,
      fullReset: true,
    };
    const probes = [
      probe(
        "cursor",
        result({
          entries: [
            percentEntry({
              window: "month",
              percentRemaining: 50,
              resetTimeIso: endsAtIso,
              fixedWindow,
            }),
          ],
        }),
      ),
    ];

    const card = buildProviderCards({ probes, preferences: SUMMARY, nowMs: NOW })[0];
    expect(card?.rows[0]?.runway).toEqual({
      kind: "before_reset",
      projectedAtIso: new Date(NOW).toISOString(),
    });
  });

  it("adds detail rows only for accountingDetail detailed", () => {
    const basis: AccountingPercentageBasis = {
      used: {
        quantity: { decimal: "12", unit: { kind: "currency", code: "USD" } },
        authority: "provider_reported",
      },
      limit: {
        quantity: { decimal: "100", unit: { kind: "currency", code: "USD" } },
        authority: "provider_reported",
      },
    };
    const probes = [
      probe("anthropic", result({ entries: [percentEntry({ window: "month", basis })] })),
    ];

    const summary = buildProviderCards({ probes, preferences: SUMMARY, nowMs: NOW });
    expect(summary[0]?.rows[0]?.detailRows).toBeUndefined();

    const detailed = buildProviderCards({
      probes,
      preferences: { ...SUMMARY, accountingDetail: "detailed" },
      nowMs: NOW,
    });
    expect(detailed[0]?.rows[0]?.detailRows).toEqual([
      { label: "Used", value: "USD 12.00" },
      { label: "Limit", value: "USD 100.00" },
    ]);
  });

  /**
   * The badge detail lines are a row-data capability: a provider opts in with
   * `basisInBadge` and its amounts move into the value badge tooltip. Every
   * other provider keeps the standalone detail rows, unchanged.
   */
  it("moves an opted-in row's basis into badge details and leaves other providers alone", () => {
    const basis: AccountingPercentageBasis = {
      used: {
        quantity: { decimal: "12", unit: { kind: "currency", code: "USD" } },
        authority: "provider_reported",
      },
      limit: {
        quantity: { decimal: "100", unit: { kind: "currency", code: "USD" } },
        authority: "provider_reported",
      },
    };
    const preferences: ProviderCardPreferences = {
      ...SUMMARY,
      accountingDetail: "detailed",
    };
    const cards = buildProviderCards({
      probes: [
        probe("anthropic", result({ entries: [percentEntry({ window: "month", basis })] })),
        probe(
          "mistral",
          result({
            entries: [
              percentEntry({
                metricName: "Vibe budget",
                resultType: "budget",
                basis,
                basisInBadge: true,
              }),
            ],
          }),
        ),
      ],
      preferences,
      nowMs: NOW,
    });

    const plain = cards.find((card) => card.providerId === "anthropic")?.rows[0];
    expect(plain?.detailRows).toEqual([
      { label: "Used", value: "USD 12.00" },
      { label: "Limit", value: "USD 100.00" },
    ]);
    expect(plain?.badgeDetails).toBeUndefined();

    const optedIn = cards.find((card) => card.providerId === "mistral")?.rows[0];
    expect(optedIn?.badgeDetails).toEqual([
      { label: "Used", value: "USD 12.00" },
      { label: "Limit", value: "USD 100.00" },
    ]);
    expect(optedIn?.detailRows).toBeUndefined();
    // The row id stays the semantic metric, so the opt-in never touches identity.
    expect(optedIn?.label).toBe("Vibe");
    expect(optedIn?.rowId.endsWith("#named:Vibe budget|budget:percent")).toBe(true);
  });

  it("omits badge detail lines the provider did not report", () => {
    const basis: AccountingPercentageBasis = {
      limit: {
        quantity: { decimal: "100", unit: { kind: "currency", code: "USD" } },
        authority: "provider_reported",
      },
    };
    const card = buildProviderCards({
      probes: [
        probe(
          "mistral",
          result({
            entries: [
              percentEntry({
                metricName: "Vibe budget",
                resultType: "budget",
                basis,
                basisInBadge: true,
              }),
            ],
          }),
        ),
      ],
      preferences: { ...SUMMARY, accountingDetail: "detailed" },
      nowMs: NOW,
    })[0];

    expect(card?.rows[0]?.badgeDetails).toEqual([{ label: "Limit", value: "USD 100.00" }]);
  });

  it("keeps mapping when a provider quantity decimal is not canonical", () => {
    const cards = cardsFor([
      probe(
        "chutes",
        result({
          entries: [
            {
              kind: "quantity",
              name: "Chutes balance",
              quantity: { decimal: "1e3", unit: { kind: "count", unit: "credit" } },
              accounting: { ...TEST_ACCOUNTING, resultType: "balance" },
              semantic: {
                metric: { kind: "component", component: "current_balance" },
                prominence: "primary",
              },
            } satisfies QuotaToastEntry,
          ],
        }),
      ),
    ]);
    const row = cards[0]?.rows[0];
    expect(row?.kind).toBe("quantity");
    expect(row?.quantity?.decimal).toBe("1e3");
    expect(row?.label).toBe("Chutes balance");
    expect(row?.resultType).toBe("balance");
  });

  it("sanitizes control characters in labels and values", () => {
    const cards = cardsFor([
      probe(
        "glm",
        result({
          entries: [
            {
              kind: "percent",
              name: "We\u001B[31mekly\u0007",
              percentRemaining: 50,
              accounting: { ...TEST_ACCOUNTING },
              rowKey: "window:week",
            } satisfies QuotaToastEntry,
            {
              kind: "value",
              name: "Credits",
              value: "ok\u0000ay",
              accounting: { ...TEST_ACCOUNTING, resultType: "spend" },
              rowKey: "named:credits",
            } satisfies QuotaToastEntry,
          ],
        }),
      ),
    ]);
    const rows = cards[0]?.rows ?? [];
    expect(rows[0]?.label).toBe("Weekly");
    expect(rows[1]?.value).toBe("okay");
  });

  it("copies sanitized entry info onto the mapped row and omits absent info", () => {
    const cards = cardsFor([
      probe(
        "opencode",
        result({
          entries: [
            {
              kind: "quantity",
              name: "Monthly spend",
              info: "  Workspace\nmonthly spend\u001B[31m  ",
              quantity: { decimal: "11.8202", unit: { kind: "currency", code: "USD" } },
              accounting: { ...TEST_ACCOUNTING, resultType: "spend" },
              semantic: {
                metric: { kind: "window", window: "month" },
                prominence: "primary",
              },
            } satisfies QuotaToastEntry,
            percentEntry({ window: "week" }),
          ],
        }),
      ),
    ]);
    const rows = cards[0]?.rows ?? [];
    expect(rows[0]?.info).toBe("Workspace monthly spend");
    expect(rows[1]?.info).toBeUndefined();
  });

  it("removes a trailing colon from canonical GUI row labels", () => {
    const cards = cardsFor([
      probe(
        "kimi",
        result({
          entries: [
            {
              kind: "boolean",
              name: "Weekly quota:",
              value: true,
              accounting: { ...TEST_ACCOUNTING, resultType: "status" },
              semantic: {
                metric: { kind: "named", name: "Weekly quota:" },
                prominence: "primary",
              },
            } satisfies QuotaToastEntry,
          ],
        }),
      ),
    ]);
    expect(cards[0]?.rows[0]?.label).toBe("Weekly quota");
  });

  it("removes a trailing colon from fallback GUI row labels", () => {
    const cards = cardsFor([
      probe(
        "chutes",
        result({
          entries: [
            {
              kind: "quantity",
              name: "Chutes balance",
              label: "5h: ",
              quantity: { decimal: "1e3", unit: { kind: "count", unit: "credit" } },
              accounting: { ...TEST_ACCOUNTING, resultType: "balance" },
            } satisfies QuotaToastEntry,
          ],
        }),
      ),
    ]);
    expect(cards[0]?.rows[0]?.label).toBe("5h");
  });
});

describe("gui provider cards — provider order", () => {
  function cardsInOrder(
    probes: readonly QuotaStatusLiveProbe[],
    providerOrder?: readonly string[],
  ): ReturnType<typeof buildProviderCards> {
    const preferences: ProviderCardPreferences =
      providerOrder === undefined ? SUMMARY : { ...SUMMARY, providerOrder };
    return buildProviderCards({ probes, preferences, nowMs: NOW });
  }

  const threeProbes = [
    probe("alpha", result({ entries: [percentEntry({ window: "week" })] })),
    probe("beta", result({ entries: [percentEntry({ window: "month" })] })),
    probe("gamma", result({ entries: [percentEntry({ window: "five_hour" })] })),
  ];

  it("applies the saved provider order", () => {
    const cards = cardsInOrder(threeProbes, ["gamma", "alpha"]);
    expect(cards.map((card) => card.providerId)).toEqual(["gamma", "alpha", "beta"]);
  });

  it("keeps providers absent from the saved order stable at the end", () => {
    const probes = [
      probe("alpha", result({ entries: [percentEntry({ window: "week" })] })),
      probe("unknown-b", result({ entries: [percentEntry({ window: "week" })] })),
      probe("beta", result({ entries: [percentEntry({ window: "week" })] })),
      probe("unknown-a", result({ entries: [percentEntry({ window: "week" })] })),
    ];

    const cards = cardsInOrder(probes, ["beta"]);
    expect(cards.map((card) => card.providerId)).toEqual([
      "beta",
      "alpha",
      "unknown-b",
      "unknown-a",
    ]);
  });

  it("preserves probe order when no saved order exists", () => {
    expect(cardsInOrder(threeProbes).map((card) => card.providerId)).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    expect(cardsInOrder(threeProbes, []).map((card) => card.providerId)).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
  });

  it("keeps account cards grouped immediately after their provider-scope card", () => {
    const probes = [
      probe(
        "alpha",
        result({
          accounts: [{ sourceId: "raw-a1", label: "A1" }, { sourceId: "raw-a2" }],
          entries: [
            percentEntry({ window: "month" }),
            percentEntry({ sourceId: "raw-a1", window: "week" }),
          ],
        }),
      ),
      probe(
        "beta",
        result({
          accounts: [{ sourceId: "raw-b1", label: "B1" }],
          entries: [
            percentEntry({ window: "month" }),
            percentEntry({ sourceId: "raw-b1", window: "week" }),
          ],
        }),
      ),
    ];

    const cards = cardsInOrder(probes, ["beta", "alpha"]);
    expect(cards.map((card) => card.providerId)).toEqual([
      "beta",
      "beta",
      "alpha",
      "alpha",
      "alpha",
    ]);
    expect(cards.map((card) => card.labelSource)).toEqual([
      "provider",
      "connection",
      "provider",
      "connection",
      "account",
    ]);
    expect(cards.map((card) => card.accountLabel)).toEqual([
      undefined,
      "B1",
      undefined,
      "A1",
      "Account 2",
    ]);
  });
});

describe("gui provider cards — card order", () => {
  const goScope = buildProviderScopeCardId("opencode-go");
  const goA = buildCardId("opencode-go", "go-a");
  const goB = buildCardId("opencode-go", "go-b");
  const openAiA = buildCardId("openai", "openai-a");
  const syntheticA = buildCardId("synthetic-provider", "synthetic-a");

  const mixedProbes = [
    probe(
      "opencode-go",
      result({
        accounts: [
          { sourceId: "go-a", label: "Go A" },
          { sourceId: "go-b", label: "Go B" },
        ],
        entries: [
          percentEntry({ window: "month" }),
          percentEntry({ sourceId: "go-a", window: "week" }),
          percentEntry({ sourceId: "go-b", window: "five_hour" }),
        ],
      }),
    ),
    probe(
      "openai",
      result({
        accounts: [{ sourceId: "openai-a", label: "OpenAI A" }],
        entries: [percentEntry({ sourceId: "openai-a", window: "week" })],
      }),
    ),
    probe(
      "synthetic-provider",
      result({
        accounts: [{ sourceId: "synthetic-a", label: "Synthetic A" }],
        entries: [percentEntry({ sourceId: "synthetic-a", window: "month" })],
      }),
    ),
  ];

  function cardsWithOrder(
    probes: readonly QuotaStatusLiveProbe[],
    cardOrder?: readonly string[],
    providerOrder?: readonly string[],
  ): ReturnType<typeof buildProviderCards> {
    const preferences: ProviderCardPreferences = { accountingDetail: "summary" };
    if (cardOrder !== undefined) preferences.cardOrder = cardOrder;
    if (providerOrder !== undefined) preferences.providerOrder = providerOrder;
    return buildProviderCards({ probes, preferences, nowMs: NOW });
  }

  it("orders Go, OpenAI, and Go account cards independently and appends unseen cards", () => {
    const cards = cardsWithOrder(
      mixedProbes,
      [goB, openAiA, goA, buildCardId("opencode-go", "not-discovered"), goB],
      // Legacy provider order must not decide appended cards while cardOrder is non-empty.
      ["synthetic-provider", "opencode-go"],
    );

    expect(cards.map((card) => card.cardId)).toEqual([goB, openAiA, goA, goScope, syntheticA]);
    expect(cards.map((card) => card.accountLabel)).toEqual([
      "Go B",
      "OpenAI A",
      "Go A",
      undefined,
      "Synthetic A",
    ]);
    expect(cards.find((card) => card.cardId === goB)?.rows.map((row) => row.metric)).toEqual([
      { kind: "window", window: "five_hour" },
    ]);
  });

  it("appends new and unlisted cards in stable input order", () => {
    const probes = [
      probe("alpha", result({ entries: [percentEntry({ window: "week" })] })),
      probe("beta", result({ entries: [percentEntry({ window: "month" })] })),
      probe("gamma", result({ entries: [percentEntry({ window: "five_hour" })] })),
    ];

    const cards = cardsWithOrder(probes, [buildProviderScopeCardId("gamma")], ["beta", "alpha"]);

    expect(cards.map((card) => card.providerId)).toEqual(["gamma", "alpha", "beta"]);
  });

  it("keeps the legacy provider order when cardOrder is absent or empty", () => {
    for (const cardOrder of [undefined, []]) {
      const cards = cardsWithOrder(mixedProbes, cardOrder, ["synthetic-provider", "openai"]);
      expect(cards.map((card) => card.providerId)).toEqual([
        "synthetic-provider",
        "openai",
        "opencode-go",
        "opencode-go",
        "opencode-go",
      ]);
    }
  });

  it("carries authoritative provider-scope metadata for legacy hide detection", () => {
    const cards = cardsWithOrder(mixedProbes);

    for (const card of cards) {
      expect(card.providerScopeId).toBe(buildProviderScopeCardId(card.providerId));
      expect(card.providerScopeHash).toBe(
        hashQuotaCardIdentity(card.providerId, PROVIDER_SCOPE_IDENTITY_KEY),
      );
    }

    const goCards = cards.filter((card) => card.providerId === "opencode-go");
    expect(goCards.every((card) => card.providerScopeId === goScope)).toBe(true);
    expect(new Set(goCards.map((card) => card.providerScopeHash)).size).toBe(1);
    expect(cards.find((card) => card.cardId === goScope)?.providerScopeId).toBe(goScope);
    expect(cards.find((card) => card.cardId === syntheticA)?.providerScopeHash).toBe(
      hashQuotaCardIdentity("synthetic-provider", PROVIDER_SCOPE_IDENTITY_KEY),
    );
  });
});

describe("gui read source — composition", () => {
  it("keeps every window and card under singleWindow/onlyCurrentModel and hidden lists", async () => {
    const config = baseConfig({
      formatStyle: "singleWindow",
      onlyCurrentModel: true,
      dashboard: { ...DEFAULT_CONFIG.dashboard, hiddenCards: ["hidden"], hiddenRows: ["hidden"] },
    });
    const harness = createHarness({
      config,
      dataset: DATASET,
      probes: [
        probe(
          "anthropic",
          result({
            accounts: [{ sourceId: "raw-a", label: "Work" }],
            entries: [
              percentEntry({ sourceId: "raw-a", name: "5h", window: "five_hour" }),
              percentEntry({ sourceId: "raw-a", name: "Weekly", window: "week" }),
            ],
          }),
        ),
      ],
    });

    const home = await harness.source.home({ range: "7d" });

    expect(home.generatedAtMs).toBe(NOW);
    expect(home.range).toBe("7d");
    // Analytics never waits on quota: providers are empty here.
    expect(home.providers).toEqual({ cards: [], enabledProviders: [], polledAtMs: NOW });
    expect(home.usage.window.untilMs).toBe(NOW);
    expect(home.usage.totals.total).toBe(15);
    expect(home.usage.totals.apiEquivalentCostUsd).toBeNull();
    expect(home.projects.map((row) => row.projectId)).toEqual(["p1"]);
    expect(harness.collectorCalls).toHaveLength(0);
    expect(harness.datasetCalls.count).toBe(1);

    const snapshot = await harness.source.quota();
    expect(snapshot.generatedAtMs).toBe(NOW);
    expect(snapshot.stale).toBe(false);
    expect(snapshot.providers.polledAtMs).toBe(NOW);
    expect(snapshot.providers.enabledProviders).toBe(config.enabledProviders);
    expect(snapshot.providers.cards).toHaveLength(1);
    expect(snapshot.providers.cards[0]?.rows.map((row) => row.label)).toEqual([
      "5h quota",
      "Weekly quota",
    ]);

    expect(harness.collectorCalls).toHaveLength(1);
    expect(harness.collectorCalls[0]?.nowMs).toBe(NOW);
    expect(harness.collectorCalls[0]?.config).toBe(config);
    expect(harness.collectorCalls[0]?.providers.map((provider) => provider.id)).toContain(
      "anthropic",
    );
    expect(harness.datasetCalls.count).toBe(1);
  });

  it("delegates project and session reads and maps missing ids to controlled errors", async () => {
    const harness = createHarness({ dataset: DATASET });

    const project = await harness.source.project({ projectId: "p1", range: "7d" });
    expect(project.projectId).toBe("p1");
    expect(project.name).toBe("Alpha");
    expect(project.roots.map((root) => root.sessionId)).toEqual(["ses_1"]);

    const session = await harness.source.session({ sessionId: "ses_1" });
    expect(session.focusSessionId).toBe("ses_1");
    expect(session.nodes.map((node) => node.sessionId)).toEqual(["ses_1"]);

    await expect(harness.source.project({ projectId: "missing", range: "7d" })).rejects.toThrow(
      DashboardSourceError,
    );
    await expect(
      harness.source.project({ projectId: "missing", range: "7d" }),
    ).rejects.toMatchObject({ code: "project-not-found", message: "Project not found" });
    await expect(harness.source.session({ sessionId: "missing" })).rejects.toMatchObject({
      code: "session-not-found",
      message: "Session not found",
    });

    expect(harness.collectorCalls).toHaveLength(0);
  });

  it("keeps legacy dataset usage views consistent with zero-token exclusion", async () => {
    const harness = createHarness({
      dataset: {
        sessions: {
          ...DATASET.sessions,
          ses_zero: {
            id: "ses_zero",
            title: "Zero only",
            projectID: "p2",
            time: { created: NOW - 2 * HOUR_MS, updated: NOW - 1_000 },
          },
        },
        projects: {
          ...DATASET.projects,
          p2: { id: "p2", name: "Zero", directories: [], worktrees: [] },
        },
        messages: [
          ...DATASET.messages,
          {
            ...messageRow({}),
            sessionID: "ses_zero",
            messageID: "msg_zero",
            providerID: "zero-labs",
            modelID: "zero-1",
          },
        ],
        compactions: [],
      },
    });

    const home = await harness.source.home({ range: "lifetime" });
    expect(home.usage.totals.input).toBe(10);
    expect(home.usage.stepCount).toBe(1);
    expect(home.usage.sessionCount).toBe(1);
    // Zero-token metadata stays visible without entering usage rollups.
    const zeroProject = home.projects.find((entry) => entry.projectId === "p2");
    expect(zeroProject?.tokens.total).toBe(0);
    expect(zeroProject?.rootSessionCount).toBe(1);

    const project = await harness.source.project({ projectId: "p2", range: "lifetime" });
    expect(project.roots.map((root) => root.sessionId)).toEqual(["ses_zero"]);
    expect(project.totals.total).toBe(0);

    const session = await harness.source.session({ sessionId: "ses_zero" });
    expect(session.nodes.map((node) => node.sessionId)).toEqual(["ses_zero"]);
    expect(session.steps).toEqual([]);
    expect(session.ownSummary.stepCount).toBe(0);

    const groups = await harness.source.groups({ range: "lifetime", dimension: "model" });
    expect(groups.totals.input).toBe(10);
    expect(
      groups.rows.some(
        (entry) => entry.identity.kind === "known" && entry.identity.id === "zero-1",
      ),
    ).toBe(false);
  });

  it("keeps configured spend quantities separate from API-equivalent usage cost", async () => {
    const harness = createHarness({
      probes: [
        probe(
          "opencode-go",
          result({
            entries: [
              {
                kind: "quantity",
                name: "Remaining credits",
                quantity: { decimal: "12.50", unit: { kind: "currency", code: "USD" } },
                accounting: { ...TEST_ACCOUNTING, resultType: "spend" },
                semantic: {
                  metric: { kind: "component", component: "remaining_credits" },
                  prominence: "primary",
                },
              } satisfies QuotaToastEntry,
            ],
          }),
        ),
      ],
    });

    const home = await harness.source.home({ range: "lifetime" });
    expect(home.usage.totals.total).toBe(0);
    expect(home.usage.totals.apiEquivalentCostUsd).toBeNull();
    expect(home.providers.cards).toEqual([]);

    const snapshot = await harness.source.quota();
    const row = snapshot.providers.cards[0]?.rows[0];
    expect(row?.kind).toBe("quantity");
    expect(row?.resultType).toBe("spend");
    expect(row?.quantity?.decimal).toBe("12.50");
  });

  it("applies dashboard.providerOrder to quota cards without reordering rows", async () => {
    const config = baseConfig({
      dashboard: { ...DEFAULT_CONFIG.dashboard, providerOrder: ["gamma", "alpha"] },
    });
    const harness = createHarness({
      config,
      probes: [
        probe(
          "alpha",
          result({
            entries: [percentEntry({ window: "week" }), percentEntry({ window: "month" })],
          }),
        ),
        probe("beta", result({ entries: [percentEntry({ window: "week" })] })),
        probe(
          "gamma",
          result({
            entries: [percentEntry({ window: "five_hour" }), percentEntry({ window: "week" })],
          }),
        ),
      ],
    });

    const snapshot = await harness.source.quota();

    expect(snapshot.providers.cards.map((card) => card.providerId)).toEqual([
      "gamma",
      "alpha",
      "beta",
    ]);
    expect(snapshot.providers.cards.map((card) => card.rows.map((row) => row.metric))).toEqual([
      [
        { kind: "window", window: "five_hour" },
        { kind: "window", window: "week" },
      ],
      [
        { kind: "window", window: "week" },
        { kind: "window", window: "month" },
      ],
      [{ kind: "window", window: "week" }],
    ]);
  });

  it("applies dashboard.cardOrder across same-provider siblings ahead of providerOrder", async () => {
    const goA = buildCardId("opencode-go", "go-a");
    const goB = buildCardId("opencode-go", "go-b");
    const openAiA = buildCardId("openai", "openai-a");
    const config = baseConfig({
      dashboard: {
        ...DEFAULT_CONFIG.dashboard,
        cardOrder: [goB, openAiA],
        providerOrder: ["openai", "opencode-go"],
      },
    });
    const harness = createHarness({
      config,
      probes: [
        probe(
          "opencode-go",
          result({
            accounts: [
              { sourceId: "go-a", label: "Go A" },
              { sourceId: "go-b", label: "Go B" },
            ],
            entries: [
              percentEntry({ sourceId: "go-a", window: "week" }),
              percentEntry({ sourceId: "go-b", window: "five_hour" }),
            ],
          }),
        ),
        probe(
          "openai",
          result({
            accounts: [{ sourceId: "openai-a", label: "OpenAI A" }],
            entries: [percentEntry({ sourceId: "openai-a", window: "month" })],
          }),
        ),
      ],
    });

    const snapshot = await harness.source.quota();

    expect(snapshot.providers.cards.map((card) => card.cardId)).toEqual([goB, openAiA, goA]);
  });
});

describe("gui provider cards — OpenAI optional visibility rows", () => {
  it("seeds every declared optional visibility row independently of zero runtime data", () => {
    const cards = cardsFor([
      probe(
        "openai",
        result({
          accounts: [{ sourceId: "raw-openai-one", label: "Work" }],
          entries: [],
        }),
      ),
    ]);

    expect(cards).toHaveLength(1);
    expect(cards[0]?.rows).toEqual([]);
    expect(cards[0]?.visibilityRows?.map(({ label }) => label)).toEqual([
      "5h",
      "Weekly",
      "Monthly",
      "Code Review",
      "Resets",
      "Credits",
    ]);
    const serialized = JSON.stringify(cards[0]?.visibilityRows);
    expect(serialized).not.toContain("raw-openai-one");
  });

  it("uses the same stable row ids the positive runtime rows carry", () => {
    const cards = cardsFor([
      probe(
        "openai",
        result({
          accounts: [{ sourceId: "raw-openai-one", label: "Work" }],
          entries: [
            valueEntry({
              sourceId: "raw-openai-one",
              name: "Resets",
              label: "Resets:",
              rowKey: OPENAI_RESETS_ROW_KEY,
              value: "3 available",
              resultType: "status",
              bankedResets: { availableCount: 3, credits: [{ expiresAtIso: null }] },
            }),
            valueEntry({
              sourceId: "raw-openai-one",
              name: "Credits",
              label: "Credits:",
              rowKey: OPENAI_CREDITS_ROW_KEY,
              value: "12.34",
              resultType: "balance",
            }),
          ],
        }),
      ),
    ]);

    const card = cards[0]!;
    const resetsVisibility = card.visibilityRows?.find((row) => row.label === "Resets");
    const creditsVisibility = card.visibilityRows?.find((row) => row.label === "Credits");
    expect(card.rows.map((row) => row.rowId)).toEqual([
      resetsVisibility?.rowId,
      creditsVisibility?.rowId,
    ]);
    expect(card.rows[0]).toMatchObject({
      label: "Resets",
      kind: "value",
      resultType: "status",
      value: "3 available",
      bankedResets: { availableCount: 3, credits: [{ expiresAtIso: null }] },
    });
    expect(card.rows[0]).not.toHaveProperty("info");
    expect(card.rows[1]).toMatchObject({
      label: "Credits",
      kind: "value",
      resultType: "balance",
      value: "12.34",
    });
    expect(card.rows[1]).not.toHaveProperty("info");
    expect(resetsVisibility?.info).toBe(OPENAI_RESETS_INFO);
    expect(creditsVisibility?.info).toBe(OPENAI_CREDITS_INFO);
  });

  it("seeds only a Resets row for Claude Agent that matches its runtime row id, and none for anthropic", () => {
    const cards = cardsFor([
      probe(
        "claude-agent",
        result({
          accounts: [{ sourceId: "raw-claude", label: "Work" }],
          entries: [
            valueEntry({
              sourceId: "raw-claude",
              name: "Resets",
              label: "Resets:",
              rowKey: "claude-agent:resets",
              value: "1 available",
              resultType: "status",
              bankedResets: { availableCount: 1, credits: [{ expiresAtIso: null }] },
            }),
          ],
        }),
      ),
      probe("anthropic", result({ accounts: [{ sourceId: "raw-anthropic" }] })),
    ]);
    const claude = cards.find((card) => card.providerId === "claude-agent")!;
    expect(claude.visibilityRows?.map(({ label }) => label)).toEqual([
      "5h",
      "Weekly",
      "Monthly credits",
      "Fable",
      "Resets",
    ]);
    const claudeResets = claude.visibilityRows?.find((row) => row.label === "Resets");
    expect(claudeResets?.rowId).toBe(claude.rows[0]?.rowId);
    expect(JSON.stringify(claude.visibilityRows)).not.toContain("raw-claude");
    const anthropic = cards.find((card) => card.providerId === "anthropic");
    expect(anthropic?.visibilityRows?.map(({ label }) => label)).toEqual([
      "Requests",
      "Tokens",
      "Input tokens",
      "Output tokens",
    ]);
  });

  it("merges declared window eyes into the emitted rate-limit rows", () => {
    const card = cardsFor([
      probe(
        "openai",
        result({
          accounts: [{ sourceId: "raw-openai-one", label: "Work" }],
          entries: [
            percentEntry({
              sourceId: "raw-openai-one",
              window: "five_hour",
              resultType: "rate_limit",
            }),
            percentEntry({
              sourceId: "raw-openai-one",
              window: "week",
              resultType: "rate_limit",
            }),
          ],
        }),
      ),
    ])[0]!;

    const emitted = new Map(
      card.rows.map((row) => {
        const key = row.rowId.slice(row.rowId.indexOf("#") + 1);
        return [key.slice(0, key.lastIndexOf("|")), row.rowId];
      }),
    );
    const union = new Map(
      [...card.rows, ...(card.visibilityRows ?? [])].map((row) => [row.rowId, row]),
    );
    const fields = [...union.values()].map((row) => {
      const key = row.rowId.slice(row.rowId.indexOf("#") + 1);
      return key.slice(0, key.lastIndexOf("|"));
    });
    expect(new Set(fields).size).toBe(fields.length);
    expect(
      card.visibilityRows?.find((row) => row.rowId.includes("#window:five_hour|"))?.rowId,
    ).toBe(emitted.get("window:five_hour"));
    expect(card.visibilityRows?.find((row) => row.rowId.includes("#window:week|"))?.rowId).toBe(
      emitted.get("window:week"),
    );
  });

  it("keeps provider emission order when dashboard.rowOrder moves a row", () => {
    const probes = [
      probe(
        "openai",
        result({
          accounts: [{ sourceId: "raw-openai-one", label: "Work" }],
          entries: [
            percentEntry({
              sourceId: "raw-openai-one",
              window: "five_hour",
              resultType: "rate_limit",
            }),
            percentEntry({
              sourceId: "raw-openai-one",
              window: "week",
              resultType: "rate_limit",
            }),
            percentEntry({
              sourceId: "raw-openai-one",
              window: "month",
              resultType: "rate_limit",
            }),
            percentEntry({
              sourceId: "raw-openai-one",
              window: "code_review",
              resultType: "rate_limit",
            }),
          ],
        }),
      ),
    ];
    const base = cardsFor(probes)[0]!;
    const ids = base.rows.map((row) => row.rowId);
    const preferences: ProviderCardPreferences = {
      ...SUMMARY,
      rowOrder: { [base.cardId]: [ids[2]!, "card#missing-row", ids[0]!] },
    };
    const ordered = buildProviderCards({ probes, preferences, nowMs: NOW })[0]!;

    // The payload keeps emission order; display surfaces apply dashboard.rowOrder
    // themselves so a legacy aggregate hide cannot follow the dragged position.
    expect(ordered.rows.map((row) => row.rowId)).toEqual(ids);
  });

  it("resolves a legacy aggregate hide against provider order after a row reorder", () => {
    const probes = [
      probe(
        "openai",
        result({
          accounts: [{ sourceId: "raw-openai-one" }],
          entries: [
            percentEntry({ sourceId: "raw-openai-one", window: "five_hour", percentRemaining: 5 }),
            percentEntry({ sourceId: "raw-openai-one", window: "week", percentRemaining: 80 }),
          ],
        }),
      ),
    ];
    const base = cardsFor(probes)[0]!;
    const [fiveHour, weekly] = base.rows.map((row) => row.rowId);
    const card = buildProviderCards({
      probes,
      preferences: {
        ...SUMMARY,
        rowOrder: { [base.cardId]: base.rows.slice(1).map((row) => row.rowId) },
      },
      nowMs: NOW,
    })[0]!;

    expect(card.rows.map((row) => row.rowId)).toEqual([fiveHour, weekly]);
    const legacy = `${card.cardId}#aggregate|quota:percent`;
    expect(
      effectiveHiddenRowIds(
        card.rows.map((row) => row.rowId),
        [legacy],
      ),
    ).toEqual(new Set([fiveHour]));
    // Notification eligibility uses the same resolution: the hidden first-emitted
    // row never enters detector state, even though display order moved Weekly first.
    const detected = detectQuotaNotifications({
      cards: [card],
      hiddenRows: [legacy],
      nowMs: NOW,
      policy: DEFAULT_NATIVE_QUOTA_NOTIFICATION_POLICY,
    });
    expect(Object.keys(detected.state.rows)).toEqual([`${card.cardId}\u001f${weekly}`]);
  });

  it("keeps account-specific ids separate and adds no optional rows to other providers", () => {
    const cards = cardsFor([
      probe(
        "openai",
        result({
          accounts: [{ sourceId: "raw-one" }, { sourceId: "raw-two" }],
        }),
      ),
      probe(
        "anthropic",
        result({
          accounts: [{ sourceId: "raw-claude" }],
          entries: [percentEntry({ sourceId: "raw-claude" })],
        }),
      ),
    ]);

    const openaiCards = cards.filter((card) => card.providerId === "openai");
    expect(openaiCards).toHaveLength(2);
    expect(openaiCards[0]?.visibilityRows?.[0]?.rowId).not.toBe(
      openaiCards[1]?.visibilityRows?.[0]?.rowId,
    );
    const anthropicCard = cards.find((card) => card.providerId === "anthropic");
    expect(anthropicCard?.visibilityRows?.map(({ label }) => label)).toEqual([
      "Requests",
      "Tokens",
      "Input tokens",
      "Output tokens",
    ]);
    expect(
      anthropicCard?.visibilityRows?.some((row) => row.rowId === anthropicCard.rows[0]?.rowId),
    ).toBe(false);
  });

  it("matches exact hidden card and row ids for account and provider scopes", () => {
    const accounts = [{ sourceId: "acct-a" }, { sourceId: "acct-b" }];
    const entryA = percentEntry({ sourceId: "acct-a", window: "week" });
    const entryB = percentEntry({ sourceId: "acct-b", window: "week" });
    const unscoped = percentEntry({ window: "month" });
    const providerResult = result({ accounts, entries: [entryA, entryB, unscoped] });
    const cardA = buildCardId("openai", "acct-a");
    const scopeCard = buildProviderScopeCardId("openai");
    const base = { providerId: "openai", result: providerResult };

    expect(quotaEntryIsHidden({ ...base, entry: entryA })).toBe(false);
    expect(
      quotaEntryIsHidden({
        ...base,
        entry: entryA,
        hiddenRows: [rowIdForEntry(cardA, entryA)],
      }),
    ).toBe(true);
    expect(
      quotaEntryIsHidden({
        ...base,
        entry: entryB,
        hiddenRows: [rowIdForEntry(cardA, entryA)],
      }),
    ).toBe(false);
    expect(quotaEntryIsHidden({ ...base, entry: entryA, hiddenCards: [cardA] })).toBe(true);
    expect(quotaEntryIsHidden({ ...base, entry: entryA, hiddenCards: ["openai"] })).toBe(true);
    expect(
      quotaEntryIsHidden({
        ...base,
        entry: entryA,
        hiddenCards: [hashQuotaCardIdentity("openai", PROVIDER_SCOPE_IDENTITY_KEY)],
      }),
    ).toBe(true);
    expect(
      quotaEntryIsHidden({
        ...base,
        entry: unscoped,
        hiddenRows: [rowIdForEntry(scopeCard, unscoped)],
      }),
    ).toBe(true);
  });

  it("resolves a legacy aggregate hidden row id against the emitted rows", () => {
    const accounts = [{ sourceId: "acct-a" }];
    const fiveHour = percentEntry({ sourceId: "acct-a", window: "five_hour" });
    const weekly = percentEntry({ sourceId: "acct-a", window: "week" });
    const cardA = buildCardId("openai", "acct-a");
    const legacy = `${cardA}#aggregate|quota:percent`;
    const providerResult = result({ accounts, entries: [fiveHour, weekly] });
    const base = { providerId: "openai", result: providerResult };

    expect(quotaEntryIsHidden({ ...base, entry: fiveHour, hiddenRows: [legacy] })).toBe(true);
    expect(quotaEntryIsHidden({ ...base, entry: weekly, hiddenRows: [legacy] })).toBe(false);

    // The old hide followed the first row that was actually emitted.
    const weeklyOnly = {
      providerId: "openai",
      result: result({ accounts, entries: [weekly] }),
    };
    expect(quotaEntryIsHidden({ ...weeklyOnly, entry: weekly, hiddenRows: [legacy] })).toBe(true);
  });
});
