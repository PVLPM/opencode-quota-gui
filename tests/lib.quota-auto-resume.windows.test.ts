import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ root: "" }));

vi.mock("../src/lib/opencode-runtime-paths.js", () => ({
  getOpencodeRuntimeDirs: () => ({
    dataDir: `${mocks.root}/data`,
    configDir: `${mocks.root}/config`,
    cacheDir: `${mocks.root}/cache`,
    stateDir: `${mocks.root}/state`,
  }),
}));

vi.mock("../src/lib/opencode-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/opencode-auth.js")>()),
  readAuthFile: vi.fn(async () => null),
  readAuthFileCached: vi.fn(async () => null),
  getCredentialDatabasePaths: vi.fn(() => []),
}));

import {
  createQuotaAutoResumption,
  QUOTA_AUTO_RESUME_GRACE_MS,
  QUOTA_AUTO_RESUME_PROMPT,
  QUOTA_AUTO_RESUME_SOURCE,
} from "../src/lib/quota-auto-resume.js";
import { collectQuotaDashboardProviderResults } from "../src/lib/quota-render-data.js";
import { collectQuotaWindows, resolveQuotaEvidenceBinding } from "../src/lib/quota-retry-wait.js";
import { __resetQuotaStateForTests } from "../src/lib/quota-state.js";
import { isProcessLocalResolvedAuthIdentity } from "../src/lib/resolved-auth-identity.js";
import { DEFAULT_CONFIG, type QuotaToastConfig } from "../src/lib/types.js";
import { PROVIDER_CACHE_POLICIES } from "../src/providers/cache-policies.js";

const NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const RESET_MS = NOW_MS + 10 * MINUTE_MS;
const RECOVERED_RESET_MS = RESET_MS + 5 * HOUR_MS;
const SESSION_ID = "windows-auto-resume-session";
const MODEL = { id: "synthetic-model", providerID: "synthetic" };
const QUOTA_ACCOUNTING = {
  resultType: "quota",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
} as const;

const PROVIDER_ENV_KEYS = [
  { providerId: "synthetic", envVar: "SYNTHETIC_API_KEY" },
  { providerId: "chutes", envVar: "CHUTES_API_KEY" },
  { providerId: "nanogpt", envVar: "NANOGPT_API_KEY" },
  { providerId: "ollama-cloud", envVar: "OLLAMA_API_KEY" },
  { providerId: "minimax-coding-plan", envVar: "MINIMAX_CODING_PLAN_API_KEY" },
  { providerId: "minimax-china-coding-plan", envVar: "MINIMAX_CHINA_CODING_PLAN_API_KEY" },
  { providerId: "zai", envVar: "ZAI_API_KEY" },
  { providerId: "zhipu", envVar: "ZHIPU_API_KEY" },
] as const;

const ALL_ENV_VARS = [
  ...new Set([
    ...PROVIDER_ENV_KEYS.map(({ envVar }) => envVar),
    "NANO_GPT_API_KEY",
    "MINIMAX_API_KEY",
    "MINIMAX_CHINA_API_KEY",
    "ZAI_CODING_PLAN_API_KEY",
    "ZHIPU_CODING_PLAN_API_KEY",
  ]),
];

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const originalEnv = new Map(ALL_ENV_VARS.map((name) => [name, process.env[name]]));

function stubWindowsPlatform(): void {
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
}

