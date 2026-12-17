import { rm } from "node:fs/promises";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The per-run suffix keeps two overlapping runs off one root, where the first run
// to finish takes the other's dirs away mid-test.
const TEST_RUNTIME_ROOT = vi.hoisted(() => {
  const run = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  return `/tmp/opencode-quota-provider-cache-tests-${run}`;
});
const NOW = Date.UTC(2026, 10, 2, 12, 0, 0);

import { buildProviderCards } from "../src/gui/provider-cards.js";
import type { QuotaProviderContext } from "../src/lib/entries.js";
import type {
  QuotaProviderDefinition,
  RemoteApiQuotaProviderDefinition,
} from "../src/lib/quota-providers.js";
import { createRuntimeProviderIdResolver } from "../src/lib/runtime-provider-ids.js";

const runtimeMocks = vi.hoisted(() => ({
  resolveQuotaProviderApiKey: vi.fn(),
  fetchRemoteQuotaProvider: vi.fn(),
  collectLocalQuotaProviderEstimate: vi.fn(),
  inspectLocalQuotaProviderState: vi.fn(),
}));

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirs: () => ({
    dataDir: `${TEST_RUNTIME_ROOT}/data`,
    configDir: `${TEST_RUNTIME_ROOT}/config`,
    cacheDir: `${TEST_RUNTIME_ROOT}/cache`,
    stateDir: `${TEST_RUNTIME_ROOT}/state`,
  }),
}));

vi.mock("../src/lib/quota-providers-remote.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/quota-providers-remote.js")>();
  return {
    ...actual,
    resolveQuotaProviderApiKey: runtimeMocks.resolveQuotaProviderApiKey,
    fetchRemoteQuotaProvider: runtimeMocks.fetchRemoteQuotaProvider,
  };
});

vi.mock("../src/lib/quota-providers-local.js", () => ({
  collectLocalQuotaProviderEstimate: runtimeMocks.collectLocalQuotaProviderEstimate,
  inspectLocalQuotaProviderState: runtimeMocks.inspectLocalQuotaProviderState,
}));

vi.mock("../src/lib/resolved-auth-identity.js", () => ({
  deriveResolvedAuthIdentity: vi.fn(
    async (params: { providerId: string; principal: { value: string } }) =>
      `opaque:${params.providerId}:${params.principal.value}`,
  ),
  composeResolvedAuthIdentities: vi.fn(
    async (params: { providerId: string; identities: readonly string[] }) =>
      `opaque:${params.providerId}:${params.identities.join("|")}`,
  ),
  // quota-state imports this value to decide whether an identity may key only
  // the in-memory cache tier; the fake identities above are persisted-shape.
  isProcessLocalResolvedAuthIdentity: () => false,
}));

import { __resetQuotaStateForTests, fetchQuotaProviderResult } from "../src/lib/quota-state.js";
import {
  QUOTA_PROVIDERS_PROVIDER_ID,
  quotaProvidersProvider,
  selectEligibleQuotaProviders,
} from "../src/providers/quota-providers.js";
import { getProviders } from "../src/providers/registry.js";

function remote(
  id: string,
  providerId = id,
  modelIds?: string[],
): RemoteApiQuotaProviderDefinition {
  return {
    id,
    providerId,
    label: id,
    mode: "remote-api",
    url: "https://" + id + ".example/accounting",
    format: "quota-v1",
    ...(modelIds ? { modelIds } : {}),
  };
}

function context(
  definitions: QuotaProviderDefinition[],
  availableProviderIds: string[],
  overrides: Partial<QuotaProviderContext["config"]> = {},
): QuotaProviderContext {
  const client = {
    config: {
      providers: async () => ({
        data: { providers: availableProviderIds.map((id) => ({ id })) },
      }),
      get: async () => ({ data: {} }),
    },
  };
  return {
    client,
    resolveRuntimeProviderIds: createRuntimeProviderIdResolver(client),
    config: {
      anthropicBinaryPath: "claude",
      cursorPlan: "none",
      opencodeGoWindows: ["rolling", "weekly", "monthly"],
      enabledProviders: "auto",
      quotaProviders: definitions,
      ...overrides,
    },
  };
}

