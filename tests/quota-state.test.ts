import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSnapshotService } from "../src/gui/snapshot-service.js";
import type { QuotaProvider, QuotaProviderResult } from "../src/lib/entries.js";
import { validateQuotaProviders } from "../src/lib/quota-providers.js";
import { PROVIDER_CACHE_POLICIES } from "../src/providers/cache-policies.js";

let TEST_RUNTIME_ROOT = "";
const POSIX_IDENTITY_STORAGE = process.platform !== "win32" && typeof process.getuid === "function";
const TEST_ACCOUNTING = {
  resultType: "quota",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
} as const;

beforeAll(async () => {
  TEST_RUNTIME_ROOT = await mkdtemp(join(tmpdir(), "opencode-quota-state-tests-"));
});

afterAll(async () => {
  await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
});

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirs: () => ({
    dataDir: `${TEST_RUNTIME_ROOT}/data`,
    configDir: `${TEST_RUNTIME_ROOT}/config`,
    cacheDir: `${TEST_RUNTIME_ROOT}/cache`,
    stateDir: `${TEST_RUNTIME_ROOT}/state`,
  }),
}));

function createTestContext() {
  return {
    client: {
      config: {
        providers: async () => ({ data: { providers: [] } }),
        get: async () => ({ data: {} }),
      },
    },
    config: {
      anthropicBinaryPath: "claude",
      cursorPlan: "none",
      onlyCurrentModel: false,
    },
  } as any;
}

