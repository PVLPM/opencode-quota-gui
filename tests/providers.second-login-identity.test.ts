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

vi.mock("../src/lib/api-key-resolver.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api-key-resolver.js")>()),
  getGlobalOpencodeConfigCandidatePaths: () => [],
}));

vi.mock("../src/lib/google-agy-companion.js", () => ({
  inspectAgyCompanionPresence: vi.fn(),
  resolveAgyClientCredentials: vi.fn(),
  clearAgyCompanionCacheForTests: vi.fn(),
}));

vi.mock("../src/lib/google-gemini-cli-companion.js", () => ({
  inspectGeminiCliCompanionPresence: vi.fn(),
  resolveGeminiCliClientCredentials: vi.fn(),
  clearGeminiCliCompanionCacheForTests: vi.fn(),
}));

import { resolveAgyClientCredentials } from "../src/lib/google-agy-companion.js";
import { resolveGeminiCliClientCredentials } from "../src/lib/google-gemini-cli-companion.js";
import {
  bindCredentialSource,
  type CredentialRow,
  clearReadAuthFileCacheForTests,
  notifyCredentialsChanged,
} from "../src/lib/opencode-auth.js";
import { __resetResolvedAuthIdentityForTests } from "../src/lib/resolved-auth-identity.js";
import { PROVIDER_CACHE_POLICIES } from "../src/providers/cache-policies.js";

const PROVIDER_ENV_KEYS = [
  "OPENAI_API_KEY",
  "MINIMAX_CHINA_CODING_PLAN_API_KEY",
  "MINIMAX_CODING_PLAN_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CHINA_API_KEY",
  "KIMI_GLOBAL_API_KEY",
  "KIMI_CN_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CODE_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_PLAN_API_KEY",
  "ZHIPU_API_KEY",
  "ZHIPU_CODING_PLAN_API_KEY",
  "OPENCODE_API_KEY",
  "MISTRAL_API_KEY",
  "VIBE_HOME",
  "OPENCODE_AGY_PROJECT_ID",
  "OPENCODE_GEMINI_PROJECT_ID",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT_ID",
] as const;

const originalEnv = new Map(PROVIDER_ENV_KEYS.map((name) => [name, process.env[name]]));
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let unbind: (() => void) | null = null;