describe("quota-providers aggregate provider", () => {
  beforeEach(async () => {
    __resetQuotaStateForTests();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
    runtimeMocks.resolveQuotaProviderApiKey.mockReset().mockResolvedValue({
      key: "secret",
      source: "opencode.db",
      checkedPaths: ["/trusted/opencode.json"],
      credentialDatabasePaths: ["/trusted/opencode.db"],
    });
    runtimeMocks.fetchRemoteQuotaProvider.mockReset().mockResolvedValue({
      success: true,
      entries: [],
    });
    runtimeMocks.collectLocalQuotaProviderEstimate.mockReset().mockResolvedValue({
      entries: [],
      state: {
        version: 1,
        definitionId: "local",
        providerId: "local",
        updatedAt: 1,
        messages: [],
      },
      unpricedMessageCount: 0,
    });
    runtimeMocks.inspectLocalQuotaProviderState.mockReset().mockResolvedValue({
      path: "/state/local.json",
      exists: true,
      health: "healthy",
      version: 1,
      lastUpdatedAt: 1,
    });
  });

  afterEach(async () => {
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  it("uses one stable aggregate identity", () => {
    expect(QUOTA_PROVIDERS_PROVIDER_ID).toBe("quota-providers");
    expect(quotaProvidersProvider.id).toBe("quota-providers");
  });

  it("reuses the request-scoped runtime provider snapshot", async () => {
    const ctx = context([remote("stable", "provider-one")], ["provider-one"]);
    const providers = vi.spyOn(ctx.client.config, "providers");

    await expect(
      Promise.all([
        quotaProvidersProvider.isAvailable(ctx),
        quotaProvidersProvider.isAvailable(ctx),
      ]),
    ).resolves.toEqual([true, true]);
    expect(providers).toHaveBeenCalledOnce();
  });

  it("requires exact runtime availability and fails closed for inconsistent session or catalog identity", async () => {
    const definitions = [remote("stable", "provider-one", ["model-a"])];

    await expect(
      quotaProvidersProvider.isAvailable(context(definitions, ["unrelated"])),
    ).resolves.toBe(false);
    await expect(
      quotaProvidersProvider.isAvailable(context(definitions, ["provider-one"])),
    ).resolves.toBe(true);

    expect(
      selectEligibleQuotaProviders({
        definitions,
        availableProviderIds: new Set(["provider-one"]),
        onlyCurrentModel: true,
        currentModel: "provider-one/model-a",
        currentProviderID: "provider-two",
      }),
    ).toEqual([]);

    const brokenCatalog = context(definitions, ["provider-one"]);
    brokenCatalog.client.config.providers = async () => {
      throw new Error("catalog unavailable");
    };
    await expect(quotaProvidersProvider.fetch(brokenCatalog)).resolves.toEqual({
      attempted: true,
      entries: [],
      errors: [
        {
          label: "Quota providers",
          message: "Failed to read exact runtime provider identities",
          failureCategory: "local",
        },
      ],
    });
  });

  it("uses effective project provider declarations only as read-only matching inputs", () => {
    const definitions = [
      remote("stable-one", "project-provider", ["model-a"]),
      remote("stable-two", "other-provider"),
    ];
    expect(
      selectEligibleQuotaProviders({
        definitions,
        availableProviderIds: new Set(["project-provider"]),
      }).map((definition) => definition.id),
    ).toEqual(["stable-one"]);

    expect(
      selectEligibleQuotaProviders({
        definitions,
        availableProviderIds: new Set(["project-provider"]),
        onlyCurrentModel: true,
        currentProviderID: "project-provider",
        currentModel: "model-a",
      }).map((definition) => definition.id),
    ).toEqual(["stable-one"]);
  });

  it("treats slash-containing currentModel as an opaque model id when provider is supplied", () => {
    const definitions = [remote("openrouter-usage", "openrouter", ["openai/gpt-4o"])];

    expect(
      selectEligibleQuotaProviders({
        definitions,
        availableProviderIds: new Set(["openrouter"]),
        onlyCurrentModel: true,
        currentProviderID: "openrouter",
        currentModel: "openai/gpt-4o",
      }).map((definition) => definition.id),
    ).toEqual(["openrouter-usage"]);

    expect(
      quotaProvidersProvider.matchesCurrentModel?.("openai/gpt-4o", {
        enabledProviders: "auto",
        currentProviderID: "openrouter",
        quotaProviders: definitions,
      }),
    ).toBe(true);
  });

  it("skips obsolete Alibaba local-estimate definitions in the aggregate", () => {
    const definitions: QuotaProviderDefinition[] = [
      {
        id: "alibaba-coding-plan",
        providerId: "alibaba-coding-plan",
        label: "alibaba-coding-plan",
        mode: "local-estimate",
        windows: [
          {
            id: "five-hour",
            label: "five-hour",
            type: "rolling",
            durationMinutes: 300,
            requestLimit: 1200,
          },
          {
            id: "weekly",
            label: "weekly",
            type: "rolling",
            durationMinutes: 10080,
            requestLimit: 9000,
          },
          {
            id: "monthly",
            label: "monthly",
            type: "rolling",
            durationMinutes: 43200,
            requestLimit: 18000,
          },
        ],
      },
      remote("custom"),
    ];
    expect(
      selectEligibleQuotaProviders({
        definitions,
        availableProviderIds: new Set(["alibaba-coding-plan", "custom"]),
      }).map((definition) => definition.id),
    ).toEqual(["custom"]);
  });

  it("runs selected definitions in config order even when completion order differs", async () => {
    const definitions = [remote("first"), remote("second")];
    runtimeMocks.fetchRemoteQuotaProvider.mockImplementation(
      async (definition: RemoteApiQuotaProviderDefinition) => {
        if (definition.id === "first") await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          success: true,
          entries: [
            {
              accounting: {
                resultType: "quota",
                acquisitionMethod: "remote_api",
                ownership: "user_configured",
                authority: "provider_reported",
              },
              name: definition.id,
              percentRemaining: 50,
            },
          ],
        };
      },
    );

    const result = await quotaProvidersProvider.fetch(context(definitions, ["first", "second"]));
    expect(result.entries.map((entry) => entry.name)).toEqual(["first", "second"]);
    expect(result.diagnostics?.map((diagnostic) => diagnostic.sourceId)).toEqual([
      "first",
      "second",
    ]);
    expect(result.statusDetails).toBeUndefined();
  });

  it("isolates the production nested remote cache by the winning credential", async () => {
    const definition = remote("accounted", "provider-one");
    const ctx = context([definition], ["provider-one"], { providerCacheTtlMs: 60_000 });
    const provider = getProviders().find((candidate) => candidate.id === "quota-providers");
    if (!provider) throw new Error("Expected aggregate provider");

    let credential = "account-one";
    runtimeMocks.resolveQuotaProviderApiKey.mockImplementation(async () => ({
      key: credential,
      source: "opencode.db",
      checkedPaths: [],
      credentialDatabasePaths: ["/trusted/opencode.db"],
    }));
    runtimeMocks.fetchRemoteQuotaProvider.mockImplementation(async (_definition, key) => ({
      success: true,
      entries: [
        {
          accounting: {
            resultType: "quota",
            acquisitionMethod: "remote_api",
            ownership: "user_configured",
            authority: "provider_reported",
          },
          name: key === "account-one" ? "Account one" : "Account two",
          percentRemaining: key === "account-one" ? 70 : 30,
        },
      ],
    }));

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    credential = "account-two";
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first.entries[0]?.name).toBe("Account one");
    expect(cached.entries[0]?.name).toBe("Account one");
    expect(second.entries[0]?.name).toBe("Account two");
    expect(runtimeMocks.fetchRemoteQuotaProvider).toHaveBeenCalledTimes(2);
  });

  it("refreshes mixed local data while retaining remote definition caching", async () => {
    const definitions: QuotaProviderDefinition[] = [
      remote("mixed-remote"),
      {
        id: "mixed-local",
        providerId: "mixed-local",
        label: "Mixed Local",
        mode: "local-estimate",
        windows: [{ id: "daily", label: "Daily", type: "utc-day", requestLimit: 10 }],
      },
    ];
    runtimeMocks.fetchRemoteQuotaProvider.mockResolvedValue({
      success: true,
      entries: [
        {
          accounting: {
            resultType: "balance",
            acquisitionMethod: "remote_api",
            ownership: "user_configured",
            authority: "provider_reported",
          },
          kind: "value",
          name: "Remote",
          value: "$5.00",
        },
      ],
    });
    let localCall = 0;
    runtimeMocks.collectLocalQuotaProviderEstimate.mockImplementation(async () => {
      localCall += 1;
      return {
        entries: [
          {
            accounting: {
              resultType: "rate_limit",
              acquisitionMethod: "local_estimation",
              ownership: "user_configured",
              authority: "locally_derived",
            },
            name: "Local",
            percentRemaining: 100 - localCall,
          },
        ],
        state: {
          version: 1,
          definitionId: "mixed-local",
          providerId: "mixed-local",
          updatedAt: localCall,
          messages: [],
        },
        unpricedMessageCount: 0,
      };
    });
    const ctx = context(definitions, ["mixed-remote", "mixed-local"], {
      providerCacheTtlMs: 0,
    });

    const first = await quotaProvidersProvider.fetch(ctx);
    ctx.config.providerCacheTtlMs = 60_000;
    const second = await quotaProvidersProvider.fetch(ctx);

    expect(runtimeMocks.fetchRemoteQuotaProvider).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.collectLocalQuotaProviderEstimate).toHaveBeenCalledTimes(2);
    expect(first.entries.map((entry) => entry.name)).toEqual(["Remote", "Local"]);
    expect(second.entries.find((entry) => entry.name === "Local")?.percentRemaining).toBe(98);
  });

  it("preserves successful entries when another definition fails", async () => {
    const definitions = [remote("good"), remote("bad")];
    runtimeMocks.fetchRemoteQuotaProvider.mockImplementation(
      async (definition: RemoteApiQuotaProviderDefinition) =>
        definition.id === "bad"
          ? { success: false, error: "HTTP 503", failureCategory: "provider_api" }
          : {
              success: true,
              entries: [
                {
                  accounting: {
                    resultType: "balance",
                    acquisitionMethod: "remote_api",
                    ownership: "user_configured",
                    authority: "provider_reported",
                  },
                  kind: "value",
                  name: "good",
                  value: "$5.00",
                },
              ],
            },
    );

    const result = await quotaProvidersProvider.fetch(context(definitions, ["good", "bad"]));
    expect(result.entries).toHaveLength(1);
    expect(result.errors).toEqual([
      { label: "bad", message: "HTTP 503", failureCategory: "provider_api" },
    ]);
    expect(result.diagnostics?.map((diagnostic) => diagnostic.outcome)).toEqual([
      "success",
      "http_error",
    ]);
  });

  it("preserves the producer failure category instead of relabeling remote failures", async () => {
    const definition = remote("unauthorized");
    runtimeMocks.fetchRemoteQuotaProvider.mockResolvedValue({
      success: false,
      error: "HTTP 401",
      failureCategory: "credentials",
    });

    const result = await quotaProvidersProvider.fetch(context([definition], ["unauthorized"]));

    expect(result.errors).toEqual([
      { label: "unauthorized", message: "HTTP 401", failureCategory: "credentials" },
    ]);
  });

  it("leaves unclassified remote failures unclassified while typed API failures reach cards", async () => {
    const definition = remote("opaque");
    const aggregate = quotaProvidersProvider;
    const cards = async () => {
      const result = await aggregate.fetch(context([definition], ["opaque"]));
      return buildProviderCards({
        probes: [{ providerId: aggregate.id, result }],
        preferences: { accountingDetail: "summary" },
        nowMs: NOW,
      });
    };

    runtimeMocks.fetchRemoteQuotaProvider.mockResolvedValueOnce({
      success: false,
      error: "HTTP 503",
    });
    const unclassified = await cards();
    expect(unclassified[0]?.errors).toEqual([{ label: "opaque", message: "HTTP 503" }]);

    runtimeMocks.fetchRemoteQuotaProvider.mockResolvedValueOnce({
      success: false,
      error: "HTTP 503",
      failureCategory: "provider_api",
    });
    const typed = await cards();
    expect(typed[0]?.errors[0]?.failureCategory).toBe("provider_api");
  });

  it("propagates json-v1 row errors as partial output while keeping source diagnostics successful", async () => {
    const definition: RemoteApiQuotaProviderDefinition = {
      id: "json-partial",
      providerId: "json-provider",
      label: "JSON Partial",
      mode: "remote-api",
      url: "https://json-provider.example/quota",
      format: "json-v1",
      adapter: {
        mappings: [
          {
            resultType: "usage",
            name: "Usage",
            metric: { type: "value", valueType: "used", value: { path: ["used"] } },
          },
        ],
      },
    };
    runtimeMocks.fetchRemoteQuotaProvider.mockResolvedValue({
      success: true,
      entries: [
        {
          accounting: {
            resultType: "usage",
            acquisitionMethod: "remote_api",
            ownership: "user_configured",
            authority: "provider_reported",
          },
          kind: "value",
          name: "JSON Partial Usage",
          value: "0",
        },
      ],
      rowErrors: ["adapter.mappings[0].metric.value was null at row 1"],
    });

    const result = await quotaProvidersProvider.fetch(context([definition], ["json-provider"]));

    expect(result.entries[0]?.accounting.sourceId).toBe("json-partial");
    expect(result.errors).toEqual([
      {
        label: "JSON Partial",
        message: "adapter.mappings[0].metric.value was null at row 1",
      },
    ]);
    expect(result.diagnostics?.[0]).toMatchObject({
      sourceId: "json-partial",
      format: "json-v1",
      outcome: "success",
      entryCount: 1,
    });
  });

  it("reports stable cache/diagnostic identity without secret values", async () => {
    const result = await quotaProvidersProvider.fetch(
      context([remote("stable", "runtime-provider")], ["runtime-provider"]),
    );
    expect(result.diagnostics?.[0]).toMatchObject({
      sourceId: "stable",
      providerId: "runtime-provider",
      mode: "remote-api",
      format: "quota-v1",
      credentialSource: "opencode_db",
      checkedPaths: ["/trusted/opencode.json"],
      credentialDatabasePaths: ["/trusted/opencode.db"],
    });
    expect(JSON.stringify(result.diagnostics)).not.toContain("secret");
  });

  it("returns a local-state error without blocking other definitions", async () => {
    const local: QuotaProviderDefinition = {
      id: "local",
      providerId: "local",
      label: "Local",
      mode: "local-estimate",
      windows: [{ id: "daily", label: "Daily", type: "utc-day", requestLimit: 10 }],
    };
    runtimeMocks.collectLocalQuotaProviderEstimate.mockRejectedValue(new Error("disk"));

    const result = await quotaProvidersProvider.fetch(context([local], ["local"]));
    expect(result.errors).toEqual([
      {
        label: "Local",
        message: "Failed to update local accounting state",
        failureCategory: "local",
      },
    ]);
    expect(result.diagnostics?.[0]).toMatchObject({
      sourceId: "local",
      outcome: "local_state_error",
      statePath: "/state/local.json",
    });
  });

  it("fails closed when local estimate and state inspection both escape", async () => {
    const local: QuotaProviderDefinition = {
      id: "local",
      providerId: "local",
      label: "Local",
      mode: "local-estimate",
      windows: [{ id: "daily", label: "Daily", type: "utc-day", requestLimit: 10 }],
    };
    runtimeMocks.collectLocalQuotaProviderEstimate.mockRejectedValue(new Error("disk"));
    runtimeMocks.inspectLocalQuotaProviderState.mockRejectedValue(new Error("state"));

    const result = await quotaProvidersProvider.fetch(context([local], ["local"]));

    expect(result.errors).toEqual([{ label: "Local", message: "Provider execution failed" }]);
    expect(result.errors[0]).not.toHaveProperty("failureCategory");
  });
});
