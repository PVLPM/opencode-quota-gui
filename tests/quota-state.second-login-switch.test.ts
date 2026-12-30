import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

let TEST_RUNTIME_ROOT = "";

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirs: () => ({
    dataDir: `${TEST_RUNTIME_ROOT}/data`,
    configDir: `${TEST_RUNTIME_ROOT}/config`,
    cacheDir: `${TEST_RUNTIME_ROOT}/cache`,
    stateDir: `${TEST_RUNTIME_ROOT}/state`,
  }),
}));

import { type QuotaProviderResult, windowSemantic } from "../src/lib/entries.js";
import {
  bindCredentialSource,
  type CredentialRow,
  clearReadAuthFileCacheForTests,
  notifyCredentialsChanged,
} from "../src/lib/opencode-auth.js";
import { collectQuotaWindows, resolveQuotaEvidenceBinding } from "../src/lib/quota-retry-wait.js";
import {
  __resetQuotaStateForTests,
  fetchQuotaProviderResult,
  readCachedProviderResult,
} from "../src/lib/quota-state.js";
import { PROVIDER_CACHE_POLICIES } from "../src/providers/cache-policies.js";

const ACCOUNTING = {
  resultType: "quota",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
} as const;

const ctx = {
  client: {
    config: {
      providers: async () => ({ data: { providers: [] } }),
      get: async () => ({ data: {} }),
    },
  },
  config: { anthropicBinaryPath: "claude", cursorPlan: "none", onlyCurrentModel: false },
} as never;

let unbind: (() => void) | null = null;

function openAiRow(params: {
  id: string;
  access: string;
  refresh: string;
  active: boolean;
}): CredentialRow {
  return {
    id: params.id,
    integrationId: "openai",
    label: params.id,
    active: params.active,
    value: { type: "oauth", access: params.access, refresh: params.refresh },
  };
}

function bindOpenAiRows(secondRefresh: string): void {
  unbind?.();
  const rows = [
    openAiRow({
      id: "cred_openai_first",
      access: "first-access",
      refresh: "first-refresh",
      active: true,
    }),
    openAiRow({
      id: "cred_openai_second",
      access: "second-access",
      refresh: secondRefresh,
      active: false,
    }),
  ];
  unbind = bindCredentialSource({
    kind: "opencode-integration-api",
    readRows: async (request) =>
      rows.filter((row) => request.integrationIds.includes(row.integrationId)),
  });
  clearReadAuthFileCacheForTests();
}

describe("quota-state cache invalidation when the second OpenAI login changes", () => {
  beforeAll(async () => {
    TEST_RUNTIME_ROOT = await mkdtemp(join(tmpdir(), "opencode-quota-second-login-"));
  });

  afterAll(async () => {
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    __resetQuotaStateForTests();
  });

  afterEach(() => {
    unbind?.();
    unbind = null;
    notifyCredentialsChanged();
    clearReadAuthFileCacheForTests();
    __resetQuotaStateForTests();
  });

  it("never serves the previous composed login set from cache or as last-good after a failed fetch", async () => {
    bindOpenAiRows("second-refresh-one");
    const oldEntry = {
      accounting: { ...ACCOUNTING, sourceId: "cred_openai_first" },
      name: "OpenAI first",
      percentRemaining: 71,
    };
    const provider = {
      id: "openai",
      cachePolicy: PROVIDER_CACHE_POLICIES.openai,
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [oldEntry], errors: [] })
        .mockResolvedValue({
          attempted: true,
          entries: [],
          errors: [{ label: "OpenAI", message: "timeout", failureCategory: "provider_api" }],
        }),
    } as never;

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(first.entries).toEqual([oldEntry]);
    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toMatchObject({
      hit: true,
      result: { entries: [oldEntry] },
    });

    bindOpenAiRows("second-refresh-two");
    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toEqual({
      hit: false,
    });

    const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(failed.entries).toEqual([]);
    expect(failed.errors).toMatchObject([
      { label: "OpenAI", message: "timeout", failureCategory: "provider_api" },
    ]);
    expect(
      (provider as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch,
    ).toHaveBeenCalledTimes(2);
  });

  it("keeps auto-resume bound to the active login after replacing an unrelated second login", async () => {
    bindOpenAiRows("second-refresh-one");
    const policy = PROVIDER_CACHE_POLICIES.openai;
    if (policy.kind !== "resolved-auth") throw new Error("Expected resolved-auth openai policy");
    const firstIdentity = await policy.resolveIdentity(ctx, {} as never);

    const result = {
      attempted: true,
      accounts: [
        { sourceId: "cred_openai_first", label: "First", active: true },
        { sourceId: "cred_openai_second", label: "Second", active: false },
      ],
      entries: [
        {
          accounting: { ...ACCOUNTING, sourceId: "cred_openai_first" },
          name: "OpenAI first 5h",
          percentRemaining: 0,
          resetTimeIso: "2030-01-02T00:00:00.000Z",
          semantic: windowSemantic("five_hour"),
        },
        {
          accounting: { ...ACCOUNTING, sourceId: "cred_openai_second" },
          name: "OpenAI second 5h",
          percentRemaining: 80,
          semantic: windowSemantic("five_hour"),
        },
      ],
      errors: [],
    } as QuotaProviderResult;
    const activeSourceId = "cred_openai_first";
    const probe = [{ providerId: "openai", result }];

    const bindingBefore = resolveQuotaEvidenceBinding({
      modelProviderID: "openai",
      providerResults: probe,
      activeSourceId,
    });
    expect(bindingBefore).toEqual({ kind: "account", sourceId: activeSourceId });
    const collectionBefore = collectQuotaWindows([result], bindingBefore, {
      primaryAccountOnly: true,
    });
    expect(collectionBefore?.windows).toEqual([
      {
        key: "window:five_hour",
        percentRemaining: 0,
        resetMs: Date.parse("2030-01-02T00:00:00.000Z"),
      },
    ]);

    bindOpenAiRows("second-refresh-two");
    const secondIdentity = await policy.resolveIdentity(ctx, {} as never);
    expect(secondIdentity).not.toBe(firstIdentity);

    const bindingAfter = resolveQuotaEvidenceBinding({
      modelProviderID: "openai",
      providerResults: probe,
      activeSourceId,
    });
    expect(bindingAfter).toEqual(bindingBefore);
    expect(collectQuotaWindows([result], bindingAfter, { primaryAccountOnly: true })).toEqual(
      collectionBefore,
    );
  });
});