function restoreEnvironment(): void {
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function config(): QuotaToastConfig {
  return {
    ...DEFAULT_CONFIG,
    enabledProviders: ["synthetic"],
    minIntervalMs: 0,
  };
}

function syntheticResult(percentRemaining: number, resetMs: number) {
  return {
    attempted: true,
    entries: [
      {
        accounting: QUOTA_ACCOUNTING,
        name: "5h",
        label: "5h:",
        percentRemaining,
        resetTimeIso: new Date(resetMs).toISOString(),
        semantic: {
          metric: { kind: "window" as const, window: "five_hour" as const },
          prominence: "primary" as const,
        },
      },
    ],
    errors: [],
  };
}

describe("Windows process-local auto-resume", () => {
  beforeEach(async () => {
    stubWindowsPlatform();
    mocks.root = await mkdtemp(join(tmpdir(), "windows-auto-resume-"));
    for (const name of ALL_ENV_VARS) delete process.env[name];
    __resetQuotaStateForTests();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW_MS);
  });

  afterEach(async () => {
    vi.useRealTimers();
    __resetQuotaStateForTests();
    restoreEnvironment();
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
    await rm(mocks.root, { recursive: true, force: true });
  });

  it("binds every key-scoped auto-resume provider through its in-memory identity", async () => {
    for (const { providerId, envVar } of PROVIDER_ENV_KEYS) {
      const policy = PROVIDER_CACHE_POLICIES[providerId];
      if (policy.kind !== "resolved-auth") throw new Error(`Expected resolved-auth ${providerId}`);
      const resolve = () =>
        policy.resolveIdentity({} as never, { runtimeEligibleQuotaProviders: [] } as never);

      process.env[envVar] = `windows-first-key-${providerId}`;
      const first = await resolve();
      expect(first).toMatch(/^rai1p_[A-Za-z0-9_-]{43}$/u);
      expect(isProcessLocalResolvedAuthIdentity(first!)).toBe(true);
      expect(first).not.toContain("windows-first-key");
      expect(await resolve()).toBe(first);

      process.env[envVar] = `windows-second-key-${providerId}`;
      const changed = await resolve();
      expect(changed).toMatch(/^rai1p_[A-Za-z0-9_-]{43}$/u);
      expect(changed).not.toBe(first);

      delete process.env[envVar];
      expect(await resolve()).toBeNull();
    }
  });

  it("binds and resumes a key-only route with the same key", async () => {
    process.env.SYNTHETIC_API_KEY = "windows-key-one";
    let quota = syntheticResult(0, RESET_MS);
    const provider = {
      id: "synthetic",
      cachePolicy: PROVIDER_CACHE_POLICIES.synthetic,
      isAvailable: vi.fn(async () => true),
      fetch: vi.fn(async () => quota),
    } as never;
    const probe = async () => {
      const probes = await collectQuotaDashboardProviderResults({
        client: {
          config: {
            providers: async () => ({ data: { providers: [{ id: "synthetic" }] } }),
            get: async () => ({ data: {} }),
          },
        } as never,
        config: config(),
        workspaceRoot: mocks.root,
        providers: [provider],
        bypassProviderCache: true,
      });
      const binding = resolveQuotaEvidenceBinding({
        modelProviderID: MODEL.providerID,
        providerResults: probes,
      });
      const collection = collectQuotaWindows(
        probes.map((entry) => entry.result),
        binding,
        { primaryAccountOnly: true },
      );
      return collection
        ? ({ kind: "collection", collection } as const)
        : ({ kind: "absent" } as const);
    };
    const prompt = vi.fn(async () => ({}));
    const controller = createQuotaAutoResumption({
      probe,
      session: {
        get: vi.fn(async () => ({
          model: MODEL,
          outcome: "failed" as const,
          time: { idle: NOW_MS - 1_000 },
        })),
        prompt,
      },
    });

    controller.handleEvent({
      type: "session.execution.failed",
      created: NOW_MS,
      data: { sessionID: SESSION_ID, error: { type: "provider.quota" } },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(prompt).not.toHaveBeenCalled();

    quota = syntheticResult(100, RECOVERED_RESET_MS);
    await vi.advanceTimersByTimeAsync(RESET_MS - NOW_MS);
    expect(prompt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(QUOTA_AUTO_RESUME_GRACE_MS);

    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt).toHaveBeenCalledWith({
      sessionID: SESSION_ID,
      text: QUOTA_AUTO_RESUME_PROMPT,
      metadata: { source: QUOTA_AUTO_RESUME_SOURCE, failureAt: NOW_MS },
    });
  });

  it("cancels a pending resume when the key changes", async () => {
    process.env.SYNTHETIC_API_KEY = "windows-key-one";
    let quota = syntheticResult(0, RESET_MS);
    const provider = {
      id: "synthetic",
      cachePolicy: PROVIDER_CACHE_POLICIES.synthetic,
      isAvailable: vi.fn(async () => true),
      fetch: vi.fn(async () => quota),
    } as never;
    const probe = async () => {
      const probes = await collectQuotaDashboardProviderResults({
        client: {
          config: {
            providers: async () => ({ data: { providers: [{ id: "synthetic" }] } }),
            get: async () => ({ data: {} }),
          },
        } as never,
        config: config(),
        workspaceRoot: mocks.root,
        providers: [provider],
        bypassProviderCache: true,
      });
      const binding = resolveQuotaEvidenceBinding({
        modelProviderID: MODEL.providerID,
        providerResults: probes,
      });
      const collection = collectQuotaWindows(
        probes.map((entry) => entry.result),
        binding,
        { primaryAccountOnly: true },
      );
      return collection
        ? ({ kind: "collection", collection } as const)
        : ({ kind: "absent" } as const);
    };
    const prompt = vi.fn(async () => ({}));
    const controller = createQuotaAutoResumption({
      probe,
      session: {
        get: vi.fn(async () => ({
          model: MODEL,
          outcome: "failed" as const,
          time: { idle: NOW_MS - 1_000 },
        })),
        prompt,
      },
    });

    controller.handleEvent({
      type: "session.execution.failed",
      created: NOW_MS,
      data: { sessionID: SESSION_ID, error: { type: "provider.quota" } },
    });
    await vi.advanceTimersByTimeAsync(0);

    process.env.SYNTHETIC_API_KEY = "windows-key-two";
    quota = syntheticResult(100, RECOVERED_RESET_MS);
    await vi.advanceTimersByTimeAsync(RESET_MS - NOW_MS);
    await vi.advanceTimersByTimeAsync(QUOTA_AUTO_RESUME_GRACE_MS + 10 * MINUTE_MS);

    expect(prompt).not.toHaveBeenCalled();
  });

  it("never authorizes a resume when the key identity is unresolvable", async () => {
    let quota = syntheticResult(0, RESET_MS);
    const provider = {
      id: "synthetic",
      cachePolicy: PROVIDER_CACHE_POLICIES.synthetic,
      isAvailable: vi.fn(async () => true),
      fetch: vi.fn(async () => quota),
    } as never;
    const probe = async () => {
      const probes = await collectQuotaDashboardProviderResults({
        client: {
          config: {
            providers: async () => ({ data: { providers: [{ id: "synthetic" }] } }),
            get: async () => ({ data: {} }),
          },
        } as never,
        config: config(),
        workspaceRoot: mocks.root,
        providers: [provider],
        bypassProviderCache: true,
      });
      expect(probes[0]?.cacheScope).toBeUndefined();
      const binding = resolveQuotaEvidenceBinding({
        modelProviderID: MODEL.providerID,
        providerResults: probes,
      });
      expect(binding).toBeUndefined();
      const collection = collectQuotaWindows(
        probes.map((entry) => entry.result),
        binding,
        { primaryAccountOnly: true },
      );
      return collection
        ? ({ kind: "collection", collection } as const)
        : ({ kind: "absent" } as const);
    };
    const prompt = vi.fn(async () => ({}));
    const controller = createQuotaAutoResumption({
      probe,
      session: {
        get: vi.fn(async () => ({
          model: MODEL,
          outcome: "failed" as const,
          time: { idle: NOW_MS - 1_000 },
        })),
        prompt,
      },
    });

    controller.handleEvent({
      type: "session.execution.failed",
      created: NOW_MS,
      data: { sessionID: SESSION_ID, error: { type: "provider.quota" } },
    });
    await vi.advanceTimersByTimeAsync(0);
    quota = syntheticResult(100, RECOVERED_RESET_MS);
    await vi.advanceTimersByTimeAsync(RESET_MS - NOW_MS + QUOTA_AUTO_RESUME_GRACE_MS);
    await vi.advanceTimersByTimeAsync(3 * MINUTE_MS);

    expect(
      (provider as unknown as { fetch: ReturnType<typeof vi.fn> }).fetch.mock.calls.length,
    ).toBeGreaterThan(1);
    expect(prompt).not.toHaveBeenCalled();
  });
});