describe("quota-state shared cache", () => {
  it("retries only the failed provider once while another provider remains cached", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const entry = { accounting: TEST_ACCOUNTING, name: "Quota", percentRemaining: 55 };
    const healthy = {
      id: "early-retry-healthy-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi.fn(async () => ({ attempted: true, entries: [entry], errors: [] })),
    } as any;
    const failed = {
      id: "early-retry-failed-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [entry],
        errors: [{ label: "Failed", message: "unavailable", failureCategory: "provider_api" }],
      })),
    } as any;
    const ctx = createTestContext();
    let completeFirstPoll!: () => void;
    let quotaCalls = 0;
    const firstPollCompletion = new Promise<void>((resolve) => {
      completeFirstPoll = resolve;
    });
    const source = {
      quota: async () => {
        const results = await Promise.all(
          [healthy, failed].map((provider) =>
            fetchQuotaProviderResult({ provider, ctx, ttlMs: 600_000 }),
          ),
        );
        if (++quotaCalls === 2) await firstPollCompletion;
        return {
          generatedAtMs: Date.now(),
          stale: true,
          providers: {
            cards: results.map((result, index) => ({
              cardId: `provider-${index}`,
              providerId: `provider-${index}`,
              providerLabel: "Provider",
              labelSource: "provider",
              rows: [],
              errors: result.errors,
            })),
            enabledProviders: "auto",
            polledAtMs: Date.now(),
          },
        };
      },
    } as any;
    const service = createSnapshotService({ source, quotaIntervalMs: 60_000 });
    await service.quota();
    vi.useFakeTimers();
    let quotaChangedEvents = 0;
    const unsubscribe = service.subscribe((event) => {
      if (event.topic === "quota.changed") quotaChangedEvents += 1;
    });
    const release = service.addViewer();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(failed.fetch).toHaveBeenCalledTimes(2));
      completeFirstPoll();
      await vi.waitFor(() => expect(quotaChangedEvents).toBe(1));
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(failed.fetch).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(quotaChangedEvents).toBe(2));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(failed.fetch).toHaveBeenCalledTimes(3);
      expect(healthy.fetch).toHaveBeenCalledTimes(1);
    } finally {
      completeFirstPoll();
      unsubscribe();
      release();
      service.close();
      vi.useRealTimers();
    }
  });

  it("retries partial failures without a retry deadline instead of caching them as fresh", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const row = (sourceId: string) => ({
      accounting: { ...TEST_ACCOUNTING, sourceId },
      name: sourceId,
      percentRemaining: 55,
    });
    const failure = { label: "B", message: "request failed", sourceId: "b" };
    const provider = {
      id: "partial-error-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [row("a")], errors: [failure] })
        .mockResolvedValueOnce({ attempted: true, entries: [row("a")], errors: [failure] })
        .mockResolvedValueOnce({ attempted: true, entries: [row("a"), row("b")], errors: [] }),
    } as any;
    const ctx = createTestContext();
    for (let i = 0; i < 2; i++) {
      const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      expect(result.entries).toEqual([row("a")]);
      expect(result.errors).toEqual([failure]);
    }
    const recovered = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(recovered.entries).toEqual([row("a"), row("b")]);
    expect(recovered.errors).toEqual([]);
    expect(provider.fetch).toHaveBeenCalledTimes(3);
  });

  it("returns a scoped last-good result with the observed rate-limit error, never as fresh", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const entry = { accounting: TEST_ACCOUNTING, name: "Previous", percentRemaining: 72 };
    const provider = {
      id: "retry-state-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [entry], errors: [] })
        .mockResolvedValue({
          attempted: true,
          entries: [],
          errors: [{ label: "Provider", message: "HTTP 429", retryAtMs: Date.now() + 60_000 }],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0, forceRefresh: true });
    expect(result.entries).toEqual([entry]);
    expect(result.errors).toEqual([expect.objectContaining({ message: "HTTP 429" })]);
  });

  it("keeps the real measurement timestamp and only the rate-limited account's old rows", async () => {
    const { fetchQuotaProviderResult, readCachedProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const row = (sourceId: string, name: string) => ({
      accounting: { ...TEST_ACCOUNTING, sourceId },
      name,
      percentRemaining: 72,
    });
    const oldA = row("a", "A old"),
      oldB = row("b", "B old"),
      freshA = row("a", "A fresh"),
      freshB = row("b", "B fresh");
    const provider = {
      id: "scoped-retry-test",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => "known-opaque-scope" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [oldA, oldB], errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [freshA],
          errors: [{ label: "B", message: "HTTP 429", sourceId: "b", retryAtMs: now + 10_000 }],
        })
        .mockResolvedValueOnce({ attempted: true, entries: [freshA, freshB], errors: [] }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    now += 1000;
    const stale = await fetchQuotaProviderResult({
      provider,
      ctx,
      ttlMs: 60_000,
      forceRefresh: true,
    });
    expect(stale.entries).toEqual([freshA, oldB]);
    expect(stale.errors).toEqual([
      expect.objectContaining({ sourceId: "b", retryAtMs: now + 9000 }),
    ]);
    const cached = await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(cached).toMatchObject({ hit: true, timestamp: 1_800_000_000_000 });
    now += 9000;
    const recovered = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(recovered.entries).toEqual([freshA, freshB]);
    expect(recovered.errors).toEqual([]);
    expect(provider.fetch).toHaveBeenCalledTimes(3);
  });

  it("does not attach stored-account rows to an unassociated OpenRouter failure", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const provider = {
      id: "openrouter",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => "known-opaque-scope" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [
            {
              accounting: { ...TEST_ACCOUNTING, sourceId: "stored" },
              name: "Stored",
              percentRemaining: 55,
            },
          ],
          errors: [],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [{ label: "Fallback", message: "HTTP 429", retryAtMs: Date.now() + 10_000 }],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0, forceRefresh: true });
    expect(result.entries).toEqual([]);
    expect(result.errors[0]?.message).toBe("HTTP 429");
  });

  it("keeps last-good Claude Agent rows with a retryable error after a later 429", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const lastGood = { accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 58 };
    const retryAtMs = Date.now() + 45_000;
    const provider = {
      id: "claude-agent",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [lastGood], errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [
            {
              label: "Claude Agent",
              message: "Claude quota request failed.",
              failureCategory: "provider_api",
              retryable: true,
              retryAtMs,
            },
          ],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    expect(result.entries).toEqual([lastGood]);
    expect(result.errors).toEqual([
      expect.objectContaining({ retryable: true, retryAtMs, failureCategory: "provider_api" }),
    ]);
  });

  it("keeps last-good rows through a transient provider failure without a retry deadline", async () => {
    const { fetchQuotaProviderResult, readCachedProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    const lastGood = { accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 58 };
    const provider = {
      id: "transient-retention-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [lastGood], errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [
            { label: "Provider", message: "request timed out", failureCategory: "provider_api" },
          ],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(result.entries).toEqual([lastGood]);
    expect(result.errors).toEqual([
      expect.objectContaining({ message: "request timed out", failureCategory: "provider_api" }),
    ]);
    const cached = await readCachedProviderResult({ provider, ctx, ttlMs: 0 });
    expect(cached).toMatchObject({ hit: true });
    if (cached.hit) expect(cached.result.entries).toEqual([lastGood]);
  });

  it("keeps a Windows process-local scope's last-good in memory without touching disk", async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      const { deriveResolvedAuthIdentity } = await import("../src/lib/resolved-auth-identity.js");
      const { fetchQuotaProviderResult, getQuotaProviderResultScope, readCachedProviderResult } =
        await import("../src/lib/quota-state.js");
      const identityA = await deriveResolvedAuthIdentity({
        providerId: "zai",
        principal: { kind: "credential", value: "account-a" },
      });
      const identityB = await deriveResolvedAuthIdentity({
        providerId: "zai",
        principal: { kind: "credential", value: "account-b" },
      });
      expect(identityA).toMatch(/^rai1p_[A-Za-z0-9_-]{43}$/u);
      expect(identityB).toMatch(/^rai1p_[A-Za-z0-9_-]{43}$/u);
      expect(identityA).not.toBe(identityB);

      const entry = { accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 58 };
      let identity: string | null = identityA;
      const provider = {
        id: "process-local-retention-test",
        cachePolicy: {
          kind: "resolved-auth",
          resolveIdentity: async () => identity,
        },
        fetch: vi
          .fn()
          .mockResolvedValueOnce({ attempted: true, entries: [entry], errors: [] })
          .mockResolvedValue({
            attempted: true,
            entries: [],
            errors: [{ label: "Provider", message: "timeout", failureCategory: "provider_api" }],
          }),
      } as any;
      const ctx = createTestContext();
      const scopeA = await getQuotaProviderResultScope(provider, ctx);
      expect(scopeA).toBeDefined();

      await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      const cached = await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 });
      expect(cached).toMatchObject({ hit: true });

      const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
      expect(failed.entries).toEqual([entry]);

      const files = await readdir(
        `${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`,
      ).catch(() => []);
      expect(files.filter((name) => name.startsWith("process-local-retention-test-"))).toEqual([]);

      // A per-process identity cannot carry another account's last-good to a new account.
      identity = identityB;
      expect(await getQuotaProviderResultScope(provider, ctx)).not.toBe(scopeA);
      const switched = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
      expect(switched.entries).toEqual([]);
    } finally {
      if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
    }
  });

  it("drops last-good rows on a credentials failure", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const lastGood = { accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 58 };
    const provider = {
      id: "credentials-retention-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [lastGood], errors: [] })
        .mockResolvedValue({
          attempted: true,
          entries: [],
          errors: [{ label: "Provider", message: "HTTP 401", failureCategory: "credentials" }],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(failed.entries).toEqual([]);
    // A credentials failure also clears the cache, so the next poll fetches again.
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    expect(provider.fetch).toHaveBeenCalledTimes(3);
  });

  it("does not retain when a transient failure is mixed with a credentials failure", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const lastGood = { accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 58 };
    const provider = {
      id: "mixed-retention-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [lastGood], errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [
            { label: "Provider", message: "request timed out", failureCategory: "provider_api" },
            { label: "Provider", message: "HTTP 401", failureCategory: "credentials" },
          ],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(failed.entries).toEqual([]);
  });

  it("does not retain previous rows or saved resets when a credentials failure carries a retry deadline", async () => {
    const {
      __resetQuotaStateForTests,
      fetchQuotaProviderResult,
      buildQuotaProviderStateCacheKey,
      getQuotaProviderStateCacheFilePath,
    } = await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();
    const windowRow = {
      accounting: { ...TEST_ACCOUNTING, sourceId: "acct-a" },
      name: "Claude 5h",
      percentRemaining: 70,
    };
    const resets = {
      kind: "value" as const,
      accounting: { ...TEST_ACCOUNTING, resultType: "status" as const },
      name: "Claude Agent Resets",
      group: "Claude Agent",
      label: "Resets:",
      rowKey: "claude-agent:resets",
      value: "1 available",
      bankedResets: {
        availableCount: 1,
        credits: [{ expiresAtIso: "2099-01-01T00:00:00.000Z" }],
      },
    };
    const provider = {
      id: "credentials-retry-deadline-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [windowRow, resets], errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [
            {
              label: "Claude Agent",
              message: "HTTP 401",
              failureCategory: "credentials",
              retryable: true,
              retryAtMs: Date.now() + 10_000,
            },
          ],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const path = getQuotaProviderStateCacheFilePath(
      provider.id,
      buildQuotaProviderStateCacheKey(provider.id, ctx),
    );
    await access(path);

    const rejected = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(rejected.entries).toEqual([]);
    expect(rejected.errors).toEqual([
      expect.objectContaining({ failureCategory: "credentials", retryAtMs: expect.any(Number) }),
    ]);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains only the non-credential account across a mixed credentials and retryable failure and removes persisted cache", async () => {
    const {
      __resetQuotaStateForTests,
      fetchQuotaProviderResult,
      buildQuotaProviderStateCacheKey,
      getQuotaProviderStateCacheFilePath,
    } = await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();
    const row = (sourceId: string, name: string, percentRemaining: number) => ({
      accounting: { ...TEST_ACCOUNTING, sourceId },
      name,
      percentRemaining,
    });
    const oldA = row("acct-a", "A old", 70);
    const oldB = row("acct-b", "B old", 40);
    const provider = {
      id: "mixed-credentials-retention-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [oldA, oldB], errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [
            {
              label: "Account A",
              message: "HTTP 401",
              sourceId: "acct-a",
              failureCategory: "credentials",
            },
            {
              label: "Account B",
              message: "HTTP 429",
              sourceId: "acct-b",
              failureCategory: "provider_api",
              retryable: true,
              retryAtMs: Date.now() + 10_000,
            },
          ],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const path = getQuotaProviderStateCacheFilePath(
      provider.id,
      buildQuotaProviderStateCacheKey(provider.id, ctx),
    );
    await access(path);

    const partial = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(partial.entries).toEqual([oldB]);
    expect(partial.errors).toEqual([
      expect.objectContaining({ sourceId: "acct-a", failureCategory: "credentials" }),
      expect.objectContaining({ sourceId: "acct-b", failureCategory: "provider_api" }),
    ]);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains nothing when a provider-wide credentials failure accompanies a retryable failure", async () => {
    const {
      __resetQuotaStateForTests,
      fetchQuotaProviderResult,
      buildQuotaProviderStateCacheKey,
      getQuotaProviderStateCacheFilePath,
    } = await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();
    const oldRows = [
      {
        accounting: { ...TEST_ACCOUNTING, sourceId: "acct-a" },
        name: "A old",
        percentRemaining: 70,
      },
      {
        accounting: { ...TEST_ACCOUNTING, sourceId: "acct-b" },
        name: "B old",
        percentRemaining: 40,
      },
    ];
    const provider = {
      id: "provider-wide-credentials-retention-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: oldRows, errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [
            {
              label: "Provider",
              message: "HTTP 401",
              failureCategory: "credentials",
            },
            {
              label: "Provider",
              message: "HTTP 429",
              failureCategory: "provider_api",
              retryable: true,
              retryAtMs: Date.now() + 10_000,
            },
          ],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const path = getQuotaProviderStateCacheFilePath(
      provider.id,
      buildQuotaProviderStateCacheKey(provider.id, ctx),
    );
    await access(path);

    const rejected = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(rejected.entries).toEqual([]);
    expect(rejected.errors).toHaveLength(2);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains persisted rows and plan metadata through a local Claude Agent probe failure", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    const accounts = [{ sourceId: "acct-a", label: "Account A" }];
    const lastGood = {
      accounting: { ...TEST_ACCOUNTING, sourceId: "acct-a" },
      name: "Claude 5h",
      percentRemaining: 58,
    };
    const provider = {
      id: "local-failure-retention-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          accounts,
          planLabel: "Max",
          entries: [lastGood],
          errors: [],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [
            {
              label: "Claude Agent",
              message: "Claude CLI probe failed.",
              failureCategory: "local",
            },
          ],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    // A restart leaves only the persisted measurement available to retain.
    __resetQuotaStateForTests();

    const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(failed.entries).toEqual([lastGood]);
    expect(failed.accounts).toEqual(accounts);
    expect(failed.planLabel).toBe("Max");
    expect(failed.errors).toEqual([expect.objectContaining({ failureCategory: "local" })]);
  });

  it.each([
    ["signed out", "Claude is not authenticated. Run `claude auth login` and try again."],
    [
      "non-subscription",
      "Claude CLI is signed in with a non-subscription method. Use a claude.ai subscription login.",
    ],
  ])("does not retain last-good rows through a %s failure", async (_name, message) => {
    const {
      __resetQuotaStateForTests,
      fetchQuotaProviderResult,
      buildQuotaProviderStateCacheKey,
      getQuotaProviderStateCacheFilePath,
    } = await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();
    const lastGood = {
      accounting: TEST_ACCOUNTING,
      name: "Claude 5h",
      percentRemaining: 58,
    };
    const provider = {
      id: `unclassified-${_name.replace(/\s+/gu, "-")}-retention-test`,
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [lastGood], errors: [] })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [{ label: "Claude Agent", message }],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const path = getQuotaProviderStateCacheFilePath(
      provider.id,
      buildQuotaProviderStateCacheKey(provider.id, ctx),
    );
    await access(path);

    const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(failed.entries).toEqual([]);
    expect(failed.errors).toEqual([expect.objectContaining({ message })]);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("preserves previous non-entry metadata on a failed snapshot that still carries entries", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
      await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();
    const accounts = [{ sourceId: "acct-a", label: "Account A" }];
    const presentation = { classicStrategy: "preserve" as const };
    const rawDetails = [{ key: "raw_key", value: "raw value" }];
    const entry = {
      accounting: { ...TEST_ACCOUNTING, sourceId: "acct-a" },
      name: "Claude 5h",
      percentRemaining: 60,
    };
    const failure = {
      label: "Claude Agent",
      message: "temporary provider failure",
      failureCategory: "provider_api" as const,
    };
    const provider = {
      id: "snapshot-failed-metadata-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          accounts,
          planLabel: "Max",
          presentation,
          rawDetails,
          entries: [entry],
          errors: [],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ ...entry, percentRemaining: 55 }],
          errors: [failure],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(failed.entries).toMatchObject([{ name: "Claude 5h", percentRemaining: 55 }]);
    expect(failed.accounts).toEqual(accounts);
    expect(failed.planLabel).toBe("Max");
    expect(failed.presentation).toEqual(presentation);
    expect(failed.rawDetails).toEqual(rawDetails);
    expect(failed.errors).toEqual([failure]);
    const cached = await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(cached).toMatchObject({ hit: true });
    if (cached.hit) {
      expect(cached.result.accounts).toEqual(accounts);
      expect(cached.result.planLabel).toBe("Max");
      expect(cached.result.entries).toMatchObject([{ percentRemaining: 55 }]);
    }
  });

  describe("Claude Agent saved resets", () => {
    const windowRow = { accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 58 };
    const resetsRow = (credits: { expiresAtIso?: string | null }[]) => ({
      kind: "value" as const,
      accounting: { ...TEST_ACCOUNTING, resultType: "status" as const },
      name: "Claude Agent Resets",
      group: "Claude Agent",
      label: "Resets:",
      rowKey: "claude-agent:resets",
      value: `${credits.length} available`,
      bankedResets: { availableCount: credits.length, credits },
    });
    const rateLimited = {
      attempted: true,
      entries: [],
      errors: [
        {
          label: "Claude Agent",
          message: "limited",
          failureCategory: "provider_api",
          retryable: true,
          retryAtMs: Date.now() + 45_000,
        },
      ],
    };

    const resetsCacheKey = async (identity: string, ctx: unknown) => {
      const { buildQuotaProviderStateCacheKey } = await import("../src/lib/quota-state.js");
      return buildQuotaProviderStateCacheKey("claude-agent", ctx as never, {
        resolvedAuthIdentity: identity as never,
      });
    };
    const persistedResets = async (cacheKey: string) => {
      const { getQuotaProviderStateCacheFilePath } = await import("../src/lib/quota-state.js");
      const stored = JSON.parse(
        await readFile(getQuotaProviderStateCacheFilePath("claude-agent", cacheKey), "utf-8"),
      ) as { result: { entries: Record<string, unknown>[] } };
      return stored.result.entries.filter((entry) => entry.rowKey === "claude-agent:resets");
    };
    // This suite resets the module registry, so the read outcome must be stamped by the same
    // quota-state instance the code under test is using - hence the module argument.
    type QuotaStateModule = typeof import("../src/lib/quota-state.js");
    /** A cycle whose optional saved-resets read made no request, so the provider has no row. */
    const skippedRead = (state: QuotaStateModule, entries: unknown[]) =>
      state.markClaudeAgentSavedResetsRead(
        { attempted: true, entries, errors: [] } as unknown as QuotaProviderResult,
        "skipped",
      );
    /** The same shape, from a cycle that asked and was told the account has no saved resets. */
    const measuredEmpty = (state: QuotaStateModule, entries: unknown[]) =>
      state.markClaudeAgentSavedResetsRead(
        { attempted: true, entries, errors: [] } as unknown as QuotaProviderResult,
        "measured",
      );

    it("retains the previous reset row across a rate-limited refresh", async () => {
      const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
      const provider = {
        id: "claude-agent",
        cachePolicy: { kind: "account-neutral" },
        fetch: vi
          .fn()
          .mockResolvedValueOnce({
            attempted: true,
            entries: [windowRow, resetsRow([{}])],
            errors: [],
          })
          .mockResolvedValueOnce(rateLimited),
      } as any;
      const ctx = createTestContext();
      await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
      const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
      expect(result.entries).toEqual([windowRow, resetsRow([{}])]);
    });

    it("drops expired credits from the retained reset row across a rate-limited refresh", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
          "../src/lib/quota-state.js"
        );
        __resetQuotaStateForTests();
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "account-neutral" },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([{ expiresAtIso: "2026-11-16T12:30:00.000Z" }, {}])],
              errors: [],
            })
            .mockResolvedValue(rateLimited),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
        vi.setSystemTime(Date.parse("2026-11-16T13:00:00Z"));
        const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
        expect(result.entries).toEqual([windowRow, resetsRow([{}])]);
      } finally {
        vi.useRealTimers();
      }
    });

    const failedRead = (state: QuotaStateModule, entries: unknown[]) =>
      state.markClaudeAgentSavedResetsRead(
        { attempted: true, entries, errors: [] } as unknown as QuotaProviderResult,
        "failed",
      );
    const rejectedRead = (state: QuotaStateModule, entries: unknown[]) =>
      state.markClaudeAgentSavedResetsRead(
        { attempted: true, entries, errors: [] } as unknown as QuotaProviderResult,
        "rejected",
      );

    it("carries a reset row across a restart when the next read failed", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const state = await import("../src/lib/quota-state.js");
        const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
          state;
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-j";
        const credit = { expiresAtIso: "2026-11-17T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            // The optional read failed without an inventory of its own.
            .mockResolvedValue(failedRead(state, [windowRow])),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const key = await resetsCacheKey(identity, ctx);

        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(fresh.entries).toEqual([windowRow, resetsRow([credit])]);
        expect(await persistedResets(key)).toEqual([resetsRow([credit])]);

        __resetQuotaStateForTests();
        const later = await readCachedProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(later.hit).toBe(true);
        if (later.hit) expect(later.result.entries).toEqual([windowRow, resetsRow([credit])]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never carries a reset row when the read was rejected as credentials", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const state = await import("../src/lib/quota-state.js");
        const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
          state;
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-k";
        // A credit with no expiry never lapses on its own: only the outcome can remove it.
        const credit = { expiresAtIso: "2099-01-01T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            .mockResolvedValue(rejectedRead(state, [windowRow])),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const key = await resetsCacheKey(identity, ctx);

        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(fresh.entries).toEqual([windowRow]);
        expect(await persistedResets(key)).toEqual([]);

        __resetQuotaStateForTests();
        const later = await readCachedProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(later.hit).toBe(true);
        if (later.hit) expect(later.result.entries).toEqual([windowRow]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops expired resets, and the row once none remain, from cached reads", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const { fetchQuotaProviderResult, readCachedProviderResult } = await import(
          "../src/lib/quota-state.js"
        );
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "account-neutral" },
          fetch: vi.fn(async () => ({
            attempted: true,
            entries: [
              windowRow,
              resetsRow([
                { expiresAtIso: "2026-11-16T12:30:00.000Z" },
                { expiresAtIso: "2026-11-17T00:00:00.000Z" },
                {},
              ]),
            ],
            errors: [],
          })),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 172_800_000 });

        vi.setSystemTime(Date.parse("2026-11-16T13:00:00Z"));
        const partial = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 172_800_000 });
        const row = partial.entries.find(
          (entry) => "rowKey" in entry && entry.rowKey === "claude-agent:resets",
        );
        expect(row).toMatchObject({
          value: "2 available",
          bankedResets: {
            availableCount: 2,
            credits: [{ expiresAtIso: "2026-11-17T00:00:00.000Z" }, {}],
          },
        });
        expect(provider.fetch).toHaveBeenCalledTimes(1);

        vi.setSystemTime(Date.parse("2026-11-18T00:00:00Z"));
        const cached = await readCachedProviderResult({ provider, ctx, ttlMs: 172_800_000 });
        const remaining = cached.hit
          ? cached.result.entries.find(
              (entry) => "rowKey" in entry && entry.rowKey === "claude-agent:resets",
            )
          : undefined;
        expect(cached.hit).toBe(true);
        expect(remaining).toMatchObject({ bankedResets: { availableCount: 1, credits: [{}] } });
      } finally {
        vi.useRealTimers();
      }
    });

    it("carries a measured reset row across a restart when the next cycle skips the read", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const state = await import("../src/lib/quota-state.js");
        const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
          state;
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-a";
        const credit = { expiresAtIso: "2026-11-17T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            // The next cycle's optional saved-resets read made no request, so it has no row.
            .mockResolvedValue(skippedRead(state, [windowRow])),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const key = await resetsCacheKey(identity, ctx);

        // A restart leaves the persisted copy as the only memory of the measured row.
        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(provider.fetch).toHaveBeenCalledTimes(2);
        expect(fresh.errors).toEqual([]);
        expect(fresh.entries).toEqual([windowRow, resetsRow([credit])]);
        expect(await persistedResets(key)).toEqual([resetsRow([credit])]);

        // The row is what the next process reads, with its original expiry.
        __resetQuotaStateForTests();
        const later = await readCachedProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(later.hit).toBe(true);
        if (later.hit) expect(later.result.entries).toEqual([windowRow, resetsRow([credit])]);
      } finally {
        vi.useRealTimers();
      }
    });

    // The next two tests are the same cycle reported two ways: only the read's outcome differs, so
    // dropping the marker would either resurrect a disproved row or lose a still-true one.
    it("drops a reset row whose account just measured no saved resets", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const state = await import("../src/lib/quota-state.js");
        const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
          state;
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-h";
        // A credit with no expiry never lapses on its own: only the measurement can remove it.
        const credit = { expiresAtIso: "2099-01-01T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            .mockResolvedValue(measuredEmpty(state, [windowRow])),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const key = await resetsCacheKey(identity, ctx);
        expect(await persistedResets(key)).toEqual([resetsRow([credit])]);

        // A restart leaves the persisted copy as the only memory of the measured row.
        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(fresh.errors).toEqual([]);
        expect(fresh.entries).toEqual([windowRow]);
        expect(await persistedResets(key)).toEqual([]);

        // Nothing brings it back on the next process's read either.
        __resetQuotaStateForTests();
        const later = await readCachedProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(later.hit).toBe(true);
        if (later.hit) expect(later.result.entries).toEqual([windowRow]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("carries a reset row across a restart while the cycle skipped the read", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const state = await import("../src/lib/quota-state.js");
        const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
          state;
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-i";
        const credit = { expiresAtIso: "2099-01-01T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            // No request was made this cycle, so the account said nothing about its inventory.
            .mockResolvedValue(skippedRead(state, [windowRow])),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const key = await resetsCacheKey(identity, ctx);

        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(fresh.errors).toEqual([]);
        expect(fresh.entries).toEqual([windowRow, resetsRow([credit])]);
        expect(await persistedResets(key)).toEqual([resetsRow([credit])]);

        __resetQuotaStateForTests();
        const later = await readCachedProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(later.hit).toBe(true);
        if (later.hit) expect(later.result.entries).toEqual([windowRow, resetsRow([credit])]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("carries only the unexpired credits of a reset row across a restart", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const state = await import("../src/lib/quota-state.js");
        const { __resetQuotaStateForTests, fetchQuotaProviderResult } = state;
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-b";
        const expiring = { expiresAtIso: "2026-11-16T12:30:00.000Z" };
        const live = { expiresAtIso: "2026-11-17T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([expiring, live, {}])],
              errors: [],
            })
            .mockResolvedValue(skippedRead(state, [windowRow])),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });

        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });

        expect(fresh.entries).toEqual([
          windowRow,
          {
            kind: "value",
            accounting: { ...TEST_ACCOUNTING, resultType: "status" },
            name: "Claude Agent Resets",
            group: "Claude Agent",
            label: "Resets:",
            rowKey: "claude-agent:resets",
            value: "2 available",
            bankedResets: { availableCount: 2, credits: [live, {}] },
          },
        ]);
        expect(await persistedResets(await resetsCacheKey(identity, ctx))).toMatchObject([
          { value: "2 available", bankedResets: { availableCount: 2, credits: [live, {}] } },
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a carried reset row once every credit has expired", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const state = await import("../src/lib/quota-state.js");
        const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
          state;
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-c";
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([{ expiresAtIso: "2026-11-16T12:30:00.000Z" }])],
              errors: [],
            })
            .mockResolvedValue(skippedRead(state, [windowRow])),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const key = await resetsCacheKey(identity, ctx);

        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(fresh.entries).toEqual([windowRow]);
        expect(await persistedResets(key)).toEqual([]);

        __resetQuotaStateForTests();
        const later = await readCachedProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(later.hit).toBe(true);
        if (later.hit) expect(later.result.entries).toEqual([windowRow]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never carries a reset row to another login's fresh measurement", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
          "../src/lib/quota-state.js"
        );
        __resetQuotaStateForTests();
        let identity = "opaque-claude-login-d";
        const credit = { expiresAtIso: "2026-11-17T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            .mockResolvedValue({ attempted: true, entries: [windowRow], errors: [] }),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const storedKey = await resetsCacheKey(identity, ctx);

        __resetQuotaStateForTests();
        identity = "opaque-claude-login-e";
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(fresh.entries).toEqual([windowRow]);
        expect(await persistedResets(await resetsCacheKey(identity, ctx))).toEqual([]);
        expect(await persistedResets(storedKey)).toEqual([resetsRow([credit])]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never carries a reset row past a credentials rejection that cleared the cache", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const {
          __resetQuotaStateForTests,
          fetchQuotaProviderResult,
          getQuotaProviderStateCacheFilePath,
        } = await import("../src/lib/quota-state.js");
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-f";
        const credit = { expiresAtIso: "2026-11-17T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            .mockResolvedValueOnce({
              attempted: true,
              entries: [],
              errors: [
                { label: "Claude Agent", message: "HTTP 401", failureCategory: "credentials" },
              ],
            })
            .mockResolvedValue({ attempted: true, entries: [windowRow], errors: [] }),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        const key = await resetsCacheKey(identity, ctx);
        expect(await persistedResets(key)).toHaveLength(1);

        vi.setSystemTime(Date.parse("2026-11-16T12:10:00Z"));
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
        // The rejection proves the account may have changed, so nothing of it survives to carry.
        await expect(
          access(getQuotaProviderStateCacheFilePath("claude-agent", key)),
        ).rejects.toMatchObject({ code: "ENOENT" });

        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const fresh = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(fresh.entries).toEqual([windowRow]);
        expect(await persistedResets(key)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the retained reset row through a rate-limited cycle and replaces it on a fresh measurement", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(Date.parse("2026-11-16T12:00:00Z"));
        const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
          "../src/lib/quota-state.js"
        );
        __resetQuotaStateForTests();
        const identity = "opaque-claude-login-g";
        const credit = { expiresAtIso: "2026-11-17T00:00:00.000Z" };
        const provider = {
          id: "claude-agent",
          cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
          fetch: vi
            .fn()
            .mockResolvedValueOnce({
              attempted: true,
              entries: [windowRow, resetsRow([credit])],
              errors: [],
            })
            .mockResolvedValueOnce(rateLimited)
            .mockResolvedValue({ attempted: true, entries: [windowRow], errors: [] }),
        } as any;
        const ctx = createTestContext();
        await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });

        __resetQuotaStateForTests();
        vi.setSystemTime(Date.parse("2026-11-16T13:05:00Z"));
        const limited = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 3_600_000 });
        expect(limited.entries).toEqual([windowRow, resetsRow([credit])]);
        expect(await persistedResets(await resetsCacheKey(identity, ctx))).toEqual([
          resetsRow([credit]),
        ]);

        // A later fresh measurement that reports no saved resets owns the inventory and drops
        // the retained row.
        vi.setSystemTime(Date.parse("2026-11-16T13:06:00Z"));
        const recovered = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
        expect(recovered.entries).toEqual([windowRow]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("merges missing last-good rows and preserves previous metadata on a partial transient failure", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    const row = (sourceId: string, name: string, percentRemaining: number) => ({
      accounting: { ...TEST_ACCOUNTING, sourceId },
      name,
      percentRemaining,
    });
    const oldB = row("b", "B old", 40);
    const freshA = row("a", "A fresh", 55);
    const accounts = [
      { sourceId: "a", label: "Account A" },
      { sourceId: "b", label: "Account B" },
    ];
    const presentation = { classicStrategy: "preserve" as const };
    const rawDetails = [{ key: "raw_key", value: "raw value" }];
    const statusDetails = [{ key: "probe", value: "partial" }];
    const failure = {
      label: "B",
      message: "HTTP 429",
      sourceId: "b",
      failureCategory: "provider_api" as const,
      retryable: true,
      retryAtMs: Date.now() + 10_000,
    };
    const provider = {
      id: "partial-retention-metadata-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          accounts,
          planLabel: "Max",
          presentation,
          rawDetails,
          entries: [row("a", "A old", 70), oldB],
          errors: [],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [freshA],
          errors: [failure],
          statusDetails,
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const partial = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    expect(partial.entries).toEqual([freshA, oldB]);
    expect(partial.accounts).toEqual(accounts);
    expect(partial.planLabel).toBe("Max");
    expect(partial.presentation).toEqual(presentation);
    expect(partial.rawDetails).toEqual(rawDetails);
    expect(partial.statusDetails).toEqual(statusDetails);
    expect(partial.errors).toEqual([failure]);
  });

  it("retains only unscoped last-good rows for an unscoped failure with partial entries", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    const unscopedOld = { accounting: TEST_ACCOUNTING, name: "Fallback old", percentRemaining: 20 };
    const scopedOld = {
      accounting: { ...TEST_ACCOUNTING, sourceId: "a" },
      name: "A old",
      percentRemaining: 30,
    };
    const fresh = {
      accounting: { ...TEST_ACCOUNTING, sourceId: "a" },
      name: "A fresh",
      percentRemaining: 50,
    };
    const failure = {
      label: "Provider",
      message: "HTTP 429",
      failureCategory: "provider_api" as const,
      retryable: true,
      retryAtMs: Date.now() + 10_000,
    };
    const provider = {
      id: "unscoped-partial-retention-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [unscopedOld, scopedOld], errors: [] })
        .mockResolvedValueOnce({ attempted: true, entries: [fresh], errors: [failure] }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const partial = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });

    // The fresh scoped row wins; a scoped previous row is not part of the failed unscoped scope.
    expect(partial.entries).toEqual([fresh, unscopedOld]);
  });

  it("keeps the persisted last-good cache on a transient failure that carries entries and removes it on credentials", async () => {
    const {
      __resetQuotaStateForTests,
      fetchQuotaProviderResult,
      buildQuotaProviderStateCacheKey,
      getQuotaProviderStateCacheFilePath,
    } = await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();
    const lastGood = { accounting: TEST_ACCOUNTING, name: "Last good", percentRemaining: 72 };
    const provider = {
      id: "persisted-transient-entries-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({ attempted: true, entries: [lastGood], errors: [] })
        // Same row identity: nothing to retain, so the error-bearing snapshot stays in memory only.
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Last good", percentRemaining: 50 }],
          errors: [
            { label: "Provider", message: "request timed out", failureCategory: "provider_api" },
          ],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Last good", percentRemaining: 30 }],
          errors: [{ label: "Provider", message: "HTTP 401", failureCategory: "credentials" }],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const key = buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = getQuotaProviderStateCacheFilePath(provider.id, key);

    const failed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    expect(failed.entries).toEqual([
      { accounting: TEST_ACCOUNTING, name: "Last good", percentRemaining: 50 },
    ]);
    const persisted = JSON.parse(await readFile(path, "utf-8"));
    expect(persisted.result.entries).toEqual([lastGood]);

    const rejected = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    expect(rejected.entries[0]).toMatchObject({ percentRemaining: 30 });
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("revalidates partial rate-limit results even without matching old rows", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const provider = {
      id: "partial-rate-limit-test",
      cachePolicy: { kind: "account-neutral" },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "A", percentRemaining: 55 }],
          errors: [
            { label: "B", message: "HTTP 429", sourceId: "b", retryAtMs: Date.now() + 1000 },
          ],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Recovered", percentRemaining: 55 }],
          errors: [],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const recovered = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(recovered.entries[0]?.name).toBe("Recovered");
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  it("builds a provider cache key that ignores formatStyle-like extras", async () => {
    const { buildQuotaProviderStateCacheKey } = await import("../src/lib/quota-state.js");
    const base = createTestContext();

    const singleWindowKey = buildQuotaProviderStateCacheKey("synthetic", {
      ...base,
      config: { ...base.config, formatStyle: "singleWindow" },
    } as any);
    const allWindowsKey = buildQuotaProviderStateCacheKey("synthetic", {
      ...base,
      config: { ...base.config, formatStyle: "allWindows" },
    } as any);

    expect(singleWindowKey).toBe(allWindowsKey);
  });

  it("keeps the latest live-local snapshot available to export cache reads", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
      await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();
    const provider = {
      id: "cursor",
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Cursor", percentRemaining: 72 }],
          errors: [],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Cursor", percentRemaining: 64 }],
          errors: [],
        }),
    } as any;
    const ctx = createTestContext();

    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, bypassCache: true });
    const cached = await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(provider.fetch).toHaveBeenCalledTimes(2);
    expect(cached).toMatchObject({
      hit: true,
      result: { entries: [{ name: "Cursor", percentRemaining: 64 }] },
    });
  });

  it("fails closed for missing policies while requiring account-neutral reuse to be explicit", async () => {
    const quotaState = await import("../src/lib/quota-state.js");
    quotaState.__resetQuotaStateForTests();
    const ctx = createTestContext();
    let missingFetchCount = 0;
    const missingPolicyProvider = {
      id: "missing-policy",
      isAvailable: vi.fn(),
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: TEST_ACCOUNTING,
            name: `missing-${++missingFetchCount}`,
            percentRemaining: 50,
          },
        ],
        errors: [],
      })),
    } as any;

    const missingFirst = await quotaState.fetchQuotaProviderResult({
      provider: missingPolicyProvider,
      ctx,
      ttlMs: 60_000,
    });
    const missingSecond = await quotaState.fetchQuotaProviderResult({
      provider: missingPolicyProvider,
      ctx,
      ttlMs: 60_000,
    });
    const latestForExport = await quotaState.readCachedProviderResult({
      provider: missingPolicyProvider,
      ctx,
      ttlMs: 60_000,
    });
    const sameIdDifferentInstance = await quotaState.readCachedProviderResult({
      provider: { ...missingPolicyProvider },
      ctx,
      ttlMs: 60_000,
    });
    const missingKey = quotaState.buildQuotaProviderStateCacheKey(missingPolicyProvider.id, ctx);
    const missingPath = quotaState.getQuotaProviderStateCacheFilePath(
      missingPolicyProvider.id,
      missingKey,
    );

    expect(missingFirst.entries[0]?.name).toBe("missing-1");
    expect(missingSecond.entries[0]?.name).toBe("missing-2");
    expect(missingPolicyProvider.fetch).toHaveBeenCalledTimes(2);
    expect(latestForExport).toMatchObject({
      hit: true,
      result: { entries: [{ name: "missing-2" }] },
    });
    expect(sameIdDifferentInstance).toEqual({ hit: false });
    await expect(access(missingPath)).rejects.toMatchObject({ code: "ENOENT" });

    const explicitProvider = {
      ...missingPolicyProvider,
      id: "explicit-account-neutral",
      cachePolicy: { kind: "account-neutral" as const },
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "explicit", percentRemaining: 75 }],
        errors: [],
      }),
    };
    await quotaState.fetchQuotaProviderResult({ provider: explicitProvider, ctx, ttlMs: 60_000 });
    await quotaState.fetchQuotaProviderResult({ provider: explicitProvider, ctx, ttlMs: 60_000 });
    const explicitKey = quotaState.buildQuotaProviderStateCacheKey(explicitProvider.id, ctx);
    const explicitPath = quotaState.getQuotaProviderStateCacheFilePath(
      explicitProvider.id,
      explicitKey,
    );

    expect(explicitProvider.fetch).toHaveBeenCalledTimes(1);
    await expect(access(explicitPath)).resolves.toBeUndefined();
  });

  it("uses Windows-safe deterministic filenames for nested and custom provider ids", async () => {
    const { getQuotaProviderStateCacheFilePath } = await import("../src/lib/quota-state.js");
    const nested = basename(
      getQuotaProviderStateCacheFilePath("quota-providers:custom/provider", "opaque-key"),
    );
    const repeated = basename(
      getQuotaProviderStateCacheFilePath("quota-providers:custom/provider", "opaque-key"),
    );
    const reserved = basename(getQuotaProviderStateCacheFilePath("CON", "opaque-key"));
    const canonical = basename(getQuotaProviderStateCacheFilePath("cursor", "opaque-key"));

    expect(nested).toBe(repeated);
    expect(nested).toMatch(/^provider-[a-f0-9]{64}-[a-f0-9]{64}\.json$/u);
    expect(
      [...nested].some(
        (character) => character.charCodeAt(0) < 32 || `<>:"/\\|?*`.includes(character),
      ),
    ).toBe(false);
    expect(reserved).toMatch(/^provider-[a-f0-9]{64}-[a-f0-9]{64}\.json$/u);
    expect(canonical).toMatch(/^cursor-[a-f0-9]{64}\.json$/u);
  });

  it("uses identical cache identity for alias-normalized and canonical definitions", async () => {
    const { buildQuotaProviderStateCacheKey } = await import("../src/lib/quota-state.js");
    const base = {
      id: "custom",
      mode: "remote-api",
      url: "https://provider.example/quota",
    };
    const alias = validateQuotaProviders([{ ...base, format: "accounting-v1" }]);
    const canonical = validateQuotaProviders([{ ...base, format: "quota-v1" }]);
    expect(alias.issues).toEqual([]);
    expect(canonical.issues).toEqual([]);

    const contextWith = (quotaProviders: NonNullable<typeof canonical.value>) => ({
      ...createTestContext(),
      config: { ...createTestContext().config, quotaProviders },
    });
    expect(buildQuotaProviderStateCacheKey("quota-providers", contextWith(alias.value!))).toBe(
      buildQuotaProviderStateCacheKey("quota-providers", contextWith(canonical.value!)),
    );
  });

  it("includes the normalized json-v1 adapter in cache identity", async () => {
    const { buildQuotaProviderStateCacheKey } = await import("../src/lib/quota-state.js");
    const definition = (path: string) =>
      validateQuotaProviders([
        {
          id: "custom",
          mode: "remote-api",
          url: "https://provider.example/quota",
          format: "json-v1",
          adapter: {
            mappings: [
              {
                resultType: "usage",
                name: "Usage",
                metric: {
                  type: "value",
                  valueType: "used",
                  value: { path: [path] },
                },
              },
            ],
          },
        },
      ]).value!;
    const contextWith = (quotaProviders: ReturnType<typeof definition>) => ({
      ...createTestContext(),
      config: { ...createTestContext().config, quotaProviders },
    });

    expect(
      buildQuotaProviderStateCacheKey("quota-providers", contextWith(definition("used"))),
    ).not.toBe(
      buildQuotaProviderStateCacheKey("quota-providers", contextWith(definition("usage"))),
    );
  });

  it("uses the full ordered quota-provider configuration but never credentials in aggregate identity", async () => {
    const { buildQuotaProviderStateCacheKey } = await import("../src/lib/quota-state.js");
    const base = createTestContext();
    const first = {
      id: "first",
      providerId: "provider-one",
      label: "First",
      url: "https://one.example/accounting",
      format: "quota-v1",
      apiKeyEnv: "EXPLICIT_KEY",
      modelIds: ["provider-one/a", "provider-one/b"],
    };
    const second = {
      id: "second",
      providerId: "provider-two",
      label: "Second",
      url: "https://two.example/key",
      format: "openrouter-key-v1",
    };
    process.env.EXPLICIT_KEY = "credential-must-not-be-in-cache-key";
    try {
      const key = buildQuotaProviderStateCacheKey("quota-providers", {
        ...base,
        config: { ...base.config, quotaProviders: [first, second] },
      } as any);
      const reordered = buildQuotaProviderStateCacheKey("quota-providers", {
        ...base,
        config: { ...base.config, quotaProviders: [second, first] },
      } as any);
      const relabeled = buildQuotaProviderStateCacheKey("quota-providers", {
        ...base,
        config: {
          ...base.config,
          quotaProviders: [{ ...first, label: "Changed" }, second],
        },
      } as any);
      const modelReordered = buildQuotaProviderStateCacheKey("quota-providers", {
        ...base,
        config: {
          ...base.config,
          quotaProviders: [{ ...first, modelIds: ["provider-one/b", "provider-one/a"] }, second],
        },
      } as any);

      expect(key).toContain("EXPLICIT_KEY");
      expect(key).not.toContain("credential-must-not-be-in-cache-key");
      expect(new Set([key, reordered, relabeled, modelReordered]).size).toBe(4);
      expect(
        buildQuotaProviderStateCacheKey("synthetic", {
          ...base,
          config: { ...base.config, quotaProviders: [first] },
        } as any),
      ).toBe(
        buildQuotaProviderStateCacheKey("synthetic", {
          ...base,
          config: { ...base.config, quotaProviders: [second] },
        } as any),
      );
    } finally {
      delete process.env.EXPLICIT_KEY;
    }
  });

  it("isolates cache entries by opaque provider-scoped resolved auth", async () => {
    const { deriveResolvedAuthIdentity } = await import("../src/lib/resolved-auth-identity.js");
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    let credential = "account-one-credential";
    const provider = {
      id: "zai",
      isAvailable: vi.fn(),
      cachePolicy: {
        kind: "resolved-auth",
        resolveIdentity: () =>
          deriveResolvedAuthIdentity({
            providerId: "zai",
            principal: { kind: "credential", value: credential },
          }),
      },
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: TEST_ACCOUNTING,
            name: "Z.ai",
            percentRemaining: credential === "account-one-credential" ? 75 : 25,
          },
        ],
        errors: [],
      })),
    } as any;
    const ctx = createTestContext();

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const firstCached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    credential = "account-two-credential";
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first.entries[0]?.percentRemaining).toBe(75);
    expect(firstCached.entries[0]?.percentRemaining).toBe(75);
    expect(second.entries[0]?.percentRemaining).toBe(25);
    expect(provider.fetch).toHaveBeenCalledTimes(2);

    const cacheFiles = await readdir(
      `${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`,
    ).catch(() => []);
    if (!POSIX_IDENTITY_STORAGE) {
      expect(cacheFiles.filter((name) => name.startsWith("zai-"))).toEqual([]);
      return;
    }
    expect(cacheFiles).toHaveLength(2);
    expect(cacheFiles.join("\n")).not.toContain("account-one-credential");
    expect(cacheFiles.join("\n")).not.toContain("account-two-credential");
    for (const file of cacheFiles) {
      const persisted = await readFile(
        `${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state/${file}`,
        "utf8",
      );
      expect(persisted).not.toContain("account-one-credential");
      expect(persisted).not.toContain("account-two-credential");
      expect(persisted).not.toContain("rai1_");
      expect(persisted).not.toContain("rai1p_");
    }
  });

  it("keeps unrelated-provider credential changes out of a provider cache scope", async () => {
    const { deriveResolvedAuthIdentity } = await import("../src/lib/resolved-auth-identity.js");
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const providerACredential = "provider-a-account";
    let providerBCredential = "provider-b-account-one";
    const provider = {
      id: "provider-a",
      isAvailable: vi.fn(),
      cachePolicy: {
        kind: "resolved-auth",
        resolveIdentity: () =>
          deriveResolvedAuthIdentity({
            providerId: "provider-a",
            principal: { kind: "credential", value: providerACredential },
          }),
      },
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "A", percentRemaining: 80 }],
        errors: [],
      })),
    } as any;
    const ctx = createTestContext();

    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    providerBCredential = "provider-b-account-two";
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(providerACredential).toBe("provider-a-account");
    expect(providerBCredential).toBe("provider-b-account-two");
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("uses only the winning custom-provider credential in aggregate cache identity", async () => {
    const { PROVIDER_CACHE_POLICIES } = await import("../src/providers/cache-policies.js");
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const definition = {
      id: "custom-one",
      providerId: "provider-one",
      label: "Custom One",
      mode: "remote-api",
      url: "https://one.example/key",
      format: "openrouter-key-v1",
      apiKeyEnv: "CUSTOM_QUOTA_KEY",
    } as const;
    const ctx = {
      ...createTestContext(),
      client: {
        config: {
          providers: async () => ({ data: { providers: [{ id: "provider-one" }] } }),
          get: async () => ({ data: {} }),
        },
      },
      resolveRuntimeProviderIds: async () => new Set(["provider-one"]),
      config: { ...createTestContext().config, quotaProviders: [definition] },
    } as any;
    const provider = {
      id: "quota-providers",
      isAvailable: vi.fn(),
      cachePolicy: PROVIDER_CACHE_POLICIES["quota-providers"],
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: TEST_ACCOUNTING,
            name: "Custom",
            percentRemaining: process.env.CUSTOM_QUOTA_KEY === "account-one" ? 70 : 30,
          },
        ],
        errors: [],
      })),
    } as any;

    process.env.CUSTOM_QUOTA_KEY = "account-one";
    try {
      const initialIdentity = await provider.cachePolicy.resolveIdentity(ctx, {
        runtimeEligibleQuotaProviders: [definition],
      });
      const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      process.env.ZAI_API_KEY = "unrelated-account-change";
      const unrelatedChangeIdentity = await provider.cachePolicy.resolveIdentity(ctx, {
        runtimeEligibleQuotaProviders: [definition],
      });
      expect(unrelatedChangeIdentity).toBe(initialIdentity);
      const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      process.env.CUSTOM_QUOTA_KEY = "account-two";
      const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

      expect(first.entries[0]?.percentRemaining).toBe(70);
      expect(cached.entries[0]?.percentRemaining).toBe(70);
      expect(second.entries[0]?.percentRemaining).toBe(30);
      expect(provider.fetch).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.CUSTOM_QUOTA_KEY;
      delete process.env.ZAI_API_KEY;
    }
  });

  it("isolates aggregate cache entries for disjoint project provider catalogs", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    const definitions = [
      {
        id: "project-a-source",
        providerId: "project-a",
        label: "Project A",
        mode: "remote-api",
        url: "https://a.example/accounting",
        format: "quota-v1",
      },
      {
        id: "project-b-source",
        providerId: "project-b",
        label: "Project B",
        mode: "remote-api",
        url: "https://b.example/accounting",
        format: "quota-v1",
      },
    ];
    const provider = {
      id: "quota-providers",
      cachePolicy: PROVIDER_CACHE_POLICIES["quota-providers"],
      isAvailable: vi.fn(),
      fetch: vi.fn(async (_ctx: any, cacheContext: any) => {
        const name = cacheContext.runtimeEligibleQuotaProviders[0].providerId;
        return {
          attempted: true,
          entries: [
            {
              accounting: {
                ...TEST_ACCOUNTING,
                ownership: "user_configured",
              },
              name,
              percentRemaining: 50,
            },
          ],
          errors: [],
        };
      }),
    } as any;
    const contextFor = (providerId: string) => ({
      ...createTestContext(),
      client: {
        config: {
          providers: async () => ({ data: { providers: [{ id: providerId }] } }),
          get: async () => ({ data: {} }),
        },
      },
      resolveRuntimeProviderIds: async () => new Set([providerId]),
      config: {
        ...createTestContext().config,
        enabledProviders: "auto",
        quotaProviders: definitions,
      },
    });

    const projectA = await fetchQuotaProviderResult({
      provider,
      ctx: contextFor("project-a") as any,
      ttlMs: 60_000,
    });
    const projectB = await fetchQuotaProviderResult({
      provider,
      ctx: contextFor("project-b") as any,
      ttlMs: 60_000,
    });
    const projectAAgain = await fetchQuotaProviderResult({
      provider,
      ctx: contextFor("project-a") as any,
      ttlMs: 60_000,
    });

    expect(projectA.entries[0]?.name).toBe("project-a");
    expect(projectB.entries[0]?.name).toBe("project-b");
    expect(projectAAgain.entries[0]?.name).toBe("project-a");
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not persist an aggregate when runtime eligibility changes during fetch", async () => {
    const { PROVIDER_CACHE_POLICIES } = await import("../src/providers/cache-policies.js");
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const definitions = [
      {
        id: "project-a-source",
        providerId: "project-a",
        label: "Project A",
        mode: "remote-api",
        url: "https://a.example/accounting",
        format: "quota-v1",
      },
      {
        id: "project-b-source",
        providerId: "project-b",
        label: "Project B",
        mode: "remote-api",
        url: "https://b.example/accounting",
        format: "quota-v1",
      },
    ] as const;
    let availableProviderId = "project-a";
    let fetchCount = 0;
    const ctx = {
      ...createTestContext(),
      resolveRuntimeProviderIds: async () => new Set([availableProviderId]),
      config: { ...createTestContext().config, quotaProviders: definitions },
    } as any;
    const provider = {
      id: "quota-providers",
      isAvailable: vi.fn(),
      cachePolicy: PROVIDER_CACHE_POLICIES["quota-providers"],
      fetch: vi.fn(async (_ctx: any, cacheContext: any) => {
        const selected = cacheContext.runtimeEligibleQuotaProviders[0].providerId;
        fetchCount += 1;
        if (fetchCount === 1) availableProviderId = "project-b";
        return {
          attempted: true,
          entries: [
            {
              accounting: { ...TEST_ACCOUNTING, ownership: "user_configured" },
              name: selected,
              percentRemaining: 50,
            },
          ],
          errors: [],
        };
      }),
    } as any;

    const changedDuringFetch = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const stable = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(changedDuringFetch.entries[0]?.name).toBe("project-a");
    expect(stable.entries[0]?.name).toBe("project-b");
    expect(cached.entries[0]?.name).toBe("project-b");
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "win32")(
    "caches a Windows resolved-auth scope in memory without persisting it",
    async () => {
      const { deriveResolvedAuthIdentity, isProcessLocalResolvedAuthIdentity } = await import(
        "../src/lib/resolved-auth-identity.js"
      );
      const { fetchQuotaProviderResult, getQuotaProviderResultScope } = await import(
        "../src/lib/quota-state.js"
      );
      let credential = "account-credential";
      let fetchCount = 0;
      const provider = {
        id: "zai",
        isAvailable: vi.fn(),
        cachePolicy: {
          kind: "resolved-auth",
          resolveIdentity: () =>
            deriveResolvedAuthIdentity({
              providerId: "zai",
              principal: { kind: "credential", value: credential },
            }),
        },
        fetch: vi.fn(async () => ({
          attempted: true,
          entries: [
            {
              accounting: TEST_ACCOUNTING,
              name: `fresh-${++fetchCount}`,
              percentRemaining: 50,
            },
          ],
          errors: [],
        })),
      } as any;
      const ctx = createTestContext();

      const identity = await provider.cachePolicy.resolveIdentity();
      expect(identity).toMatch(/^rai1p_[A-Za-z0-9_-]{43}$/u);
      expect(isProcessLocalResolvedAuthIdentity(identity)).toBe(true);
      const firstScope = await getQuotaProviderResultScope(provider, ctx);
      expect(firstScope).toMatch(/^[a-f0-9]{64}$/u);

      const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      const cached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      expect(first.entries[0]?.name).toBe("fresh-1");
      expect(cached.entries[0]?.name).toBe("fresh-1");
      expect(provider.fetch).toHaveBeenCalledTimes(1);
      const zaiCacheFiles = (
        await readdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`).catch(
          () => [],
        )
      ).filter((name) => name.startsWith("zai-"));
      expect(zaiCacheFiles).toEqual([]);

      credential = "other-account-credential";
      expect(await getQuotaProviderResultScope(provider, ctx)).not.toBe(firstScope);
      const changed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      expect(changed.entries[0]?.name).toBe("fresh-2");
      expect(provider.fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("does not share aggregate cache state when the runtime provider catalog is unavailable", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    let fetchCount = 0;
    const provider = {
      id: "quota-providers",
      cachePolicy: PROVIDER_CACHE_POLICIES["quota-providers"],
      isAvailable: vi.fn(),
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: { ...TEST_ACCOUNTING, ownership: "user_configured" },
            name: `fresh-${++fetchCount}`,
            percentRemaining: 50,
          },
        ],
        errors: [],
      })),
    } as any;
    const ctx = {
      ...createTestContext(),
      client: {
        config: {
          providers: async () => {
            throw new Error("catalog unavailable");
          },
          get: async () => ({ data: {} }),
        },
      },
      resolveRuntimeProviderIds: async () => {
        throw new Error("catalog unavailable");
      },
      config: {
        ...createTestContext().config,
        quotaProviders: [
          {
            id: "remote-project",
            providerId: "remote-project",
            label: "Remote",
            mode: "remote-api",
            url: "https://remote.example/accounting",
            format: "quota-v1",
          },
        ],
      },
    } as any;

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first.entries[0]?.name).toBe("fresh-1");
    expect(second.entries[0]?.name).toBe("fresh-2");
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("retains remote child TTL caching without another runtime catalog lookup", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    const provider = {
      id: "quota-providers:remote-project",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [
          {
            accounting: { ...TEST_ACCOUNTING, ownership: "user_configured" },
            name: "Remote project",
            percentRemaining: 50,
          },
        ],
        errors: [],
      }),
    } as any;
    const providers = vi.fn(async () => {
      throw new Error("child cache must not resolve the runtime catalog");
    });
    const ctx = {
      ...createTestContext(),
      client: { config: { providers, get: async () => ({ data: {} }) } },
      config: {
        ...createTestContext().config,
        quotaProviders: [
          {
            id: "remote-project",
            providerId: "remote-project",
            label: "Remote",
            mode: "remote-api",
            url: "https://remote.example/accounting",
            format: "quota-v1",
          },
        ],
      },
    } as any;

    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(providers).not.toHaveBeenCalled();
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("refreshes aggregates that have a runtime-eligible local definition", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    let fetchCount = 0;
    const provider = {
      id: "quota-providers",
      cachePolicy: PROVIDER_CACHE_POLICIES["quota-providers"],
      isAvailable: vi.fn(),
      fetch: vi.fn(async () => {
        fetchCount += 1;
        return {
          attempted: true,
          entries: [
            {
              accounting: {
                resultType: "rate_limit",
                acquisitionMethod: "local_estimation",
                ownership: "user_configured",
                authority: "locally_derived",
              },
              name: "Local",
              percentRemaining: 100 - fetchCount,
            },
          ],
          errors: [],
        };
      }),
    } as any;
    const ctx = {
      ...createTestContext(),
      client: {
        config: {
          providers: async () => ({ data: { providers: [{ id: "local-project" }] } }),
          get: async () => ({ data: {} }),
        },
      },
      config: {
        ...createTestContext().config,
        enabledProviders: "auto",
        quotaProviders: [
          {
            id: "local-project",
            providerId: "local-project",
            label: "Local",
            mode: "local-estimate",
            windows: [{ id: "day", label: "Day", type: "utc-day", requestLimit: 10 }],
          },
        ],
      },
    } as any;

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(provider.fetch).toHaveBeenCalledTimes(2);
    expect(first.entries[0]?.percentRemaining).toBe(99);
    expect(second.entries[0]?.percentRemaining).toBe(98);
  });

  it("returns cache-owned clones for repeated non-live provider reads", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [
          {
            accounting: TEST_ACCOUNTING,
            name: "Synthetic Weekly",
            group: "Synthetic",
            label: "Weekly:",
            percentRemaining: 84,
            right: "$8/$50",
            resetTimeIso: "2026-04-21T18:00:00.000Z",
          },
        ],
        errors: [],
        presentation: {
          singleWindowShowRight: true,
        },
      }),
    } as any;

    const first = await fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });
    const firstEntry = first.entries[0] as any;
    firstEntry.right = "$0/$1";
    firstEntry.percentRemaining = 1;
    firstEntry.accounting.resultType = "status";

    const second = await fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });

    expect(second).toEqual({
      attempted: true,
      entries: [
        {
          accounting: TEST_ACCOUNTING,
          name: "Synthetic Weekly",
          group: "Synthetic",
          label: "Weekly:",
          percentRemaining: 84,
          right: "$8/$50",
          resetTimeIso: "2026-04-21T18:00:00.000Z",
        },
      ],
      errors: [],
      presentation: {
        singleWindowShowRight: true,
      },
    });
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("accepts all four entry variants and isolates every nested cache clone", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    const entries = [
      {
        accounting: { ...TEST_ACCOUNTING, resultType: "budget" },
        kind: "percent",
        name: "Monthly budget",
        percentRemaining: 75,
        semantic: {
          metric: { kind: "window", window: "month" },
          prominence: "primary",
        },
        basis: {
          used: {
            quantity: { decimal: "25.00", unit: { kind: "currency", code: "USD" } },
            authority: "provider_reported",
          },
          limit: {
            quantity: { decimal: "100", unit: { kind: "currency", code: "USD" } },
            authority: "user_configured",
          },
          remaining: {
            quantity: { decimal: "75", unit: { kind: "currency", code: "USD" } },
            authority: "locally_derived",
          },
        },
      },
      {
        accounting: { ...TEST_ACCOUNTING, resultType: "status" },
        kind: "value",
        name: "Legacy status",
        value: "Active",
      },
      {
        accounting: { ...TEST_ACCOUNTING, resultType: "balance" },
        kind: "quantity",
        name: "Balance",
        semantic: {
          metric: { kind: "component", component: "current_balance" },
          prominence: "supplementary",
        },
        quantity: { decimal: "42.500", unit: { kind: "currency", code: "USD" } },
      },
      {
        accounting: { ...TEST_ACCOUNTING, resultType: "status" },
        kind: "boolean",
        name: "Auto-reload",
        semantic: {
          metric: { kind: "component", component: "auto_reload" },
          prominence: "supplementary",
        },
        value: true,
      },
    ] as const;
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({ attempted: true, entries, errors: [] }),
    } as any;
    const ctx = createTestContext();

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    (first.entries[0] as any).semantic.metric.window = "day";
    (first.entries[0] as any).basis.limit.quantity.decimal = "1";
    (first.entries[0] as any).basis.limit.quantity.unit.code = "CNY";
    (first.entries[2] as any).quantity.decimal = "0";
    (first.entries[3] as any).value = false;

    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(second.entries).toEqual(entries);
    expect((second.entries[0] as any).semantic).not.toBe(entries[0].semantic);
    expect((second.entries[0] as any).basis.limit.quantity).not.toBe(
      entries[0].basis.limit.quantity,
    );
    expect((second.entries[2] as any).quantity).not.toBe(entries[2].quantity);
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight fetch and returns independent snapshots", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    let resolveFetch!: (value: unknown) => void;
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      ),
    } as any;
    const ctx = createTestContext();

    const firstPromise = fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const secondPromise = fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await vi.waitFor(() => expect(provider.fetch).toHaveBeenCalledTimes(1));
    resolveFetch({
      attempted: true,
      entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 80 }],
      errors: [],
    });
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.entries[0]).not.toBe(second.entries[0]);
  });

  it("forces an account-scoped refresh and deduplicates equivalent refreshes", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    let finish!: (value: unknown) => void;
    const provider = {
      id: "refresh-test",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Test", percentRemaining: 80 }],
          errors: [],
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        ),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const first = fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true });
    const second = fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true });
    await vi.waitFor(() => expect(provider.fetch).toHaveBeenCalledTimes(2));
    finish({
      attempted: true,
      entries: [{ accounting: TEST_ACCOUNTING, name: "Test", percentRemaining: 40 }],
      errors: [],
    });
    expect((await first).entries[0]).toMatchObject({ percentRemaining: 40 });
    expect((await second).entries[0]).toMatchObject({ percentRemaining: 40 });
    expect(
      (await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 })).entries[0],
    ).toMatchObject({ percentRemaining: 40 });
  });

  it("marks direct forced fetches even when account identity is unavailable", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const { QUOTA_FORCE_REFRESH } = await import("../src/lib/entries.js");
    const observed: unknown[] = [];
    const provider = {
      id: "unresolved-refresh",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => null },
      isAvailable: vi.fn(),
      fetch: async (ctx: any) => {
        observed.push(ctx.operationCache?.get(QUOTA_FORCE_REFRESH));
        return { attempted: true, entries: [], errors: [] };
      },
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true });
    expect(observed).toEqual([true]);
    expect(ctx.operationCache).toBeUndefined();
  });

  it("does not let an ordinary request overtake a waiting forced refresh", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    const { QUOTA_FORCE_REFRESH } = await import("../src/lib/entries.js");
    __resetQuotaStateForTests();
    let releaseFirst!: (value: any) => void;
    let releaseSecond!: (value: any) => void;
    let releaseScope!: () => void;
    let forcedScopes = 0;
    const provider = {
      id: "refresh-overtake",
      cachePolicy: {
        kind: "resolved-auth",
        resolveIdentity: async (ctx: any) => {
          if (ctx.operationCache?.get(QUOTA_FORCE_REFRESH) && ++forcedScopes === 2) {
            await new Promise<void>((resolve) => {
              releaseScope = resolve;
            });
          }
          return "account-a";
        },
      },
      fetch: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseFirst = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseSecond = resolve;
            }),
        )
        .mockImplementation(async (ctx: any) => ({
          attempted: true,
          entries: [],
          errors: [],
          forced: ctx.operationCache?.get(QUOTA_FORCE_REFRESH),
        })),
    } as any;
    const ctx = createTestContext();
    const result = { attempted: true, entries: [], errors: [] };
    const first = fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    const forced = fetchQuotaProviderResult({ provider, ctx, ttlMs: 0, forceRefresh: true });
    await vi.waitFor(() => expect(forcedScopes).toBe(1));
    releaseFirst(result);
    await first;
    await vi.waitFor(() => expect(releaseScope).toBeDefined());
    const ordinary = fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    await vi.waitFor(() => expect(releaseSecond).toBeDefined());
    releaseScope();
    releaseSecond(result);
    await ordinary;
    await forced;
    expect(provider.fetch).toHaveBeenCalledTimes(3);
    expect(provider.fetch.mock.calls[2][0].operationCache.get(QUOTA_FORCE_REFRESH)).toBe(true);
  });

  it("retains a thrown forced refresh's last good measurement as stale and retries", async () => {
    const { fetchQuotaProviderResult, readCachedProviderResult, __resetQuotaStateForTests } =
      await import("../src/lib/quota-state.js");
    let identity = "account-a";
    const provider = {
      id: "thrown-forced-failure",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "A", percentRemaining: 80 }],
          errors: [],
        })
        .mockRejectedValueOnce(new Error("provider failed"))
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "A recovered", percentRemaining: 40 }],
          errors: [],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    __resetQuotaStateForTests();
    await expect(
      fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true }),
    ).rejects.toThrow("provider failed");
    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toMatchObject({
      hit: true,
      result: { entries: [{ name: "A", percentRemaining: 80 }] },
    });
    identity = "account-b";
    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toEqual({
      hit: false,
    });
    identity = "account-a";
    expect(
      (await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 })).entries[0],
    ).toMatchObject({ name: "A recovered" });
    expect(provider.fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps the persisted last measurement when a cooldown outlives the process", async () => {
    const { fetchQuotaProviderResult, __resetQuotaStateForTests } = await import(
      "../src/lib/quota-state.js"
    );
    let attempts = 0;
    const provider = {
      id: "cooldown-survives-restart",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => "account-a" },
      fetch: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            attempted: true,
            entries: [{ accounting: TEST_ACCOUNTING, name: "Weekly", percentRemaining: 62 }],
            errors: [],
          };
        }
        // A cooldown makes no request; the 429 it remembers was raised before this process.
        return {
          attempted: false,
          entries: [],
          errors: [
            {
              label: "Claude Agent",
              message: "Anthropic OAuth usage probe paused after HTTP 429; retry in 120s.",
              failureCategory: "provider_api",
              attemptOutcome: "cooldown",
              retryAtMs: Date.now() + 120_000,
            },
          ],
        };
      }),
    } as any;
    const ctx = createTestContext();
    // The restart outlasts the 1 ms reuse window the second call asks for. Two reads inside
    // one millisecond would instead take the copy the first call just wrote as still fresh
    // and never reach the expiry path this test is about.
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    now += 1_000;
    // A restart: the in-memory stores are gone, the persisted cache is not, and the
    // cooldown it must not replace is still running.
    __resetQuotaStateForTests();
    const duringCooldown = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 1 });

    expect(duringCooldown.entries).toMatchObject([{ name: "Weekly", percentRemaining: 62 }]);
    expect(duringCooldown.errors).toHaveLength(1);
  });

  it("keeps that measurement through a second restart, dated by when it was measured", async () => {
    const { fetchQuotaProviderResult, quotaResultMeasuredAtMs, __resetQuotaStateForTests } =
      await import("../src/lib/quota-state.js");
    let attempts = 0;
    const provider = {
      id: "cooldown-two-restarts",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => "account-a" },
      fetch: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            attempted: true,
            entries: [{ accounting: TEST_ACCOUNTING, name: "Weekly", percentRemaining: 41 }],
            errors: [],
          };
        }
        return {
          attempted: false,
          entries: [],
          errors: [
            {
              label: "Claude Agent",
              message: "Probe paused; retry in 120s.",
              failureCategory: "provider_api",
              attemptOutcome: "cooldown",
              retryAtMs: Date.now() + 120_000,
            },
          ],
        };
      }),
    } as any;
    const ctx = createTestContext();
    // The restarts outlast the 1 ms reuse window each later call asks for; two reads inside
    // one millisecond would take the copy the first call just wrote as still fresh.
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const measured = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const measuredAtMs = quotaResultMeasuredAtMs(measured);
    expect(measuredAtMs).toBeDefined();
    now += 1_000;

    // Two restarts inside the same cooldown: a process-local store would be gone
    // twice over, so only the persisted entry can still answer the second one.
    __resetQuotaStateForTests();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 1 });
    __resetQuotaStateForTests();
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 1 });

    expect(second.entries).toMatchObject([{ name: "Weekly", percentRemaining: 41 }]);
    expect(second.errors).toHaveLength(1);
    // The row is the same measurement: it is not re-dated as a fresh observation.
    expect(quotaResultMeasuredAtMs(second)).toBe(measuredAtMs);
  });

  it("never reattaches a persisted measurement after a credentials rejection", async () => {
    const { fetchQuotaProviderResult, __resetQuotaStateForTests } = await import(
      "../src/lib/quota-state.js"
    );
    let attempts = 0;
    const provider = {
      id: "rejected-after-restart",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => "account-a" },
      fetch: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            attempted: true,
            entries: [{ accounting: TEST_ACCOUNTING, name: "Weekly", percentRemaining: 62 }],
            errors: [],
          };
        }
        return {
          attempted: true,
          entries: [],
          errors: [
            {
              label: "Claude Agent",
              message: "Claude sign-in could not be used.",
              failureCategory: "credentials",
            },
          ],
        };
      }),
    } as any;
    const ctx = createTestContext();
    // The restart outlasts the 1 ms reuse window the second call asks for; two reads inside
    // one millisecond would take the copy the first call just wrote as still fresh.
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    now += 1_000;
    __resetQuotaStateForTests();

    const rejected = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 1 });

    expect(rejected.entries).toEqual([]);
    expect(rejected.errors).toHaveLength(1);
  });

  it("never reattaches another login's persisted measurement", async () => {
    const { fetchQuotaProviderResult, __resetQuotaStateForTests } = await import(
      "../src/lib/quota-state.js"
    );
    let identity = "account-a";
    let attempts = 0;
    const provider = {
      id: "switch-after-restart",
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
      fetch: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            attempted: true,
            entries: [{ accounting: TEST_ACCOUNTING, name: "Weekly", percentRemaining: 62 }],
            errors: [],
          };
        }
        return {
          attempted: false,
          entries: [],
          errors: [
            {
              label: "Claude Agent",
              message: "Anthropic OAuth usage probe paused after HTTP 429; retry in 120s.",
              failureCategory: "provider_api",
              attemptOutcome: "cooldown",
              retryAtMs: Date.now() + 120_000,
            },
          ],
        };
      }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    __resetQuotaStateForTests();
    identity = "account-b";

    const otherLogin = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 1 });

    expect(otherLogin.entries).toEqual([]);
    expect(otherLogin.errors).toHaveLength(1);
  });

  it("does not let a delayed disk read overwrite a failed refresh's stale cache", async () => {
    let pauseRead = false;
    let releaseRead!: () => void;
    let signalRead!: () => void;
    const paused = new Promise<void>((resolve) => {
      signalRead = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>();
      return {
        ...actual,
        readFile: async (...args: Parameters<typeof actual.readFile>) => {
          const data = await actual.readFile(...args);
          if (pauseRead && String(args[0]).includes("delayed-disk-read-")) {
            pauseRead = false;
            signalRead();
            await resume;
          }
          return data;
        },
      };
    });
    try {
      const { fetchQuotaProviderResult, readCachedProviderResult, __resetQuotaStateForTests } =
        await import("../src/lib/quota-state.js");
      const provider = {
        id: "delayed-disk-read",
        cachePolicy: { kind: "account-neutral" },
        fetch: vi
          .fn()
          .mockResolvedValueOnce({
            attempted: true,
            entries: [{ accounting: TEST_ACCOUNTING, name: "old", percentRemaining: 80 }],
            errors: [],
          })
          .mockRejectedValueOnce(new Error("failed"))
          .mockResolvedValueOnce({
            attempted: true,
            entries: [{ accounting: TEST_ACCOUNTING, name: "new", percentRemaining: 40 }],
            errors: [],
          }),
      } as any;
      const ctx = createTestContext();
      await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      __resetQuotaStateForTests();
      pauseRead = true;
      const pendingRead = readCachedProviderResult({ provider, ctx, ttlMs: 60_000 });
      await paused;
      await expect(
        fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true }),
      ).rejects.toThrow("failed");
      releaseRead();
      await pendingRead;
      const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
      expect(result.entries[0]?.name).toBe("new");
      expect(provider.fetch).toHaveBeenCalledTimes(3);
    } finally {
      releaseRead();
      vi.doUnmock("node:fs/promises");
    }
  });

  it("removes a failed forced refresh's fresh provider cache without writing an unused stale file", async () => {
    const {
      fetchQuotaProviderResult,
      readCachedProviderResult,
      buildQuotaProviderStateCacheKey,
      getQuotaProviderStateCacheFilePath,
      __resetQuotaStateForTests,
    } = await import("../src/lib/quota-state.js");
    const provider = {
      id: "forced-failure",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Test", percentRemaining: 80 }],
          errors: [],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [],
          errors: [{ label: "Test", message: "failed" }],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Test", percentRemaining: 40 }],
          errors: [],
        }),
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const path = getQuotaProviderStateCacheFilePath(
      provider.id,
      buildQuotaProviderStateCacheKey(provider.id, ctx),
    );
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true });
    await expect(access(`${path}.stale`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toEqual({
      hit: false,
    });
    __resetQuotaStateForTests();
    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toEqual({
      hit: false,
    });
    expect(
      (await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 })).entries[0],
    ).toMatchObject({ percentRemaining: 40 });
  });

  it("waits for an older failed poll before starting a forced refresh", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    let finishPoll!: (value: unknown) => void;
    const provider = {
      id: "refresh-overlap",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishPoll = resolve;
            }),
        )
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Test", percentRemaining: 40 }],
          errors: [],
        }),
    } as any;
    const ctx = createTestContext();
    const poll = fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    await vi.waitFor(() => expect(provider.fetch).toHaveBeenCalledTimes(1));
    const retry = fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true });
    finishPoll({ attempted: true, entries: [], errors: [{ label: "Test", message: "HTTP 429" }] });
    expect((await poll).errors).toHaveLength(1);
    expect((await retry).entries[0]).toMatchObject({ percentRemaining: 40 });
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("honors the real Anthropic Retry-After cooldown during forced refresh", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const { queryAnthropicQuotaWithOAuth } = await import("../src/lib/anthropic.js");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("limited", { status: 429, headers: { "Retry-After": "300" } }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ five_hour: { utilization: 10 }, seven_day: { utilization: 20 } }),
          { status: 200 },
        ),
      );
    const provider = {
      id: "cooldown-test",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: async () => {
        const quota = await queryAnthropicQuotaWithOAuth("quota-state-cooldown-test-token");
        return quota?.success
          ? {
              attempted: true,
              entries: [{ accounting: TEST_ACCOUNTING, name: "Test", percentRemaining: 90 }],
              errors: [],
            }
          : { attempted: true, entries: [], errors: [{ label: "Test", message: "limited" }] };
      },
    } as any;
    const ctx = createTestContext();
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true });
    expect(network).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1_300_001);
    const recovered = await fetchQuotaProviderResult({
      provider,
      ctx,
      ttlMs: 60_000,
      forceRefresh: true,
    });
    expect(network).toHaveBeenCalledTimes(2);
    expect(recovered.entries).toHaveLength(1);
  });

  it("clears a thrown fetch from the in-flight slot", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 80 }],
          errors: [],
        }),
    } as any;
    const ctx = createTestContext();

    await expect(fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 })).rejects.toThrow(
      "boom",
    );
    await expect(fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 })).resolves.toMatchObject(
      {
        entries: [{ percentRemaining: 80 }],
      },
    );
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("publishes authoritative cache timestamps and retires superseded bypass snapshots", async () => {
    const callbacks = new Map<string, (result: { observe(value: number): void }) => void>();
    const collectMetric = (name: string) => {
      const values: number[] = [];
      callbacks.get(name)?.({ observe: (value) => values.push(value) });
      return values;
    };
    const telemetry = await import("../src/lib/quota-telemetry.js");
    telemetry.__resetQuotaTelemetryForTests();
    telemetry.__setQuotaTelemetryApiLoaderForTests(async () => ({
      metrics: {
        getMeter: () => ({
          createObservableGauge: (name: string) => ({
            addCallback: (callback: (result: { observe(value: number): void }) => void) => {
              callbacks.set(name, callback);
            },
            removeCallback: () => {},
          }),
        }),
      },
    }));

    const quotaState = await import("../src/lib/quota-state.js");
    quotaState.__resetQuotaStateForTests();
    const ctx = createTestContext();
    ctx.config.telemetryToken = telemetry.configureQuotaTelemetry({
      owner: ctx.client,
      enabled: true,
      identity: "cache-integration",
    });
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 50 }],
        errors: [],
      }),
    } as any;

    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await telemetry.__flushQuotaTelemetryInitializationForTests();
    const key = quotaState.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaState.getQuotaProviderStateCacheFilePath(provider.id, key);
    const persisted = JSON.parse(await (await import("fs/promises")).readFile(path, "utf8"));
    expect(persisted.version).toBe(3);
    expect(persisted.timestamp).toBe(1_000);
    expect(JSON.stringify(persisted)).not.toContain("telemetry");

    vi.mocked(Date.now).mockReturnValue(1_600);
    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    quotaState.__resetQuotaStateForTests();
    await quotaState.readCachedProviderResult({ provider, ctx, ttlMs: 60_000 });
    const ages: number[] = [];
    callbacks.get("opencode.quota.cache.age")?.({
      observe: (value) => ages.push(value),
    });
    expect(ages).toEqual([0.6]);
    expect(provider.fetch).toHaveBeenCalledTimes(1);

    provider.fetch.mockResolvedValueOnce({ attempted: true, entries: [], errors: [] });
    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    const consumedAfterClear: number[] = [];
    callbacks.get("opencode.quota.consumed")?.({
      observe: (value) => consumedAfterClear.push(value),
    });
    expect(consumedAfterClear).toEqual([]);

    provider.fetch.mockResolvedValueOnce({
      attempted: true,
      entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 25 }],
      errors: [],
    });
    await quotaState.fetchQuotaProviderResult({
      provider,
      ctx,
      ttlMs: 60_000,
      bypassCache: true,
    });
    expect(collectMetric("opencode.quota.cache.age")).toEqual([]);
    expect(collectMetric("opencode.quota.consumed")).toEqual([0.75]);

    provider.fetch.mockResolvedValueOnce({
      attempted: true,
      entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 75 }],
      errors: [],
    });
    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    expect(collectMetric("opencode.quota.consumed")).toEqual([0.25]);
    vi.mocked(Date.now).mockReturnValue(2_200);
    expect(collectMetric("opencode.quota.cache.age")).toEqual([0.6]);

    provider.fetch.mockResolvedValueOnce({
      attempted: true,
      entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 10 }],
      errors: [],
    });
    await quotaState.fetchQuotaProviderResult({
      provider,
      ctx,
      ttlMs: 60_000,
      bypassCache: true,
    });
    expect(collectMetric("opencode.quota.consumed")).toEqual([0.9]);
    expect(collectMetric("opencode.quota.cache.age")).toEqual([]);

    provider.fetch.mockResolvedValueOnce({ attempted: true, entries: [], errors: [] });
    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 0 });
    expect(collectMetric("opencode.quota.consumed")).toEqual([]);
    expect(collectMetric("opencode.quota.cache.age")).toEqual([]);

    telemetry.__resetQuotaTelemetryForTests();
  });

  it("replaces cached telemetry when auth identity fails closed, including empty results", async () => {
    const callbacks = new Map<
      string,
      (result: { observe(value: number, attributes?: Record<string, unknown>): void }) => void
    >();
    const collectMetric = (name: string) => {
      const values: number[] = [];
      callbacks.get(name)?.({ observe: (value) => values.push(value) });
      return values;
    };
    const telemetry = await import("../src/lib/quota-telemetry.js");
    telemetry.__resetQuotaTelemetryForTests();
    telemetry.__setQuotaTelemetryApiLoaderForTests(async () => ({
      metrics: {
        getMeter: () => ({
          createObservableGauge: (name: string) => ({
            addCallback: (
              callback: (result: {
                observe(value: number, attributes?: Record<string, unknown>): void;
              }) => void,
            ) => callbacks.set(name, callback),
            removeCallback: () => {},
          }),
        }),
      },
    }));

    const quotaState = await import("../src/lib/quota-state.js");
    quotaState.__resetQuotaStateForTests();
    const ctx = createTestContext();
    ctx.config.telemetryToken = telemetry.configureQuotaTelemetry({
      owner: ctx.client,
      enabled: true,
      identity: "identity-transition",
    });
    let resolvedIdentity: string | null = `rai1_${"d".repeat(43)}`;
    const provider = {
      id: "synthetic",
      cachePolicy: {
        kind: "resolved-auth",
        resolveIdentity: vi.fn(async () => resolvedIdentity),
      },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Cached", percentRemaining: 50 }],
          errors: [],
        })
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Uncached", percentRemaining: 25 }],
          errors: [],
        })
        .mockResolvedValueOnce({ attempted: true, entries: [], errors: [] }),
    } as any;

    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await telemetry.__flushQuotaTelemetryInitializationForTests();
    expect(collectMetric("opencode.quota.consumed")).toEqual([0.5]);
    expect(collectMetric("opencode.quota.cache.age")).toEqual([0]);

    resolvedIdentity = null;
    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(collectMetric("opencode.quota.consumed")).toEqual([0.75]);
    expect(collectMetric("opencode.quota.cache.age")).toEqual([]);

    await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(collectMetric("opencode.quota.consumed")).toEqual([]);
    expect(collectMetric("opencode.quota.cache.age")).toEqual([]);

    telemetry.__resetQuotaTelemetryForTests();
  });

  it("reuses cache v3 with accounting metadata across module resets", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
        errors: [
          {
            kind: "intentional-filter",
            label: "OpenRouter",
            message: "Skipped (current model: synthetic/default)",
          },
        ],
      }),
    } as any;

    await quotaStateA.fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });
    expect(provider.fetch).toHaveBeenCalledTimes(1);

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    const second = await quotaStateB.fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });

    expect(second).toEqual({
      attempted: true,
      entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
      errors: [
        {
          kind: "intentional-filter",
          label: "OpenRouter",
          message: "Skipped (current model: synthetic/default)",
        },
      ],
    });
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects cache v1 and legacy-only presentation fields without migration", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);
    const { getPackageVersion } = await import("../src/lib/version.js");
    const packageVersion = (await getPackageVersion()) ?? "unknown";

    await mkdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`, {
      recursive: true,
    });
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        packageVersion,
        key,
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
          errors: [],
          presentation: {
            classicDisplayName: "Synthetic",
            classicShowRight: true,
            classicStrategy: "preserve",
          },
        },
      }),
      "utf-8",
    );

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    const result = await quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(result).toEqual({
      attempted: true,
      entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
      errors: [],
    });
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("treats cache corruption as a miss and refetches live data", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);

    await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await writeFile(path, "{ definitely-not-json", "utf-8");

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    await quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps malformed JSON as a quiet cache miss without removing it before refetch", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    let resolveFetch: ((value: any) => void) | undefined;
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Cached", percentRemaining: 55 }],
          errors: [],
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFetch = resolve;
            }),
        ),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);

    await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await writeFile(path, "{ definitely-not-json", "utf-8");

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    const pending = quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await vi.waitFor(() => expect(provider.fetch).toHaveBeenCalledTimes(2));

    await expect(readFile(path, "utf-8")).resolves.toBe("{ definitely-not-json");

    resolveFetch?.({ attempted: false, entries: [], errors: [] });
    await pending;
  });

  it("removes a parsed structurally invalid cache entry before refetch", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    let resolveFetch: ((value: any) => void) | undefined;
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Cached", percentRemaining: 55 }],
          errors: [],
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFetch = resolve;
            }),
        ),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);

    await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await writeFile(path, JSON.stringify({ version: 3, key }), "utf-8");

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    const pending = quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await vi.waitFor(() => expect(provider.fetch).toHaveBeenCalledTimes(2));

    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });

    resolveFetch?.({ attempted: false, entries: [], errors: [] });
    await pending;
  });

  it("leaves a valid expired cache entry in place while refetching", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    let resolveFetch: ((value: any) => void) | undefined;
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi
        .fn()
        .mockResolvedValueOnce({
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Cached", percentRemaining: 55 }],
          errors: [],
        })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFetch = resolve;
            }),
        ),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);

    await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const persisted = JSON.parse(await readFile(path, "utf-8"));
    persisted.timestamp = Date.now() - 120_000;
    await writeFile(path, JSON.stringify(persisted), "utf-8");

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    const pending = quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await vi.waitFor(() => expect(provider.fetch).toHaveBeenCalledTimes(2));

    await expect(access(path)).resolves.toBeUndefined();
    expect(JSON.parse(await readFile(path, "utf-8")).timestamp).toBe(persisted.timestamp);

    resolveFetch?.({ attempted: false, entries: [], errors: [] });
    await pending;
  });

  it("keeps cache read and write failures nonfatal", async () => {
    const quotaState = await import("../src/lib/quota-state.js");
    quotaState.__resetQuotaStateForTests();
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Fresh", percentRemaining: 55 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaState.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaState.getQuotaProviderStateCacheFilePath(provider.id, key);
    await mkdir(path, { recursive: true });

    const first = await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const second = await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first.entries[0]?.name).toBe("Fresh");
    expect(second).toEqual(first);
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("treats cache package-version mismatches as a miss and refetches live data", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);

    await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await writeFile(
      path,
      JSON.stringify({
        version: 3,
        packageVersion: "0.0.0-stale-cache",
        key,
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 10 }],
          errors: [],
        },
      }),
      "utf-8",
    );

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    await quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("treats cache version mismatches as a miss and refetches live data", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 55 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);

    await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await writeFile(
      path,
      JSON.stringify({
        version: 999,
        key,
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 10 }],
          errors: [],
        },
      }),
      "utf-8",
    );

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    await quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not cache attempted provider results that contain only errors", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
      await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();

    const provider = {
      id: "anthropic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [],
        errors: [{ label: "Anthropic", message: "rate limited" }],
      }),
    } as any;
    const ctx = createTestContext();

    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(provider.fetch).toHaveBeenCalledTimes(2);
    await expect(readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).resolves.toEqual({
      hit: false,
    });
  });

  it("retries entry-bearing partial aggregates while preserving internal diagnostics", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    const provider = {
      id: "quota-providers",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [
          {
            accounting: {
              ...TEST_ACCOUNTING,
              ownership: "user_configured",
            },
            name: "Custom",
            percentRemaining: 50,
          },
        ],
        errors: [{ label: "Other", message: "request failed" }],
        statusDetails: [{ key: "balance_usd", value: "$42.50" }],
        rawDetails: [{ key: "usage_usd", value: "$2.50" }],
        diagnostics: [
          {
            sourceId: "custom",
            providerId: "provider-one",
            mode: "remote-api",
            format: "quota-v1",
            modelIds: null,
            apiKeyEnv: "EXPLICIT_KEY",
            selected: true,
            attempted: true,
            credentialSource: "explicit_env",
            outcome: "success",
            entryCount: 1,
            checkedPaths: ["env:EXPLICIT_KEY"],
            credentialDatabasePaths: ["/trusted/opencode.db"],
          },
        ],
      }),
    } as any;
    const ctx = {
      ...createTestContext(),
      resolveRuntimeProviderIds: async () => new Set(["provider-one"]),
      config: {
        ...createTestContext().config,
        quotaProviders: [
          {
            id: "custom",
            providerId: "provider-one",
            label: "Custom",
            mode: "remote-api",
            url: "https://one.example/accounting",
            format: "quota-v1",
            apiKeyEnv: "EXPLICIT_KEY",
          },
        ],
      },
    };

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    first.diagnostics![0]!.checkedPaths[0] = "mutated";
    first.statusDetails![0]!.value = "mutated";
    first.rawDetails![0]!.value = "mutated";
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(provider.fetch).toHaveBeenCalledTimes(2);
    expect(second.errors).toEqual([{ label: "Other", message: "request failed" }]);
    expect(second.diagnostics?.[0]?.checkedPaths).toEqual(["env:EXPLICIT_KEY"]);
    expect(second.statusDetails).toEqual([{ key: "balance_usd", value: "$42.50" }]);
    expect(second.rawDetails).toEqual([{ key: "usage_usd", value: "$2.50" }]);
  });

  it("rejects persisted diagnostics that use the deprecated format name", async () => {
    const quotaState = await import("../src/lib/quota-state.js");
    quotaState.__resetQuotaStateForTests();
    const definition = {
      id: "custom",
      providerId: "provider-one",
      label: "Custom",
      mode: "remote-api",
      url: "https://one.example/accounting",
      format: "quota-v1",
    } as const;
    const freshResult = {
      attempted: true,
      entries: [
        {
          accounting: {
            ...TEST_ACCOUNTING,
            ownership: "user_configured",
            sourceId: "custom",
          },
          name: "Fresh",
          percentRemaining: 90,
        },
      ],
      errors: [],
      diagnostics: [
        {
          sourceId: "custom",
          providerId: "provider-one",
          mode: "remote-api",
          format: "quota-v1",
          modelIds: null,
          apiKeyEnv: null,
          selected: true,
          attempted: true,
          credentialSource: "opencode_db",
          outcome: "success",
          entryCount: 1,
          checkedPaths: [],
          credentialDatabasePaths: [],
        },
      ],
    } as const;
    const provider = {
      id: "quota-providers",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue(freshResult),
    } as any;
    const ctx = {
      ...createTestContext(),
      config: {
        ...createTestContext().config,
        quotaProviders: [definition],
      },
    };
    const key = quotaState.buildQuotaProviderStateCacheKey(provider.id, ctx, {
      runtimeEligibleQuotaProviders: [],
    });
    const path = quotaState.getQuotaProviderStateCacheFilePath(provider.id, key);
    const { getPackageVersion } = await import("../src/lib/version.js");
    const packageVersion = (await getPackageVersion()) ?? "unknown";

    await mkdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`, {
      recursive: true,
    });
    await writeFile(
      path,
      JSON.stringify({
        version: 3,
        packageVersion,
        key,
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          ...freshResult,
          entries: [
            {
              accounting: {
                ...TEST_ACCOUNTING,
                ownership: "user_configured",
                sourceId: "custom",
              },
              name: "Stale",
              percentRemaining: 10,
            },
          ],
          diagnostics: [
            {
              ...freshResult.diagnostics[0],
              format: "accounting-v1",
            },
          ],
        },
      }),
      "utf-8",
    );

    const result = await quotaState.fetchQuotaProviderResult({
      provider,
      ctx,
      ttlMs: 60_000,
    });
    expect(result.entries[0]?.name).toBe("Fresh");
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("bypasses persistence entirely for live-local providers", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    const provider = {
      id: "alibaba-coding-plan",
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [
          { accounting: TEST_ACCOUNTING, name: "Alibaba Coding Plan 5h", percentRemaining: 99 },
        ],
        errors: [],
      }),
    } as any;

    await fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });
    await fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });

    await expect(
      readdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`),
    ).rejects.toThrow();
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects the whole cache v3 result when one entry is malformed", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Fresh", percentRemaining: 90 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);
    const { getPackageVersion } = await import("../src/lib/version.js");
    const packageVersion = (await getPackageVersion()) ?? "unknown";

    await mkdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`, {
      recursive: true,
    });
    await writeFile(
      path,
      JSON.stringify({
        version: 3,
        packageVersion,
        key,
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          attempted: true,
          entries: [
            { accounting: TEST_ACCOUNTING, name: "Valid", percentRemaining: 50 },
            { name: "Missing accounting", percentRemaining: 25 },
          ],
          errors: [],
        },
      }),
      "utf-8",
    );

    const result = await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(result.entries).toEqual([
      { accounting: TEST_ACCOUNTING, name: "Fresh", percentRemaining: 90 },
    ]);
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects and replaces a cache v3 row containing barValue", async () => {
    const quotaState = await import("../src/lib/quota-state.js");
    quotaState.__resetQuotaStateForTests();
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Fresh", percentRemaining: 90 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaState.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaState.getQuotaProviderStateCacheFilePath(provider.id, key);
    const { getPackageVersion } = await import("../src/lib/version.js");
    const packageVersion = (await getPackageVersion()) ?? "unknown";

    await mkdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`, {
      recursive: true,
    });
    await writeFile(
      path,
      JSON.stringify({
        version: 3,
        packageVersion,
        key,
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          attempted: true,
          entries: [
            {
              accounting: TEST_ACCOUNTING,
              name: "Stale",
              percentRemaining: 50,
              barValue: "USD 42.50",
            },
          ],
          errors: [],
        },
      }),
      "utf-8",
    );

    const result = await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(result.entries[0]?.name).toBe("Fresh");
    expect(provider.fetch).toHaveBeenCalledTimes(1);
    const replacement = JSON.parse(await (await import("fs/promises")).readFile(path, "utf8"));
    expect(replacement.version).toBe(3);
    expect(JSON.stringify(replacement)).not.toContain("barValue");
  });

  it("does not cache a malformed live provider result", async () => {
    const { fetchQuotaProviderResult, readCachedProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ name: "Missing accounting", percentRemaining: 25 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first).toEqual({
      attempted: true,
      entries: [],
      errors: [{ label: "Synthetic", message: "Invalid normalized provider result" }],
      statusDetails: [{ key: "normalization_violation", value: "entries[0]" }],
    });
    expect(second).toEqual(first);
    expect(provider.fetch).toHaveBeenCalledTimes(2);
    await expect(readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).resolves.toEqual({
      hit: false,
    });
  });

  it("rejects malformed structured variants and basis invariants", async () => {
    const { fetchQuotaProviderResult } = await import("../src/lib/quota-state.js");
    const semantic = {
      metric: { kind: "component", component: "current_balance" },
      prominence: "primary",
    };
    const base = { accounting: TEST_ACCOUNTING, name: "Invalid" };
    const invalidEntries = [
      {
        ...base,
        kind: "quantity",
        semantic: { metric: { kind: "aggregate" } },
        quantity: { decimal: "1", unit: { kind: "currency", code: "USD" } },
      },
      {
        ...base,
        kind: "quantity",
        semantic,
        quantity: { decimal: "01", unit: { kind: "currency", code: "USD" } },
      },
      {
        ...base,
        kind: "quantity",
        semantic,
        quantity: { decimal: "1", unit: { kind: "currency", code: "usd" } },
      },
      {
        ...base,
        kind: "quantity",
        semantic: { metric: { kind: "named", name: "\u001b[31m" }, prominence: "primary" },
        quantity: { decimal: "1", unit: { kind: "currency", code: "USD" } },
      },
      { ...base, kind: "boolean", semantic, value: "true" },
      {
        ...base,
        kind: "percent",
        percentRemaining: 50,
        basis: {
          used: {
            quantity: { decimal: "-1", unit: { kind: "count", unit: "token" } },
            authority: "provider_reported",
          },
        },
      },
      {
        ...base,
        kind: "percent",
        percentRemaining: 50,
        basis: {
          used: {
            quantity: { decimal: "1", unit: { kind: "count", unit: "token" } },
            authority: "provider_reported",
          },
          limit: {
            quantity: { decimal: "10", unit: { kind: "count", unit: "request" } },
            authority: "provider_reported",
          },
        },
      },
      {
        ...base,
        accounting: { ...TEST_ACCOUNTING, authority: "user_configured" },
        percentRemaining: 50,
      },
      {
        ...base,
        percentRemaining: 50,
        resetTimeIso: "\u001b[31m2026-08-01T00:00:00.000Z",
      },
    ];

    for (const entry of invalidEntries) {
      const provider = {
        id: "synthetic",
        isAvailable: vi.fn(),
        fetch: vi.fn().mockResolvedValue({ attempted: true, entries: [entry], errors: [] }),
      } as any;
      await expect(
        fetchQuotaProviderResult({
          provider,
          ctx: createTestContext(),
          ttlMs: 60_000,
          bypassCache: true,
        }),
      ).resolves.toMatchObject({
        attempted: true,
        entries: [],
        errors: [{ message: "Invalid normalized provider result" }],
      });
    }
  });

  it("sanitizes structured text before caching and reuses only the safe snapshot", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [
          {
            accounting: TEST_ACCOUNTING,
            kind: "quantity",
            name: "Known balance\u001b[31m",
            group: "Synthetic\u001b[0m",
            semantic: {
              metric: { kind: "named", name: "Known\u001b[31m API" },
              prominence: "primary",
            },
            quantity: { decimal: "25.5", unit: { kind: "custom", symbol: "NANO\u001b[31m" } },
          },
        ],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();

    const first = await quotaStateA.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(first.entries[0]).toMatchObject({
      name: "Known balance",
      group: "Synthetic",
      semantic: { metric: { name: "Known API" } },
      quantity: { unit: { symbol: "NANO" } },
    });
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);
    expect(await (await import("fs/promises")).readFile(path, "utf8")).not.toContain("\u001b");

    vi.resetModules();
    const quotaStateB = await import("../src/lib/quota-state.js");
    const second = await quotaStateB.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(second).toEqual(first);
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a live barValue row and does not cache it", async () => {
    const { fetchQuotaProviderResult, readCachedProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    const provider = {
      id: "opencode",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [
          {
            accounting: TEST_ACCOUNTING,
            name: "",
            group: "OpenCode Zen",
            percentRemaining: 94.25,
            barValue: "USD 42.50",
          },
        ],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    const second = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(first).toEqual({
      attempted: true,
      entries: [],
      errors: [{ label: "OpenCode Zen", message: "Invalid normalized provider result" }],
      statusDetails: [{ key: "normalization_violation", value: "entries[0]" }],
    });
    expect(second).toEqual(first);
    expect(provider.fetch).toHaveBeenCalledTimes(2);
    await expect(readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).resolves.toEqual({
      hit: false,
    });
  });

  it("accepts a live entry carrying optional info text", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();
    const provider: QuotaProvider = {
      id: "opencode",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(async () => true),
      fetch: vi.fn(async () => ({
        attempted: true,
        entries: [
          {
            accounting: { ...TEST_ACCOUNTING, resultType: "spend" },
            kind: "quantity",
            name: "zen-monthly-spend",
            group: "OpenCode Zen",
            info: "Workspace monthly spend (includes Go API equivalent)",
            semantic: {
              metric: { kind: "window", window: "month" },
              prominence: "primary",
            },
            quantity: { decimal: "12.34", unit: { kind: "currency", code: "USD" } },
          },
        ],
        errors: [],
      })),
    };

    const result = await fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      name: "zen-monthly-spend",
      info: "Workspace monthly spend (includes Go API equivalent)",
    });
    expect(result.errors).toEqual([]);
  });

  it("rejects cache v3 timestamps that are parseable but not ISO", async () => {
    const quotaState = await import("../src/lib/quota-state.js");
    quotaState.__resetQuotaStateForTests();
    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Fresh", percentRemaining: 90 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaState.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaState.getQuotaProviderStateCacheFilePath(provider.id, key);
    const { getPackageVersion } = await import("../src/lib/version.js");
    const packageVersion = (await getPackageVersion()) ?? "unknown";

    await mkdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`, {
      recursive: true,
    });
    await writeFile(
      path,
      JSON.stringify({
        version: 3,
        packageVersion,
        key,
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          attempted: true,
          entries: [
            {
              accounting: { ...TEST_ACCOUNTING, observedAtIso: "07/11/2026" },
              name: "Stale",
              percentRemaining: 10,
              resetTimeIso: "July 11, 2026",
            },
          ],
          errors: [],
        },
      }),
      "utf-8",
    );

    const result = await quotaState.fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });
    expect(result.entries[0]?.name).toBe("Fresh");
    expect(provider.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("readCachedProviderResult", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  it("returns { hit: false } when no memory or disk cache entry exists", async () => {
    const { __resetQuotaStateForTests, readCachedProviderResult } = await import(
      "../src/lib/quota-state.js"
    );
    __resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn(),
    } as any;

    const result = await readCachedProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });

    expect(result).toEqual({ hit: false });
  });

  it("returns { hit: true } with the cached result when cache is populated", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
      await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 75 }],
        errors: [],
      }),
    } as any;

    await fetchQuotaProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });

    const result = await readCachedProviderResult({
      provider,
      ctx: createTestContext(),
      ttlMs: 60_000,
    });

    expect(result).toMatchObject({
      hit: true,
      result: {
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 75 }],
        errors: [],
      },
    });
  });

  it("keeps the uncached process-local result scoped to its full route, not just the provider", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
      await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();

    const provider = {
      id: "anthropic",
      cachePolicy: { kind: "uncached" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 60 }],
        errors: [],
      }),
    } as any;
    const base = createTestContext();
    const withConfig = (config: Record<string, unknown>) => ({
      ...base,
      config: { ...base.config, ...config },
    });
    const openCodeRoute = withConfig({ currentProviderID: "anthropic", onlyCurrentModel: true });

    await fetchQuotaProviderResult({ provider, ctx: openCodeRoute, ttlMs: 60_000 });

    await expect(
      readCachedProviderResult({ provider, ctx: openCodeRoute, ttlMs: 60_000 }),
    ).resolves.toMatchObject({ hit: true });
    await expect(
      readCachedProviderResult({
        provider,
        ctx: withConfig({ currentProviderID: "claude-agent", onlyCurrentModel: true }),
        ttlMs: 60_000,
      }),
    ).resolves.toEqual({ hit: false });
    await expect(
      readCachedProviderResult({
        provider,
        ctx: withConfig({
          currentProviderID: "anthropic",
          onlyCurrentModel: true,
          anthropicBinaryPath: "C:\\other\\claude.exe",
        }),
        ttlMs: 60_000,
      }),
    ).resolves.toEqual({ hit: false });
  });

  it("fails closed for resolved-auth providers whose identity is unavailable instead of serving the route's process-local latest", async () => {
    const { __resetQuotaStateForTests, fetchQuotaProviderResult, readCachedProviderResult } =
      await import("../src/lib/quota-state.js");
    __resetQuotaStateForTests();

    // A null identity (e.g. Claude CLI quota with no account token) stores a
    // process-local latest. After a same-route login switch, that snapshot may
    // belong to the previous account, so the export read must not serve it.
    const resolveIdentity = vi.fn().mockResolvedValue(null);
    const provider = {
      id: "anthropic",
      cachePolicy: { kind: "resolved-auth", resolveIdentity },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Claude 5h", percentRemaining: 60 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();

    await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    await expect(readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).resolves.toEqual({
      hit: false,
    });

    resolveIdentity.mockRejectedValue(new Error("identity unreadable"));
    await expect(readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).resolves.toEqual({
      hit: false,
    });
  });

  it("populates inMemoryCache from disk entry on first read", async () => {
    const quotaStateA = await import("../src/lib/quota-state.js");
    quotaStateA.__resetQuotaStateForTests();

    const provider = {
      id: "synthetic",
      cachePolicy: { kind: "account-neutral" },
      isAvailable: vi.fn(),
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 42 }],
        errors: [],
      }),
    } as any;
    const ctx = createTestContext();
    const key = quotaStateA.buildQuotaProviderStateCacheKey(provider.id, ctx);
    const path = quotaStateA.getQuotaProviderStateCacheFilePath(provider.id, key);
    const { getPackageVersion } = await import("../src/lib/version.js");
    const packageVersion = (await getPackageVersion()) ?? "unknown";

    await mkdir(`${TEST_RUNTIME_ROOT}/cache/opencode-quota-gui/quota-provider-state`, {
      recursive: true,
    });
    await writeFile(
      path,
      JSON.stringify({
        version: 3,
        packageVersion,
        key: createHash("sha256").update(key).digest("hex"),
        providerId: provider.id,
        timestamp: Date.now(),
        result: {
          attempted: true,
          entries: [{ accounting: TEST_ACCOUNTING, name: "Synthetic", percentRemaining: 42 }],
          errors: [],
        },
      }),
      "utf-8",
    );

    // First read: populates inMemoryCache from disk.
    const first = await quotaStateA.readCachedProviderResult({
      provider,
      ctx,
      ttlMs: 60_000,
    });
    expect(first).toMatchObject({ hit: true, result: { entries: [{ percentRemaining: 42 }] } });

    // Mutate the returned result to verify the cache stores a clone.
    (first as any).result.entries[0].percentRemaining = 999;
    (first as any).result.entries[0].accounting.resultType = "status";

    // Second read: should still return the original cached value (not the mutated one).
    const second = await quotaStateA.readCachedProviderResult({
      provider,
      ctx,
      ttlMs: 60_000,
    });
    expect(second).toMatchObject({
      hit: true,
      result: { entries: [{ accounting: TEST_ACCOUNTING, percentRemaining: 42 }] },
    });
  });
});
