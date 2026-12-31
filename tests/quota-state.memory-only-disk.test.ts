import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

import {
  __resetQuotaStateForTests,
  buildQuotaProviderStateCacheKey,
  fetchQuotaProviderResult,
  getQuotaProviderStateCacheFilePath,
  readCachedProviderResult,
} from "../src/lib/quota-state.js";
import { deriveResolvedAuthIdentity } from "../src/lib/resolved-auth-identity.js";
import { getPackageVersion } from "../src/lib/version.js";

const ACCOUNTING = {
  resultType: "quota",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
} as const;

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function stubWindowsPlatform(): void {
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
}

const ctx = {
  client: {
    config: {
      providers: async () => ({ data: { providers: [] } }),
      get: async () => ({ data: {} }),
    },
  },
  config: { anthropicBinaryPath: "claude", cursorPlan: "none", onlyCurrentModel: false },
} as never;

async function memoryOnlyIdentity(providerId: string) {
  const identity = await deriveResolvedAuthIdentity({
    providerId,
    principal: { kind: "credential", value: "memory-only-account" },
  });
  if (!identity) throw new Error("Expected a process-local identity");
  return identity;
}

function freshResult(percentRemaining: number) {
  return {
    attempted: true,
    entries: [
      {
        accounting: { ...ACCOUNTING, sourceId: "memory-only-account" },
        name: "Fresh",
        percentRemaining,
      },
    ],
    errors: [],
  };
}

async function seedPersistedEntry(params: {
  providerId: string;
  identity: string;
  percentRemaining: number;
  timestamp: number;
}): Promise<string> {
  const key = buildQuotaProviderStateCacheKey(params.providerId, ctx, {
    resolvedAuthIdentity: params.identity,
  });
  const path = getQuotaProviderStateCacheFilePath(params.providerId, key);
  const packageVersion = (await getPackageVersion()) ?? "unknown";
  await mkdir(join(TEST_RUNTIME_ROOT, "cache/opencode-quota-gui/quota-provider-state"), {
    recursive: true,
  });
  await writeFile(
    path,
    JSON.stringify({
      version: 3,
      packageVersion,
      key: createHash("sha256").update(key).digest("hex"),
      providerId: params.providerId,
      timestamp: params.timestamp,
      result: freshResult(params.percentRemaining),
    }),
    "utf-8",
  );
  return path;
}

describe("memory-only quota cache never touches seeded persisted entries", () => {
  beforeAll(async () => {
    TEST_RUNTIME_ROOT = await mkdtemp(join(tmpdir(), "opencode-quota-memory-only-disk-"));
  });

  afterAll(async () => {
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    stubWindowsPlatform();
    __resetQuotaStateForTests();
  });

  afterEach(() => {
    __resetQuotaStateForTests();
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  });

  it("does not read or delete a seeded persisted entry on a normal fetch", async () => {
    const providerId = "memory-only-normal";
    const identity = await memoryOnlyIdentity(providerId);
    const path = await seedPersistedEntry({
      providerId,
      identity,
      percentRemaining: 11,
      timestamp: Date.now(),
    });
    const original = await readFile(path, "utf-8");
    const provider = {
      id: providerId,
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
      fetch: vi.fn().mockResolvedValue(freshResult(99)),
    } as never;

    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toEqual({
      hit: false,
    });
    const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(result.entries[0]).toMatchObject({ name: "Fresh", percentRemaining: 99 });
    expect(
      (provider as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch,
    ).toHaveBeenCalledTimes(1);
    expect(await readFile(path, "utf-8")).toBe(original);
  });

  it("neither reads nor deletes a seeded persisted entry when a forced refresh throws", async () => {
    const providerId = "memory-only-throw";
    const identity = await memoryOnlyIdentity(providerId);
    const path = await seedPersistedEntry({
      providerId,
      identity,
      percentRemaining: 11,
      timestamp: Date.now(),
    });
    const original = await readFile(path, "utf-8");
    const provider = {
      id: providerId,
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
      fetch: vi.fn().mockRejectedValue(new Error("forced refresh failed")),
    } as never;

    await expect(
      fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000, forceRefresh: true }),
    ).rejects.toThrow("forced refresh failed");
    expect(await readCachedProviderResult({ provider, ctx, ttlMs: 60_000 })).toEqual({
      hit: false,
    });
    expect(await readFile(path, "utf-8")).toBe(original);
  });

  it("neither reads nor deletes a seeded persisted entry on a rejected credential", async () => {
    const providerId = "memory-only-rejected";
    const identity = await memoryOnlyIdentity(providerId);
    const path = await seedPersistedEntry({
      providerId,
      identity,
      percentRemaining: 11,
      timestamp: Date.now(),
    });
    const original = await readFile(path, "utf-8");
    const provider = {
      id: providerId,
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
      fetch: vi.fn().mockResolvedValue({
        attempted: true,
        entries: [],
        errors: [
          {
            label: "Provider",
            message: "HTTP 401",
            failureCategory: "credentials",
            sourceId: "memory-only-account",
          },
        ],
      }),
    } as never;

    const result = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 60_000 });

    expect(result.entries).toEqual([]);
    expect(result.errors).toMatchObject([{ failureCategory: "credentials" }]);
    expect(await readFile(path, "utf-8")).toBe(original);
    await expect(access(path)).resolves.toBeUndefined();
  });
});

describe("memory-only quota cache eviction after 24 hours", () => {
  const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
  const HOUR_MS = 60 * 60 * 1000;

  beforeEach(() => {
    stubWindowsPlatform();
    __resetQuotaStateForTests();
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetQuotaStateForTests();
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  });

  it("drops an in-memory entry older than 24 hours even when its TTL is longer", async () => {
    const providerId = "memory-only-eviction";
    const identity = await memoryOnlyIdentity(providerId);
    let fetchCount = 0;
    const provider = {
      id: providerId,
      cachePolicy: { kind: "resolved-auth", resolveIdentity: async () => identity },
      fetch: vi.fn(async () => freshResult(90 - ++fetchCount)),
    } as never;

    const first = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 48 * HOUR_MS });
    expect(first.entries[0]).toMatchObject({ percentRemaining: 89 });

    vi.setSystemTime(NOW_MS + 24 * HOUR_MS - 1);
    const stillCached = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 48 * HOUR_MS });
    expect(stillCached.entries[0]).toMatchObject({ percentRemaining: 89 });
    expect(
      (provider as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch,
    ).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW_MS + 24 * HOUR_MS + 1);
    const refreshed = await fetchQuotaProviderResult({ provider, ctx, ttlMs: 48 * HOUR_MS });

    expect(refreshed.entries[0]).toMatchObject({ percentRemaining: 88 });
    expect(
      (provider as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch,
    ).toHaveBeenCalledTimes(2);
  });
});
