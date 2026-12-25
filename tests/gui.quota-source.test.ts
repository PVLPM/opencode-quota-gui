/**
 * Quota transport source: independent analytics/quota lifecycles, provider
 * selection, last-good preservation, cycle coalescing and stale fallback.
 *
 * Most seams are synthetic; the delayed OpenAI regression uses its real parser
 * and provider mapping with fake credentials and HTTP responses.
 */
import { describe, expect, it, vi } from "vitest";

import type { CostedTokens, HomeSnapshot } from "../src/contracts/dashboard.js";
import {
  CLAUDE_AGENT_RESETS_ROW_KEY,
  OPENAI_RESETS_ROW_KEY,
  OPENAI_RESETS_ROW_RESULT_TYPE,
} from "../src/contracts/openai-quota.js";
import { planRangeBuckets, rangeBucketUnit, rangeWindow } from "../src/contracts/ranges.js";
import { AnalyticsNotFoundError } from "../src/gui/aggregation.js";
import {
  buildCardId,
  buildProviderScopeCardId,
  hashQuotaCardIdentity,
  PROVIDER_SCOPE_IDENTITY_KEY,
} from "../src/gui/identity.js";
import { optionalValueRowId } from "../src/gui/provider-cards.js";
import {
  createQuotaNotificationObserver,
  type QuotaNotificationSettings,
} from "../src/gui/quota-notification-observer.js";
import { createSnapshotService } from "../src/gui/snapshot-service.js";
import {
  createDashboardReadSource,
  type DashboardAnalyticsService,
  type DashboardReadSourceOptions,
} from "../src/gui/sources.js";
import {
  QUOTA_FORCE_REFRESH,
  type QuotaPercentEntry,
  type QuotaProvider,
  type QuotaProviderResult,
  type QuotaToastEntry,
} from "../src/lib/entries.js";
import { bindCredentialSource } from "../src/lib/opencode-auth.js";
import { collectQuotaRenderData, type QuotaStatusLiveProbe } from "../src/lib/quota-render-data.js";
import {
  DEFAULT_CONFIG,
  type NativeQuotaNotificationPolicy,
  type QuotaToastConfig,
} from "../src/lib/types.js";
import { openaiProvider } from "../src/providers/openai.js";
import { createFakeIntegration } from "./helpers/fake-integration.js";

const NOW = Date.parse("2026-10-18T10:30:00.000Z");

const TEST_ACCOUNTING = {
  resultType: "quota",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
} as const;

function costed(total: number): CostedTokens {
  return {
    input: total,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    total,
    apiEquivalentCostUsd: null,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

function homeSnapshot(): HomeSnapshot {
  return {
    generatedAtMs: NOW,
    range: "7d",
    stale: false,
    providers: { cards: [], enabledProviders: [], polledAtMs: NOW },
    usage: {
      range: "7d",
      window: rangeWindow("7d", NOW),
      bucketUnit: rangeBucketUnit("7d"),
      timeZone: "UTC",
      buckets: planRangeBuckets("7d", NOW).map((bucket) => ({ ...bucket, tokens: costed(0) })),
      totals: costed(7),
      stepCount: 1,
      sessionCount: 1,
      stale: false,
    },
    projects: [],
  };
}

function percentEntry(
  percentRemaining: number,
  name = "Weekly",
  sourceId?: string,
): QuotaPercentEntry {
  const accounting: QuotaPercentEntry["accounting"] = { ...TEST_ACCOUNTING };
  if (sourceId !== undefined) accounting.sourceId = sourceId;
  return {
    kind: "percent",
    name,
    percentRemaining,
    accounting,
    semantic: { metric: { kind: "window", window: "week" }, prominence: "primary" },
  };
}

function result(overrides: Partial<QuotaProviderResult> = {}): QuotaProviderResult {
  return { attempted: true, entries: [], errors: [], ...overrides };
}

function probe(providerId: string, value: QuotaProviderResult): QuotaStatusLiveProbe {
  return { providerId, result: value, cacheScope: `test:${providerId}` };
}

function baseConfig(overrides: Partial<QuotaToastConfig> = {}): QuotaToastConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    dashboard: { ...DEFAULT_CONFIG.dashboard, ...overrides.dashboard },
  };
}

const CLIENT: DashboardReadSourceOptions["client"] = {
  config: {
    providers: async () => ({ data: { providers: [] } }),
    get: async () => ({ data: {} }),
  },
};

const NOTIFICATION_POLICY: NativeQuotaNotificationPolicy = {
  enabled: true,
  modelChangeToastEnabled: true,
  low: { enabled: true, thresholdRemainingPercent: 10 },
  exhausted: { enabled: true },
  reset: {
    enabled: true,
    windows: ["fiveHour", "hourly", "daily", "weekly", "monthly", "yearly"],
  },
  providerError: { enabled: true },
  duplicateCooldownMinutes: 30,
};

function sourceNotificationObserver() {
  const events: Array<{ kind: string }> = [];
  const settings: QuotaNotificationSettings = {
    policy: NOTIFICATION_POLICY,
    hiddenCards: [],
    hiddenRows: [],
    percentDisplayMode: "remaining",
  };
  const observer = createQuotaNotificationObserver({
    statePath: "C:/synthetic-quota-notification-state.json",
    now: () => NOW,
    loadSettings: async () => settings,
    writeState: async () => undefined,
  });
  observer.subscribe((event) => events.push(event));
  return { observer, events };
}

interface QuotaHarness {
  source: ReturnType<typeof createDashboardReadSource>;
  collectorCalls: Array<{ config: QuotaToastConfig; nowMs: number; providers: QuotaProvider[] }>;
  config: QuotaToastConfig;
}

function harness(
  options: {
    config?: QuotaToastConfig;
    collect?: (input: {
      config: QuotaToastConfig;
      nowMs: number;
      providers: QuotaProvider[];
    }) => Promise<QuotaStatusLiveProbe[]>;
    analytics?: DashboardAnalyticsService;
    createAnalyticsService?: () => DashboardAnalyticsService;
    now?: () => number;
  } = {},
): QuotaHarness {
  const config = options.config ?? baseConfig();
  const collectorCalls: QuotaHarness["collectorCalls"] = [];
  const source = createDashboardReadSource({
    client: CLIENT,
    workspaceRoot: "C:/synthetic-workspace",
    configDir: "C:/synthetic-config",
    now: options.now ?? (() => NOW),
    loadConfig: async () => config,
    collectProviderResults: async (input) => {
      collectorCalls.push(input);
      if (options.collect) return options.collect(input);
      return [probe("anthropic", result({ entries: [percentEntry(50)] }))];
    },
    ...(options.analytics ? { analyticsService: options.analytics } : {}),
    ...(options.createAnalyticsService
      ? { createAnalyticsService: options.createAnalyticsService }
      : {}),
  });
  return { source, collectorCalls, config };
}