function restoreEnvironment(): void {
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function bindRows(rows: CredentialRow[]): void {
  unbind?.();
  unbind = bindCredentialSource({
    kind: "opencode-integration-api",
    readRows: async (request) => {
      const selected = rows.filter((row) => request.integrationIds.includes(row.integrationId));
      const byMethod =
        request.methods === undefined
          ? selected
          : selected.filter((row) => {
              const isOauth = row.value.type === "oauth";
              return request.methods!.some((method) =>
                method === "oauth" ? isOauth : !isOauth && row.value.type === "api",
              );
            });
      if (!request.firstOnly) return byMethod;
      const firstByIntegration = new Map<string, CredentialRow>();
      for (const row of byMethod) {
        if (!firstByIntegration.has(row.integrationId)) {
          firstByIntegration.set(row.integrationId, row);
        }
      }
      return [...firstByIntegration.values()];
    },
  });
  clearReadAuthFileCacheForTests();
}

function keyRow(params: {
  id: string;
  integrationId: string;
  key: string;
  label?: string;
  active?: boolean;
}): CredentialRow {
  return {
    id: params.id,
    integrationId: params.integrationId,
    label: params.label ?? "default",
    active: params.active ?? true,
    value: { type: "api", key: params.key },
  };
}

function oauthRow(params: {
  id: string;
  integrationId: string;
  access?: string;
  refresh?: string;
  label?: string;
  active?: boolean;
  extra?: Record<string, unknown>;
}): CredentialRow {
  return {
    id: params.id,
    integrationId: params.integrationId,
    label: params.label ?? "default",
    active: params.active ?? true,
    value: {
      type: "oauth",
      ...(params.access !== undefined ? { access: params.access } : {}),
      ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
      ...(params.extra ?? {}),
    },
  };
}

async function policyIdentity(providerId: keyof typeof PROVIDER_CACHE_POLICIES) {
  const policy = PROVIDER_CACHE_POLICIES[providerId];
  if (policy.kind !== "resolved-auth") throw new Error(`Expected resolved-auth ${providerId}`);
  return policy.resolveIdentity(
    { config: {} } as never,
    {
      runtimeEligibleQuotaProviders: [],
    } as never,
  );
}

function secondLoginPair(params: {
  integrationId: string;
  kind: "key" | "oauth";
  tokenField?: "key" | "access";
}): { first: CredentialRow; second: (suffix: string) => CredentialRow } {
  if (params.kind === "key") {
    return {
      first: keyRow({
        id: `${params.integrationId}_first`,
        integrationId: params.integrationId,
        key: `${params.integrationId}-first-secret`,
        label: "First",
        active: true,
      }),
      second: (suffix) =>
        keyRow({
          id: `${params.integrationId}_second`,
          integrationId: params.integrationId,
          key: `${params.integrationId}-second-${suffix}`,
          label: "Second",
          active: false,
        }),
    };
  }
  return {
    first: oauthRow({
      id: `${params.integrationId}_first`,
      integrationId: params.integrationId,
      access: `${params.integrationId}-first-access`,
      refresh: `${params.integrationId}-first-refresh|project-one`,
      label: "First",
      active: true,
    }),
    second: (suffix) =>
      oauthRow({
        id: `${params.integrationId}_second`,
        integrationId: params.integrationId,
        access: `${params.integrationId}-second-${suffix}-access`,
        refresh: `${params.integrationId}-second-${suffix}-refresh|project-two`,
        label: "Second",
        active: false,
      }),
  };
}

const SECOND_LOGIN_PROVIDERS = [
  { providerId: "openai", integrationId: "openai", kind: "oauth" },
  { providerId: "xai", integrationId: "xai", kind: "oauth" },
  { providerId: "copilot", integrationId: "github-copilot", kind: "oauth" },
  { providerId: "zai", integrationId: "zai-coding-plan", kind: "key" },
  { providerId: "zhipu", integrationId: "zhipu-coding-plan", kind: "key" },
  { providerId: "minimax-coding-plan", integrationId: "minimax-coding-plan", kind: "key" },
  {
    providerId: "minimax-china-coding-plan",
    integrationId: "minimax-china-coding-plan",
    kind: "key",
  },
  { providerId: "kimi-code-plan-global", integrationId: "kimi-code-plan-global", kind: "key" },
  { providerId: "kimi-code-plan-cn", integrationId: "kimi-code-plan-cn", kind: "key" },
  { providerId: "opencode-go", integrationId: "opencode-go", kind: "key" },
  { providerId: "google-agy", integrationId: "google-agy", kind: "oauth" },
  { providerId: "google-gemini-cli", integrationId: "google-gemini-cli", kind: "oauth" },
  { providerId: "mistral", integrationId: "mistral", kind: "key" },
] as const;

describe("multi-login cache identity", () => {
  beforeAll(async () => {
    TEST_RUNTIME_ROOT = await mkdtemp(join(tmpdir(), "opencode-quota-multi-login-"));
  });

  afterAll(async () => {
    await rm(TEST_RUNTIME_ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    for (const name of PROVIDER_ENV_KEYS) delete process.env[name];
    process.env.VIBE_HOME = join(TEST_RUNTIME_ROOT, "vibe-home");
    bindRows([]);
    vi.mocked(resolveAgyClientCredentials).mockResolvedValue({
      state: "configured",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    vi.mocked(resolveGeminiCliClientCredentials).mockResolvedValue({
      state: "configured",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    __resetResolvedAuthIdentityForTests();
  });

  afterEach(() => {
    unbind?.();
    unbind = null;
    notifyCredentialsChanged();
    clearReadAuthFileCacheForTests();
    restoreEnvironment();
    if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  });

  it.each(
    SECOND_LOGIN_PROVIDERS,
  )("changes $providerId identity when only the second stored login is replaced", async ({
    providerId,
    integrationId,
    kind,
  }) => {
    const pair = secondLoginPair({ integrationId, kind });
    bindRows([pair.first, pair.second("one")]);
    const before = await policyIdentity(providerId);
    expect(before).not.toBeNull();
    expect(before).not.toContain(`${integrationId}-second-one`);

    bindRows([pair.first, pair.second("two")]);
    const after = await policyIdentity(providerId);

    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("changes openai identity when only the second workspace member changes with the same account id", async () => {
    const jwt = (signature: string) =>
      [
        Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
        Buffer.from(
          JSON.stringify({
            "https://api.openai.com/auth": { chatgpt_account_id: "shared-workspace" },
            "https://api.openai.com/profile": { email: "shared@example.com" },
          }),
        ).toString("base64url"),
        signature,
      ].join(".");
    const member = (id: string, label: string, active: boolean, signature: string) =>
      oauthRow({
        id,
        integrationId: "openai",
        label,
        active,
        access: jwt(`${signature}-access`),
        refresh: `${signature}-refresh`,
      });
    const first = member("openai_first", "Member One", true, "one");
    bindRows([first, member("openai_second", "Member Two", false, "two-a")]);
    const before = await policyIdentity("openai");
    bindRows([first, member("openai_second", "Member Two", false, "two-b")]);
    const after = await policyIdentity("openai");

    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(before).not.toBe(after);
  });

  it("returns null when any member has no trustworthy principal", async () => {
    const first = keyRow({
      id: "openai_first",
      integrationId: "openai",
      key: "openai-first-key",
      active: true,
    });
    const unidentifiable = {
      ...oauthRow({
        id: "",
        integrationId: "codex",
        label: "Unidentifiable",
        active: false,
      }),
      value: { type: "oauth" },
    };
    bindRows([first, unidentifiable]);

    await expect(policyIdentity("openai")).resolves.toBeNull();
  });

  it("changes mistral identity when only the second stored login's label or active state changes", async () => {
    const first = keyRow({
      id: "mistral_first",
      integrationId: "mistral",
      key: "mistral-first-key",
      label: "First",
      active: true,
    });
    const second = (overrides: { label?: string; active?: boolean } = {}) =>
      keyRow({
        id: "mistral_second",
        integrationId: "mistral",
        key: "mistral-second-key",
        label: overrides.label ?? "Second",
        active: overrides.active ?? false,
      });
    bindRows([first, second()]);
    const before = await policyIdentity("mistral");

    bindRows([first, second({ label: "Renamed" })]);
    const relabeled = await policyIdentity("mistral");
    bindRows([first, second({ active: true })]);
    const reactivated = await policyIdentity("mistral");

    expect(before).not.toBeNull();
    expect(relabeled).not.toBe(before);
    expect(reactivated).not.toBe(before);
  });

  it.each([
    { providerId: "zai", env: "ZAI_API_KEY" },
    { providerId: "zhipu", env: "ZHIPU_API_KEY" },
    { providerId: "minimax-coding-plan", env: "MINIMAX_CODING_PLAN_API_KEY" },
    { providerId: "minimax-china-coding-plan", env: "MINIMAX_CHINA_CODING_PLAN_API_KEY" },
    { providerId: "kimi-code-plan-global", env: "KIMI_GLOBAL_API_KEY" },
    { providerId: "kimi-code-plan-cn", env: "KIMI_CN_API_KEY" },
    { providerId: "opencode-go", env: "OPENCODE_API_KEY" },
  ] as const)("keeps the env-sourced $providerId key identity working", async ({
    providerId,
    env,
  }) => {
    process.env[env] = "env-first-secret";
    const before = await policyIdentity(providerId);
    process.env[env] = "env-second-secret";
    const after = await policyIdentity(providerId);

    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });
});
