import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  dir: "",
  email: "first@example.com" as string | undefined,
  orgId: "org-first" as string | undefined,
  accountUuid: undefined as string | undefined,
  reportQuota: true,
}));

vi.mock("../src/lib/private-state-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/private-state-paths.js")>()),
  getGuiPrivateCacheDir: () => join(mocks.dir, "cache"),
  getGuiPrivateStateDir: () => join(mocks.dir, "state"),
  getGuiPrivateStatePath: (...segments: string[]) => join(mocks.dir, "state", ...segments),
}));

vi.mock("child_process", () => ({
  execFile: (
    _file: string,
    args: string[],
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    if (args.join(" ").includes("--version")) {
      callback(null, "2.1.0", "");
      return;
    }
    callback(
      null,
      JSON.stringify({
        authenticated: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        ...(mocks.email === undefined ? {} : { email: mocks.email }),
        ...(mocks.orgId === undefined ? {} : { orgId: mocks.orgId }),
        ...(mocks.accountUuid === undefined ? {} : { accountUuid: mocks.accountUuid }),
        configDirectory: mocks.dir,
        ...(mocks.reportQuota
          ? {
              quota: {
                five_hour: { used_percentage: 20 },
                seven_day: { used_percentage: 30 },
              },
            }
          : {}),
      }),
      "",
    );
  },
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
let previousConfigDir: string | undefined;

beforeEach(async () => {
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  mocks.dir = await mkdtemp(join(tmpdir(), "claude-windows-identity-"));
  previousConfigDir = process.env["CLAUDE_CONFIG_DIR"];
  process.env["CLAUDE_CONFIG_DIR"] = mocks.dir;
  mocks.email = "first@example.com";
  mocks.orgId = "org-first";
  mocks.accountUuid = undefined;
  mocks.reportQuota = true;
  await writeFile(
    join(mocks.dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "token-first-account" } }),
  );
});

afterEach(async () => {
  const { clearAnthropicDiagnosticsCacheForTests } = await import("../src/lib/anthropic.js");
  clearAnthropicDiagnosticsCacheForTests();
  if (previousConfigDir === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
  else process.env["CLAUDE_CONFIG_DIR"] = previousConfigDir;
  if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  await rm(mocks.dir, { recursive: true, force: true });
  vi.resetModules();
});

describe("Windows Claude Agent identity uses only user-specific account evidence", () => {
  it("ignores the CLI token and stays scoped to the user account", async () => {
    const { resolveClaudeAgentAccountIdentity } = await import("../src/lib/anthropic.js");
    const options = { binaryPath: "claude", onlyCurrentModel: false, runtimeDetected: false };

    const first = await resolveClaudeAgentAccountIdentity(options);
    expect(first).toMatch(/^rai1p_[A-Za-z0-9_-]{43}$/u);
    expect(first).not.toContain("token-first-account");

    await writeFile(
      join(mocks.dir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "token-second-account-longer" } }),
    );
    const sameAccount = await resolveClaudeAgentAccountIdentity(options);
    expect(sameAccount).toBe(first);

    mocks.email = "second@example.com";
    mocks.orgId = "org-second";
    const changedAccount = await resolveClaudeAgentAccountIdentity(options);
    expect(changedAccount).toMatch(/^rai1p_[A-Za-z0-9_-]{43}$/u);
    expect(changedAccount).not.toBe(first);

    const files = await readdir(join(mocks.dir, "cache", "quota-provider-state")).catch(() => []);
    expect(files).toEqual([]);
  });

  it("leaves a token-only login without user-specific evidence unscoped", async () => {
    mocks.email = undefined;
    mocks.orgId = undefined;
    mocks.reportQuota = false;
    const { resolveClaudeAgentAccountIdentity } = await import("../src/lib/anthropic.js");

    await expect(
      resolveClaudeAgentAccountIdentity({
        binaryPath: "claude",
        onlyCurrentModel: false,
        runtimeDetected: false,
      }),
    ).resolves.toBeNull();
  });
});