describe("quota read source", () => {
  it("advances the poll time after each completed partial collection", async () => {
    let clock = NOW;
    let complete = false;
    const { source } = harness({
      now: () => clock,
      collect: async () => [
        probe(
          "anthropic",
          result({
            entries: [percentEntry(50)],
            errors: complete ? [] : [{ label: "Account", message: "unavailable" }],
          }),
        ),
      ],
    });
    const first = await source.quota();
    expect(first.stale).toBe(false);
    expect(first.providers.polledAtMs).toBe(NOW);
    clock += 60_000;
    const partial = await source.quota();
    expect(partial.stale).toBe(false);
    expect(partial.providers.polledAtMs).toBe(clock);
    complete = true;
    clock += 60_000;
    const recovered = await source.quota();
    expect(recovered.stale).toBe(false);
    expect(recovered.providers.polledAtMs).toBe(clock);
  });
  it("propagates an explicit snapshot retry to the provider fetch", async () => {
    const fetch = vi.fn().mockResolvedValue(result({ entries: [percentEntry(50)] }));
    const provider: QuotaProvider = {
      id: "refresh-integration",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: async () => true,
      fetch,
    };
    const config = baseConfig({ enabledProviders: [provider.id], minIntervalMs: 0 });
    const source = createDashboardReadSource({
      client: CLIENT,
      workspaceRoot: "C:/synthetic-workspace",
      configDir: "C:/synthetic-config",
      providers: [provider],
      loadConfig: async () => config,
    });
    const snapshots = createSnapshotService({ source });
    await snapshots.quota();
    config.minIntervalMs = 60_000;
    await snapshots.quota({ refresh: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    snapshots.close();
  });
  it("clears cached credentials once on a user-forced refresh, not on polls or probe bypasses", async () => {
    const auth = await import("../src/lib/opencode-auth.js");
    const notify = vi.spyOn(auth, "dropCredentialReadCaches");
    let key = "key-one";
    let reads = 0;
    const unbind = auth.bindCredentialSource({
      kind: "opencode-integration-api",
      async readRows() {
        reads += 1;
        return [
          {
            id: "go-cred",
            integrationId: "opencode-go",
            label: "default",
            active: true,
            value: { type: "key", key },
          },
        ];
      },
    });
    notify.mockClear();
    const seenKeys: string[] = [];
    const forceMarkers: boolean[] = [];
    const provider: QuotaProvider = {
      id: "refresh-integration",
      isAvailable: async () => true,
      async fetch(ctx) {
        forceMarkers.push(ctx.operationCache?.get(QUOTA_FORCE_REFRESH) === true);
        const cached = await auth.readAuthFileCached({
          maxAgeMs: 60_000,
          integrationIds: ["opencode-go"],
          methods: ["key"],
        });
        // SAFETY: the bound source above returns a key login for this id.
        const entry = cached?.["opencode-go"] as { key?: string } | undefined;
        seenKeys.push(entry?.key ?? "(none)");
        return result({ entries: [percentEntry(50)] });
      },
    };
    const config = baseConfig({ enabledProviders: [provider.id], minIntervalMs: 60_000 });
    const source = createDashboardReadSource({
      client: CLIENT,
      workspaceRoot: "C:/synthetic-workspace",
      configDir: "C:/synthetic-config",
      providers: [provider],
      loadConfig: async () => config,
    });
    try {
      await source.quota();
      key = "key-two";
      await source.quota();
      const probe = await collectQuotaRenderData({
        client: CLIENT,
        config,
        providers: [provider],
        workspaceRoot: "C:/synthetic-workspace",
        surfaceExplicitProviderIssues: false,
        bypassProviderCache: true,
      });
      expect(probe.providerResults).toHaveLength(1);
      expect(seenKeys).toEqual(["key-one", "key-one", "key-one"]);
      expect(forceMarkers).toEqual([false, false, false]);
      expect(reads).toBe(1);
      expect(notify).not.toHaveBeenCalled();

      const snapshots = createSnapshotService({ source });
      try {
        await snapshots.quota({ refresh: true });
      } finally {
        snapshots.close();
      }
      expect(seenKeys).toEqual(["key-one", "key-one", "key-one", "key-two"]);
      expect(forceMarkers).toEqual([false, false, false, true]);
      expect(reads).toBe(2);
      expect(notify).toHaveBeenCalledTimes(1);
    } finally {
      notify.mockRestore();
      unbind();
    }
  });
  it("joins a resolve still running when the user forces a refresh", async () => {
    const auth = await import("../src/lib/opencode-auth.js");
    const integration = createFakeIntegration([
      {
        integrationId: "openai",
        id: "cred-openai",
        label: "default",
        registered: true,
        method: "oauth",
        value: { type: "oauth", methodID: "device", access: "a", refresh: "r", expires: 10 },
      },
    ]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A second resolve would spend the same rotating refresh token twice.
    integration.connection.resolve.mockImplementation(async () => {
      await held;
      return { type: "oauth", access: "a" };
    });
    const unbind = auth.bindCredentialSource(
      // SAFETY: the fake implements the integration members the source calls.
      auth.createIntegrationCredentialSource(integration as never),
    );
    const provider: QuotaProvider = {
      id: "refresh-integration",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: async () => true,
      async fetch() {
        await auth.readCredentialRows(["openai"]);
        return result({ entries: [percentEntry(50)] });
      },
    };
    const config = baseConfig({ enabledProviders: [provider.id], minIntervalMs: 0 });
    const source = createDashboardReadSource({
      client: CLIENT,
      workspaceRoot: "C:/synthetic-workspace",
      configDir: "C:/synthetic-config",
      providers: [provider],
      loadConfig: async () => config,
    });
    try {
      const reading = auth.readCredentialRows(["openai"]);
      await vi.waitFor(() => expect(integration.connection.resolve).toHaveBeenCalledTimes(1));
      const forced = source.quota({ refresh: true });
      await vi.waitFor(() => expect(integration.connection.active).toHaveBeenCalledTimes(2));
      release();
      await Promise.all([reading, forced]);
      expect(integration.connection.resolve).toHaveBeenCalledTimes(1);
    } finally {
      release();
      unbind();
    }
  });
  it("does not substitute another account's last-good measurement", async () => {
    let cycle = 0;
    const { source } = harness({
      collect: async () =>
        ++cycle === 1
          ? [
              {
                ...probe("anthropic", result({ entries: [percentEntry(50)] })),
                cacheScope: "account-a",
              },
            ]
          : [
              {
                ...probe(
                  "anthropic",
                  result({ errors: [{ label: "Anthropic", message: "failed" }] }),
                ),
                cacheScope: "account-b",
              },
            ],
    });
    expect((await source.quota!()).providers.cards.some((card) => card.rows.length > 0)).toBe(true);
    const next = await source.quota!();
    expect(next.providers.cards.every((card) => card.rows.length === 0)).toBe(true);
    expect(next.stale).toBe(true);
  });
  it("timestamps a delayed OpenAI poll at completion while retaining generation time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let startBodyRead!: () => void;
    const bodyReadStarted = new Promise<void>((resolve) => {
      startBodyRead = resolve;
    });
    let resolveUsage!: (usage: unknown) => void;
    const usageResponse = new Promise<unknown>((resolve) => {
      resolveUsage = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/rate-limit-reset-credits")) {
          return { ok: true, json: async () => ({ available_count: 1 }) };
        }
        return {
          ok: true,
          json: () => {
            startBodyRead();
            return usageResponse;
          },
        };
      }) as unknown as typeof fetch,
    );
    const accountId = "openai-runway-test";
    const resetsRow = optionalValueRowId(
      buildCardId("openai", accountId),
      OPENAI_RESETS_ROW_KEY,
      OPENAI_RESETS_ROW_RESULT_TYPE,
    );
    const config = baseConfig({
      enabledProviders: ["openai"],
      dashboard: {
        ...DEFAULT_CONFIG.dashboard,
        hiddenRows: [resetsRow],
      },
    });
    const unbindCredentials = bindCredentialSource({
      kind: "opencode-integration-api",
      async readRows({ integrationIds }) {
        if (!integrationIds.includes("openai")) return [];
        return [
          {
            id: accountId,
            integrationId: "openai",
            label: "Primary",
            active: true,
            value: {
              type: "oauth",
              access: "a.b.c",
              expires: NOW + 24 * 60 * 60_000,
            },
          },
        ];
      },
    });

    try {
      const source = createDashboardReadSource({
        client: {
          config: {
            providers: async () => ({ data: { providers: [{ id: "openai" }] } }),
            get: async () => ({ data: {} }),
          },
        },
        workspaceRoot: "C:/synthetic-workspace",
        configDir: "C:/synthetic-config",
        timeZone: "UTC",
        now: () => Date.now(),
        loadConfig: async () => config,
        providers: [openaiProvider],
      });
      const snapshotPromise = source.quota();
      await bodyReadStarted;
      vi.setSystemTime(NOW + 2 * 60_000);
      resolveUsage({
        plan_type: "plus",
        rate_limit: {
          limit_reached: false,
          primary_window: {
            limit_window_seconds: 18_000,
            used_percent: 30,
            reset_at: Math.floor((NOW + 4 * 60 * 60_000) / 1000),
          },
        },
      });

      const snapshot = await snapshotPromise;
      expect(snapshot.generatedAtMs).toBe(NOW);
      expect(snapshot.providers.polledAtMs).toBe(NOW + 2 * 60_000);
      const card = snapshot.providers.cards.find(({ providerId }) => providerId === "openai");
      const row = card?.rows.find(({ kind }) => kind === "percent");
      expect(row?.runway?.kind).toBe("before_reset");
    } finally {
      unbindCredentials();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("queries every enabled provider even when a provider-level card is hidden and keeps its cards for the browser", async () => {
    const hiddenAccount = buildCardId("anthropic", "acct-1");
    const config = baseConfig({
      enabledProviders: ["anthropic", "copilot", "cursor"],
      dashboard: {
        ...DEFAULT_CONFIG.dashboard,
        // Account-level card ids must never remove the whole provider. No
        // hidden-card id filters the collected snapshot: the browser hides it.
        hiddenCards: [
          hiddenAccount,
          hashQuotaCardIdentity("copilot", PROVIDER_SCOPE_IDENTITY_KEY),
          "cursor",
          "unknown-hidden-card",
        ],
      },
    });
    const test = harness({
      config,
      collect: async ({ providers }) =>
        providers.map((provider) => probe(provider.id, result({ entries: [percentEntry(50)] }))),
    });
    const snapshot = await test.source.quota();

    expect(test.collectorCalls).toHaveLength(1);
    const selected = test.collectorCalls[0]?.providers.map((provider) => provider.id);
    expect(selected).toEqual(expect.arrayContaining(["anthropic", "copilot", "cursor"]));
    expect(selected).not.toContain("openai");

    const cardProviders = snapshot.providers.cards.map((card) => card.providerId);
    // Hidden cards remain in the collected snapshot; the browser applies visibility.
    expect(cardProviders).toEqual(expect.arrayContaining(["anthropic", "copilot", "cursor"]));
    // Unknown hidden ids are retained untouched and never affect polling.
    expect(config.dashboard.hiddenCards).toEqual([
      hiddenAccount,
      hashQuotaCardIdentity("copilot", PROVIDER_SCOPE_IDENTITY_KEY),
      "cursor",
      "unknown-hidden-card",
    ]);
  });

  it("attaches temporal rows for every capable provider, including undiscovered ones", async () => {
    const config = baseConfig({ enabledProviders: ["deepseek"] });
    const test = harness({
      config,
      collect: async ({ providers }) =>
        providers.map((provider) => probe(provider.id, result({ entries: [percentEntry(50)] }))),
    });
    const snapshot = await test.source.quota();
    const temporal = snapshot.temporal;
    expect(temporal).toBeDefined();
    expect(temporal?.providers.length).toBeGreaterThan(5);
    expect(
      temporal?.providers.find((provider) => provider.providerId === "deepseek"),
    ).toMatchObject({ discovered: true });
    expect(temporal?.providers.find((provider) => provider.providerId === "zai")).toMatchObject({
      discovered: false,
      source: { label: "Z.ai current credits-plan usage" },
    });
    expect(
      temporal?.providers.every(
        (provider) => provider.providerId === "deepseek" || provider.discovered === false,
      ),
    ).toBe(true);
  });

  it("polls a provider hidden by its provider-scope card id and keeps its cards", async () => {
    const config = baseConfig({
      enabledProviders: ["anthropic", "copilot"],
      dashboard: {
        ...DEFAULT_CONFIG.dashboard,
        hiddenCards: [buildProviderScopeCardId("copilot")],
      },
    });
    const test = harness({
      config,
      collect: async ({ providers }) =>
        providers.map((provider) => probe(provider.id, result({ entries: [percentEntry(50)] }))),
    });
    const snapshot = await test.source.quota();
    expect(test.collectorCalls[0]?.providers.map((provider) => provider.id)).toEqual(
      expect.arrayContaining(["anthropic", "copilot"]),
    );
    expect(snapshot.providers.cards.map((card) => card.providerId)).toEqual(
      expect.arrayContaining(["anthropic", "copilot"]),
    );
  });

  it("uses the current selected set on the next cycle after a settings change", async () => {
    const test = harness();
    test.config.enabledProviders = ["anthropic"];
    await test.source.quota();
    expect(test.collectorCalls[0]?.providers.map((provider) => provider.id)).toEqual(["anthropic"]);

    test.config.enabledProviders = ["copilot"];
    await test.source.quota();
    expect(test.collectorCalls[1]?.providers.map((provider) => provider.id)).toEqual(["copilot"]);
  });

  it("keeps last-good measurements and surfaces errors while advancing polledAt", async () => {
    let cycle = 0;
    let clock = NOW;
    const test = harness({
      now: () => clock,
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [probe("anthropic", result({ entries: [percentEntry(62.5)] }))];
        }
        if (cycle === 2) {
          return [
            probe(
              "anthropic",
              result({ errors: [{ label: "Sync", message: "temporary failure" }] }),
            ),
          ];
        }
        return [];
      },
    });

    const first = await test.source.quota();
    expect(first.stale).toBe(false);
    expect(first.providers.polledAtMs).toBe(NOW);
    expect(first.providers.cards[0]?.rows[0]?.percentRemaining).toBe(62.5);
    expect(first.providers.cards[0]?.errors).toEqual([]);

    // A provider without new measurements falls back to the last measurement
    // snapshot, keeps the current cycle's error, and cannot look fresh.
    clock = NOW + 60_000;
    const second = await test.source.quota();
    expect(second.stale).toBe(true);
    expect(second.providers.polledAtMs).toBe(clock);
    expect(second.providers.cards[0]?.rows[0]?.percentRemaining).toBe(62.5);
    expect(second.providers.cards[0]?.errors.map((error) => error.label)).toEqual(["Sync"]);

    // A missing provider has no current identity proof, so fail closed.
    clock = NOW + 120_000;
    const third = await test.source.quota();
    expect(third.stale).toBe(true);
    expect(third.providers.polledAtMs).toBe(clock);
    expect(third.providers.cards).toEqual([]);
  });

  it("treats account descriptors without entries as fallback, not as a measurement", async () => {
    let cycle = 0;
    let clock = NOW;
    const accounts = [{ sourceId: "acct-a" }, { sourceId: "acct-b" }];
    const test = harness({
      now: () => clock,
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [
            probe(
              "anthropic",
              result({
                accounts,
                entries: [percentEntry(70, "A", "acct-a"), percentEntry(40, "B", "acct-b")],
              }),
            ),
          ];
        }
        return [
          probe(
            "anthropic",
            result({
              accounts,
              entries: [],
              errors: [
                { label: "Account B", message: "temporarily unavailable", sourceId: "acct-b" },
              ],
            }),
          ),
        ];
      },
    });

    const first = await test.source.quota();
    expect(first.stale).toBe(false);
    expect(first.providers.cards.map((card) => card.rows.length)).toEqual([1, 1]);

    clock = NOW + 60_000;
    const second = await test.source.quota();
    expect(second.stale).toBe(true);
    expect(second.providers.polledAtMs).toBe(clock);
    // Both measurements survive; the fresh accounts descriptor did not replace
    // the measured account set.
    expect(second.providers.cards.map((card) => card.accountLabel)).toEqual([
      "Account 1",
      "Account 2",
    ]);
    expect(second.providers.cards.map((card) => card.rows[0]?.percentRemaining)).toEqual([70, 40]);
    const failed = second.providers.cards.find((card) => card.accountLabel === "Account 2");
    expect(failed?.errors.map((error) => error.label)).toEqual(["Account B"]);
    const healthy = second.providers.cards.find((card) => card.accountLabel === "Account 1");
    expect(healthy?.errors).toEqual([]);
  });

  it("keeps OpenCode Go last-good through a failure but clears it when entitlement is revoked", async () => {
    let cycle = 0;
    let clock = NOW;
    const account = { sourceId: "go-account", label: "Account 1", active: true };
    const test = harness({
      config: baseConfig({ enabledProviders: ["opencode-go"] }),
      now: () => clock,
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [
            probe(
              "opencode-go",
              result({
                entries: [percentEntry(63, "OpenCode Go 5h", "go-account")],
                accounts: [account],
                statusDetails: [{ key: "go_source", value: "console" }],
              }),
            ),
          ];
        }
        if (cycle === 2) {
          return [
            probe(
              "opencode-go",
              result({
                accounts: [account],
                errors: [
                  { label: "Account 1", message: "temporary failure", sourceId: "go-account" },
                ],
                statusDetails: [{ key: "go_source", value: "console" }],
              }),
            ),
          ];
        }
        return [
          probe(
            "opencode-go",
            result({
              attempted: false,
              accounts: [account],
              statusDetails: [{ key: "opencode_go_state", value: "not_subscribed" }],
            }),
          ),
        ];
      },
    });

    const first = await test.source.quota();
    expect(first.stale).toBe(false);
    expect(
      first.providers.cards.find((card) => card.providerId === "opencode-go")?.rows[0]
        ?.percentRemaining,
    ).toBe(63);

    // A real request failure still preserves the last good Go measurement.
    clock = NOW + 60_000;
    const second = await test.source.quota();
    expect(second.stale).toBe(true);
    expect(second.providers.polledAtMs).toBe(clock);
    const failed = second.providers.cards.find((card) => card.providerId === "opencode-go");
    expect(failed?.rows[0]?.percentRemaining).toBe(63);
    expect(failed?.errors.map((error) => error.label)).toEqual(["Account 1"]);

    // Revoked entitlement is a fresh current result, not a transient failure:
    // the old Go rows must not survive as a stale card.
    clock = NOW + 120_000;
    const third = await test.source.quota();
    expect(third.stale).toBe(false);
    expect(third.providers.polledAtMs).toBe(NOW + 120_000);
    const goCards = third.providers.cards.filter((card) => card.providerId === "opencode-go");
    expect(goCards.every((card) => card.rows.length === 0)).toBe(true);
    expect(
      third.providers.cards.flatMap((card) => card.rows.map((row) => row.percentRemaining)),
    ).not.toContain(63);
  });

  it("retains failed account measurements without staling a fresh account", async () => {
    let cycle = 0;
    let clock = NOW;
    const accounts = [{ sourceId: "acct-a" }, { sourceId: "acct-b" }];
    const test = harness({
      now: () => clock,
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [
            probe(
              "anthropic",
              result({
                accounts,
                entries: [percentEntry(70, "A", "acct-a"), percentEntry(40, "B", "acct-b")],
              }),
            ),
          ];
        }
        return [
          probe(
            "anthropic",
            result({
              accounts,
              entries: [percentEntry(55, "A", "acct-a")],
              errors: [{ label: "Account B", message: "unavailable", sourceId: "acct-b" }],
            }),
          ),
        ];
      },
    });

    await test.source.quota();
    clock = NOW + 60_000;
    const second = await test.source.quota();
    expect(second.stale).toBe(false);
    expect(second.providers.polledAtMs).toBe(clock);
    const accountA = second.providers.cards.find((card) => card.accountLabel === "Account 1");
    const accountB = second.providers.cards.find((card) => card.accountLabel === "Account 2");
    expect(accountA?.rows.map((row) => row.percentRemaining)).toEqual([55]);
    expect(accountA?.stale).toBeUndefined();
    expect(accountB?.rows.map((row) => row.percentRemaining)).toEqual([40]);
    expect(accountB?.stale).toBe(true);
    expect(accountB?.errors.map((error) => error.label)).toEqual(["Account B"]);
  });

  it("merges stored last-good rows missing from a transient partial failure key", async () => {
    let cycle = 0;
    const accounts = [{ sourceId: "acct-a" }, { sourceId: "acct-b" }];
    const windowRow = (
      window: "five_hour" | "week",
      percentRemaining: number,
      name: string,
      sourceId: string,
    ): QuotaPercentEntry => ({
      ...percentEntry(percentRemaining, name, sourceId),
      semantic: { metric: { kind: "window", window }, prominence: "primary" },
    });
    const test = harness({
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [
            probe(
              "anthropic",
              result({
                accounts,
                entries: [
                  windowRow("five_hour", 70, "A 5h", "acct-a"),
                  windowRow("five_hour", 40, "B 5h", "acct-b"),
                  windowRow("week", 30, "B Weekly", "acct-b"),
                ],
              }),
            ),
          ];
        }
        return [
          probe(
            "anthropic",
            result({
              accounts,
              entries: [
                windowRow("five_hour", 55, "A fresh", "acct-a"),
                windowRow("five_hour", 50, "B 5h", "acct-b"),
              ],
              errors: [
                {
                  label: "Account B",
                  message: "temporary failure",
                  sourceId: "acct-b",
                  failureCategory: "provider_api",
                },
              ],
            }),
          ),
        ];
      },
    });
    await test.source.quota();
    const next = await test.source.quota();
    const cardA = next.providers.cards.find((card) => card.accountLabel === "Account 1");
    const cardB = next.providers.cards.find((card) => card.accountLabel === "Account 2");
    expect(cardA?.rows.map((row) => row.percentRemaining)).toEqual([55]);
    // The current row wins its identity; the stored weekly row the partial result omitted survives.
    expect(cardB?.rows.map((row) => row.percentRemaining)).toEqual([50, 30]);
  });

  it("does not merge stored rows on a credential failure beside a transient one", async () => {
    let cycle = 0;
    const accounts = [{ sourceId: "acct-a" }, { sourceId: "acct-b" }];
    const windowRow = (
      window: "five_hour" | "week",
      percentRemaining: number,
      name: string,
      sourceId: string,
    ): QuotaPercentEntry => ({
      ...percentEntry(percentRemaining, name, sourceId),
      semantic: { metric: { kind: "window", window }, prominence: "primary" },
    });
    const test = harness({
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [
            probe(
              "anthropic",
              result({
                accounts,
                entries: [
                  windowRow("five_hour", 70, "A 5h", "acct-a"),
                  windowRow("five_hour", 40, "B 5h", "acct-b"),
                  windowRow("week", 30, "B Weekly", "acct-b"),
                ],
              }),
            ),
          ];
        }
        return [
          probe(
            "anthropic",
            result({
              accounts,
              entries: [
                windowRow("five_hour", 55, "A fresh", "acct-a"),
                windowRow("five_hour", 50, "B 5h", "acct-b"),
              ],
              errors: [
                {
                  label: "Account B",
                  message: "temporary failure",
                  sourceId: "acct-b",
                  failureCategory: "provider_api",
                },
                {
                  label: "Account B",
                  message: "HTTP 401",
                  sourceId: "acct-b",
                  failureCategory: "credentials",
                },
              ],
            }),
          ),
        ];
      },
    });
    await test.source.quota();
    const next = await test.source.quota();
    const cardB = next.providers.cards.find((card) => card.accountLabel === "Account 2");
    expect(cardB?.rows.map((row) => row.percentRemaining)).toEqual([50]);
  });

  it("purges stored last-good rows on a credential failure carrying a retry deadline and never revives them", async () => {
    let cycle = 0;
    const test = harness({
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [probe("claude-agent", result({ entries: [percentEntry(73, "Claude 5h")] }))];
        }
        if (cycle === 2) {
          return [
            probe(
              "claude-agent",
              result({
                errors: [
                  {
                    label: "Claude Agent",
                    message: "HTTP 401",
                    failureCategory: "credentials",
                    retryable: true,
                    retryAtMs: NOW + 60_000,
                  },
                ],
              }),
            ),
          ];
        }
        return [
          probe(
            "claude-agent",
            result({
              errors: [
                {
                  label: "Claude Agent",
                  message: "temporary failure",
                  failureCategory: "provider_api",
                },
              ],
            }),
          ),
        ];
      },
    });

    await test.source.quota();
    const rejected = await test.source.quota();
    const rejectedCard = rejected.providers.cards.find(
      (card) => card.providerId === "claude-agent",
    );
    expect(rejectedCard?.rows).toEqual([]);
    expect(rejectedCard?.errors[0]?.failureCategory).toBe("credentials");

    const later = await test.source.quota();
    const laterCard = later.providers.cards.find((card) => card.providerId === "claude-agent");
    expect(laterCard?.rows).toEqual([]);
    expect(laterCard?.errors[0]?.failureCategory).toBe("provider_api");
  });

  it("drops an expired Claude reset row from a transient-failure retained fallback and stored copy", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const claudeResetsEntry = (credits: { expiresAtIso?: string | null }[]): QuotaToastEntry => ({
        kind: "value",
        accounting: { ...TEST_ACCOUNTING, resultType: "status" },
        name: "Claude Agent Resets",
        group: "Claude Agent",
        label: "Resets:",
        rowKey: CLAUDE_AGENT_RESETS_ROW_KEY,
        value: `${credits.length} available`,
        bankedResets: { availableCount: credits.length, credits },
      });
      const resets = claudeResetsEntry([{ expiresAtIso: new Date(NOW + 60_000).toISOString() }]);
      let cycle = 0;
      const test = harness({
        now: () => Date.now(),
        collect: async () => {
          cycle += 1;
          if (cycle === 1) {
            return [
              probe("claude-agent", result({ entries: [percentEntry(73, "Claude 5h"), resets] })),
            ];
          }
          return [
            probe(
              "claude-agent",
              result({
                errors: [
                  {
                    label: "Claude Agent",
                    message: "Claude CLI did not respond. Retry.",
                    failureCategory: "provider_api",
                  },
                ],
              }),
            ),
          ];
        },
      });
      const fresh = await test.source.quota();
      const freshCard = fresh.providers.cards.find((card) => card.providerId === "claude-agent");
      expect(freshCard?.rows.some((row) => row.bankedResets?.availableCount === 1)).toBe(true);

      vi.setSystemTime(NOW + 120_000);
      const retained = await test.source.quota();
      const retainedCard = retained.providers.cards.find(
        (card) => card.providerId === "claude-agent",
      );
      expect(retainedCard?.rows.some((row) => row.percentRemaining === 73)).toBe(true);
      expect(retainedCard?.rows.some((row) => row.bankedResets !== undefined)).toBe(false);

      const retainedAgain = await test.source.quota();
      const retainedAgainCard = retainedAgain.providers.cards.find(
        (card) => card.providerId === "claude-agent",
      );
      expect(retainedAgainCard?.rows.some((row) => row.percentRemaining === 73)).toBe(true);
      expect(retainedAgainCard?.rows.some((row) => row.bankedResets !== undefined)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an expired Claude reset row on a rate-limited cycle and does not keep it stored", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const resets: QuotaToastEntry = {
        kind: "value",
        accounting: { ...TEST_ACCOUNTING, resultType: "status" },
        name: "Claude Agent Resets",
        group: "Claude Agent",
        label: "Resets:",
        rowKey: CLAUDE_AGENT_RESETS_ROW_KEY,
        value: "1 available",
        bankedResets: {
          availableCount: 1,
          credits: [{ expiresAtIso: new Date(NOW + 60_000).toISOString() }],
        },
      };
      const window = percentEntry(73, "Claude 5h");
      let cycle = 0;
      const test = harness({
        now: () => Date.now(),
        collect: async () => {
          cycle += 1;
          if (cycle === 1) {
            return [probe("claude-agent", result({ entries: [window, resets] }))];
          }
          if (cycle === 2) {
            return [
              probe(
                "claude-agent",
                result({
                  entries: [window, resets],
                  errors: [
                    {
                      label: "Claude Agent",
                      message: "limited",
                      failureCategory: "provider_api",
                      retryable: true,
                      retryAtMs: Date.now() + 120_000,
                    },
                  ],
                }),
              ),
            ];
          }
          return [
            probe(
              "claude-agent",
              result({
                errors: [
                  {
                    label: "Claude Agent",
                    message: "Claude CLI did not respond. Retry.",
                    failureCategory: "provider_api",
                  },
                ],
              }),
            ),
          ];
        },
      });
      await test.source.quota();

      vi.setSystemTime(NOW + 120_000);
      const limited = await test.source.quota();
      const limitedCard = limited.providers.cards.find(
        (card) => card.providerId === "claude-agent",
      );
      expect(limitedCard?.rows.some((row) => row.percentRemaining === 73)).toBe(true);
      expect(limitedCard?.rows.some((row) => row.bankedResets !== undefined)).toBe(false);

      const after = await test.source.quota();
      const afterCard = after.providers.cards.find((card) => card.providerId === "claude-agent");
      expect(afterCard?.rows.some((row) => row.percentRemaining === 73)).toBe(true);
      expect(afterCard?.rows.some((row) => row.bankedResets !== undefined)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not transfer removed or unlisted account measurements to another account", async () => {
    let cycle = 0;
    const test = harness({
      collect: async () => [
        probe(
          "anthropic",
          ++cycle === 1
            ? result({
                accounts: [{ sourceId: "a" }, { sourceId: "b" }],
                entries: [percentEntry(70, "A", "a"), percentEntry(40, "B", "b")],
              })
            : result({
                accounts: [{ sourceId: "a" }],
                entries: [percentEntry(55, "A", "a")],
                errors: [{ label: "B", message: "failed", sourceId: "b" }],
              }),
        ),
      ],
    });
    await test.source.quota();
    const next = await test.source.quota();
    expect(
      next.providers.cards.flatMap((card) => card.rows.map((row) => row.percentRemaining)),
    ).toEqual([55]);
    expect(next.providers.cards.find((card) => card.rows.length === 0)?.errors?.[0]?.label).toBe(
      "B",
    );
  });

  it("marks quota-state rate limited rows as retained without staling another account", async () => {
    const test = harness({
      collect: async () => [
        probe(
          "anthropic",
          result({
            accounts: [{ sourceId: "a" }, { sourceId: "b" }],
            entries: [percentEntry(55, "A", "a"), percentEntry(40, "B", "b")],
            errors: [{ label: "B", message: "limited", sourceId: "b", retryAtMs: NOW + 120_000 }],
          }),
        ),
      ],
    });
    const next = await test.source.quota();
    expect(next.stale).toBe(false);
    expect(
      next.providers.cards.find((card) => card.accountLabel === "Account 1")?.stale,
    ).toBeUndefined();
    expect(next.providers.cards.find((card) => card.accountLabel === "Account 2")?.stale).toBe(
      true,
    );
  });

  it("updates measured providers while preserving a failed provider in the same cycle", async () => {
    let cycle = 0;
    let clock = NOW;
    const test = harness({
      now: () => clock,
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [
            probe("anthropic", result({ entries: [percentEntry(20, "Anthropic")] })),
            probe("copilot", result({ entries: [percentEntry(90, "Copilot")] })),
          ];
        }
        return [
          probe("anthropic", result({ entries: [percentEntry(35, "Anthropic")] })),
          probe("copilot", result({ errors: [{ label: "Copilot", message: "sync failed" }] })),
        ];
      },
    });

    const first = await test.source.quota();
    expect(first.stale).toBe(false);

    clock = NOW + 60_000;
    const second = await test.source.quota();
    expect(second.stale).toBe(false);
    expect(second.providers.polledAtMs).toBe(clock);
    const anthropic = second.providers.cards.find((card) => card.providerId === "anthropic");
    const copilot = second.providers.cards.find((card) => card.providerId === "copilot");
    expect(anthropic?.rows[0]?.percentRemaining).toBe(35);
    expect(copilot?.rows[0]?.percentRemaining).toBe(90);
    expect(copilot?.stale).toBe(true);
    expect(copilot?.errors.map((error) => error.label)).toEqual(["Copilot"]);
  });

  it("replaces the preserved provider result with a fresh good one and clears stale", async () => {
    let cycle = 0;
    let clock = NOW;
    const test = harness({
      now: () => clock,
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [probe("anthropic", result({ entries: [percentEntry(62.5)] }))];
        }
        if (cycle === 2) {
          return [probe("anthropic", result({ errors: [{ label: "Sync", message: "boom" }] }))];
        }
        return [probe("anthropic", result({ entries: [percentEntry(10)] }))];
      },
    });
    await test.source.quota();
    clock = NOW + 60_000;
    const second = await test.source.quota();
    expect(second.stale).toBe(true);

    clock = NOW + 120_000;
    const third = await test.source.quota();
    expect(third.stale).toBe(false);
    expect(third.providers.polledAtMs).toBe(NOW + 120_000);
    expect(third.providers.cards[0]?.rows[0]?.percentRemaining).toBe(10);
    expect(third.providers.cards[0]?.errors).toEqual([]);
  });

  it("retains Claude's CLI-reported quota through a transient error and drops it on a login change", async () => {
    let cycle = 0;
    let scope = "claude-login-a";
    const localQuotaResult = (percentRemaining: number): QuotaProviderResult =>
      result({
        entries: [percentEntry(percentRemaining, "Claude 5h")],
        errors: [],
      });
    const test = harness({
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [{ providerId: "claude-agent", result: localQuotaResult(73), cacheScope: scope }];
        }
        if (cycle === 2) {
          return [
            {
              providerId: "claude-agent",
              result: result({
                errors: [
                  {
                    label: "Claude Agent",
                    message: "Claude CLI did not respond. Retry.",
                    failureCategory: "provider_api",
                  },
                ],
              }),
              cacheScope: scope,
            },
          ];
        }
        return [
          {
            providerId: "claude-agent",
            result: result({
              errors: [{ label: "Claude Agent", message: "signed out" }],
            }),
            cacheScope: scope,
          },
        ];
      },
    });

    await test.source.quota();
    const retained = await test.source.quota();
    const card = retained.providers.cards.find((item) => item.providerId === "claude-agent");
    expect(card?.rows.map((row) => row.percentRemaining)).toEqual([73]);
    expect(card?.stale).toBe(true);
    expect(card?.errors[0]?.failureCategory).toBe("provider_api");

    // A different login scope cannot reuse the previous account's measurement.
    scope = "claude-login-b";
    const switched = await test.source.quota();
    const switchedCard = switched.providers.cards.find(
      (item) => item.providerId === "claude-agent",
    );
    expect(switchedCard?.rows).toEqual([]);
    expect(switchedCard?.errors[0]?.message).toBe("signed out");
  });

  it("marks a retained unclassified failure as transient so the card mutes it", async () => {
    let cycle = 0;
    const test = harness({
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [probe("claude-agent", result({ entries: [percentEntry(73, "Claude 5h")] }))];
        }
        return [
          probe(
            "claude-agent",
            result({
              errors: [{ label: "Claude Agent", message: "Claude quota request failed." }],
            }),
          ),
        ];
      },
    });

    await test.source.quota();
    const retained = await test.source.quota();
    const card = retained.providers.cards.find((item) => item.providerId === "claude-agent");
    expect(card?.rows.map((row) => row.percentRemaining)).toEqual([73]);
    expect(card?.stale).toBe(true);
    expect(card?.errors[0]?.message).toBe("Claude quota request failed.");
    expect(card?.errors[0]?.failureCategory).toBe("provider_api");
    expect(card?.errors[0]?.attemptOutcome).toBe("transient");
  });

  it("keeps a rate-limited Claude measurement at its own observation time and deadline", async () => {
    let cycle = 0;
    // The provider keeps its last valid measurement through the refusal; the source must show it
    // as retained, never as a new measurement.
    const measuredAtIso = new Date(NOW - 600_000).toISOString();
    const test = harness({
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [probe("claude-agent", result({ entries: [percentEntry(73, "Claude 5h")] }))];
        }
        const retainedEntry = percentEntry(73, "Claude 5h");
        retainedEntry.accounting.observedAtIso = measuredAtIso;
        return [
          probe(
            "claude-agent",
            result({
              entries: [retainedEntry],
              errors: [
                {
                  label: "Claude Agent",
                  message: "Claude quota request failed.",
                  failureCategory: "provider_api",
                  attemptOutcome: "transient",
                  retryable: true,
                  retryAtMs: NOW + 240_000,
                },
              ],
            }),
          ),
        ];
      },
    });

    await test.source.quota();
    const retained = await test.source.quota();
    const card = retained.providers.cards.find((item) => item.providerId === "claude-agent");
    expect(card?.rows.map((row) => row.percentRemaining)).toEqual([73]);
    expect(card?.stale).toBe(true);
    // The rows keep the time they were measured: the card shows an age, not a fresh reading.
    expect(card?.observedAtIso).toBe(measuredAtIso);
    // The deadline survives, so the snapshot service still withholds its early retry.
    expect(card?.errors[0]?.retryAtMs).toBe(NOW + 240_000);
    expect(card?.errors[0]?.attemptOutcome).toBe("transient");
  });

  it("counts consecutive errors when the only provider retains last-good rows", async () => {
    let cycle = 0;
    const test = harness({
      collect: async () => {
        cycle += 1;
        if (cycle === 1) {
          return [probe("claude-agent", result({ entries: [percentEntry(73, "Claude 5h")] }))];
        }
        return [
          probe(
            "claude-agent",
            result({
              errors: [
                {
                  label: "Claude Agent",
                  message: "Claude CLI did not respond. Retry.",
                  failureCategory: "provider_api",
                },
              ],
            }),
          ),
        ];
      },
    });
    const { observer, events } = sourceNotificationObserver();

    observer.observe(await test.source.quota());
    const firstRetained = await test.source.quota();
    expect(firstRetained.stale).toBe(true);
    expect(firstRetained.providers.cards[0]?.stale).toBe(true);
    observer.observe(firstRetained);
    observer.observe(await test.source.quota());
    await observer.flush();

    // The first live retained failure is silent; the second proves persistence.
    expect(events.map((event) => event.kind)).toEqual(["provider-error"]);
    await observer.close();
  });

  it("counts a persistent error beside a fresh provider", async () => {
    let cycle = 0;
    const test = harness({
      collect: async () => {
        cycle += 1;
        const fresh = probe("anthropic", result({ entries: [percentEntry(50)] }));
        if (cycle === 1) {
          return [
            fresh,
            probe("claude-agent", result({ entries: [percentEntry(73, "Claude 5h")] })),
          ];
        }
        return [
          fresh,
          probe(
            "claude-agent",
            result({
              errors: [
                {
                  label: "Claude Agent",
                  message: "Claude CLI did not respond. Retry.",
                  failureCategory: "provider_api",
                },
              ],
            }),
          ),
        ];
      },
    });
    const { observer, events } = sourceNotificationObserver();

    observer.observe(await test.source.quota());
    const firstMixed = await test.source.quota();
    expect(firstMixed.stale).toBe(false);
    observer.observe(firstMixed);
    observer.observe(await test.source.quota());
    await observer.flush();

    expect(events.map((event) => event.kind)).toEqual(["provider-error"]);
    await observer.close();
  });

  it("drops a deselected provider's last-good card and stays fresh", async () => {
    const test = harness({
      collect: async ({ providers }) => {
        const selected = new Set(providers.map((provider) => provider.id));
        return [
          probe("anthropic", result({ entries: [percentEntry(20)] })),
          probe("copilot", result({ entries: [percentEntry(90)] })),
        ].filter((entry) => selected.has(entry.providerId));
      },
    });

    const first = await test.source.quota();
    expect(first.providers.cards).toHaveLength(2);

    test.config.enabledProviders = ["anthropic"];
    const second = await test.source.quota();
    expect(second.stale).toBe(false);
    expect(second.providers.cards.map((card) => card.providerId)).toEqual(["anthropic"]);
  });

  it("hides unverified account data when the whole cycle fails", async () => {
    let failing = false;
    const test = harness({
      collect: async () => {
        if (failing) throw new Error("provider cycle failed");
        return [probe("anthropic", result({ entries: [percentEntry(42)] }))];
      },
    });

    const fresh = await test.source.quota();
    expect(fresh.stale).toBe(false);

    failing = true;
    const stale = await test.source.quota();
    expect(stale.stale).toBe(true);
    expect(stale.providers.cards).toEqual([]);
  });

  it("rejects when the first cycle fails and no previous snapshot exists", async () => {
    const test = harness({
      collect: async () => {
        throw new Error("provider cycle failed");
      },
    });
    await expect(test.source.quota()).rejects.toThrow("provider cycle failed");
  });

  it("shares one coordinated cycle across concurrent readers", async () => {
    let calls = 0;
    let release!: (probes: QuotaStatusLiveProbe[]) => void;
    const test = harness({
      collect: () => {
        calls += 1;
        return new Promise<QuotaStatusLiveProbe[]>((resolve) => {
          release = resolve;
        });
      },
    });

    const first = test.source.quota();
    const second = test.source.quota();
    // The cycle awaits config before probing; let its microtasks run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);

    release([probe("anthropic", result({ entries: [percentEntry(33)] }))]);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.providers.cards[0]?.rows[0]?.percentRemaining).toBe(33);
    expect(calls).toBe(1);
  });

  it("keeps home analytics independent of a slow or failing quota cycle", async () => {
    const test = harness({
      collect: async () => {
        throw new Error("provider cycle failed");
      },
      analytics: {
        home: async () => homeSnapshot(),
        project: async () => {
          throw new Error("not used");
        },
        session: async () => {
          throw new Error("not used");
        },
      },
    });

    const home = await test.source.home({ range: "7d" });
    expect(home.usage.totals.total).toBe(7);
    await expect(test.source.quota()).rejects.toThrow("provider cycle failed");
  });

  it("does not block home on a slow quota cycle", async () => {
    let release!: (probes: QuotaStatusLiveProbe[]) => void;
    const test = harness({
      collect: () =>
        new Promise<QuotaStatusLiveProbe[]>((resolve) => {
          release = resolve;
        }),
      analytics: {
        home: async () => homeSnapshot(),
        project: async () => {
          throw new Error("not used");
        },
        session: async () => {
          throw new Error("not used");
        },
      },
    });

    const pendingQuota = test.source.quota();
    const home = await test.source.home({ range: "7d" });
    expect(home.usage.totals.total).toBe(7);

    let settled = false;
    void pendingQuota.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    release([probe("anthropic", result({ entries: [percentEntry(10)] }))]);
    const snapshot = await pendingQuota;
    expect(snapshot.providers.cards).toHaveLength(1);
  });

  it("does not block quota on a slow analytics read", async () => {
    let releaseHome!: (snapshot: HomeSnapshot) => void;
    const test = harness({
      analytics: {
        home: () =>
          new Promise<HomeSnapshot>((resolve) => {
            releaseHome = resolve;
          }),
        project: async () => {
          throw new Error("not used");
        },
        session: async () => {
          throw new Error("not used");
        },
      },
    });

    const pendingHome = test.source.home({ range: "7d" });
    const quota = await test.source.quota();
    expect(quota.providers.cards).toHaveLength(1);

    releaseHome(homeSnapshot());
    await expect(pendingHome).resolves.toMatchObject({ usage: { totals: { total: 7 } } });
  });

  it("does not start the analytics service for quota-only reads", async () => {
    let factories = 0;
    const test = harness({
      createAnalyticsService: () => {
        factories += 1;
        throw new Error("must not be created");
      },
    });

    await test.source.quota();
    await test.source.refreshAnalytics?.();
    expect(factories).toBe(0);
  });

  it("closes the analytics service only when it was created", async () => {
    let closes = 0;
    let created = 0;
    const service: DashboardAnalyticsService = {
      home: async () => homeSnapshot(),
      project: async () => {
        throw new Error("not used");
      },
      session: async () => {
        throw new Error("not used");
      },
      close: async () => {
        closes += 1;
      },
    };
    const test = harness({
      createAnalyticsService: () => {
        created += 1;
        return service;
      },
    });

    await test.source.close?.();
    expect(created).toBe(0);
    expect(closes).toBe(0);

    await test.source.home({ range: "7d" });
    await test.source.close?.();
    expect(created).toBe(1);
    expect(closes).toBe(1);
  });

  it("maps analytics not-found errors through the source seam", async () => {
    const test = harness({
      analytics: {
        home: async () => homeSnapshot(),
        project: async () => {
          throw new AnalyticsNotFoundError("project", "missing");
        },
        session: async () => {
          throw new AnalyticsNotFoundError("session", "missing");
        },
      },
    });

    await expect(test.source.project({ projectId: "missing", range: "7d" })).rejects.toMatchObject({
      code: "project-not-found",
      message: "Project not found",
    });
    await expect(test.source.session({ sessionId: "missing" })).rejects.toMatchObject({
      code: "session-not-found",
      message: "Session not found",
    });
  });

  it("evaluates OpenAI reset details against hidden account cards and rows per source", async () => {
    const hiddenAccount = buildCardId("openai", "raw-hidden-account");
    const hiddenRowAccount = buildCardId("openai", "raw-hidden-row");
    const visibleAccount = buildCardId("openai", "raw-visible-account");
    const hiddenResetsRow = optionalValueRowId(
      hiddenRowAccount,
      OPENAI_RESETS_ROW_KEY,
      OPENAI_RESETS_ROW_RESULT_TYPE,
    );
    let visibility: ((sourceId?: string) => boolean) | undefined;
    const test = harness({
      config: baseConfig({
        dashboard: {
          ...DEFAULT_CONFIG.dashboard,
          hiddenCards: [hiddenAccount],
          hiddenRows: [hiddenResetsRow],
        },
      }),
      collect: async (input) => {
        visibility = input.openaiResetDetailsVisible;
        return [];
      },
    });

    await test.source.quota();

    expect(visibility).toBeTypeOf("function");
    expect(visibility!("raw-hidden-account")).toBe(false);
    expect(visibility!("raw-hidden-row")).toBe(false);
    expect(visibility!("raw-visible-account")).toBe(true);
    expect(visibility!(undefined)).toBe(false);
    expect(visibleAccount).not.toBe(hiddenAccount);
  });
});
