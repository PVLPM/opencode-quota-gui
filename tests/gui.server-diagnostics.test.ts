import { describe, expect, it, vi } from "vitest";

import { BUILD_IDENTITY } from "../src/contracts/build-identity.js";
import { DASHBOARD_CONTRACT_VERSION } from "../src/contracts/dashboard.js";
import { isDashboardServerFacts } from "../src/contracts/dto-guards.js";
import { collectDashboardServerFacts, pluginLoadMode } from "../src/gui/server-diagnostics.js";
import type { UsageHistoryFacts } from "../src/lib/usage-store.js";

/** 2026-01-02T00:00:00Z and 2026-03-04T00:00:00Z, without a wall-clock read. */
const OLDEST_MS = Date.UTC(2026, 0, 2);
const NEWEST_MS = Date.UTC(2026, 2, 4);

function historyFacts(overrides: Partial<UsageHistoryFacts> = {}): UsageHistoryFacts {
  return {
    engine: "sqlite",
    schemaVersion: 4,
    seriesCount: 7,
    oldestReadingMs: OLDEST_MS,
    newestReadingMs: NEWEST_MS,
    ...overrides,
  };
}

describe("server diagnostics collection", () => {
  it("reports the running runtime, its build and the closed analytics state", async () => {
    const facts = await collectDashboardServerFacts({
      hostVersion: "2.2.1",
      analyticsState: () => "ready",
      environment: { moduleUrl: "file:///checkout/src/gui/server-diagnostics.ts" },
    });

    // An unstamped source tree reports no build at all rather than "unknown" as
    // if it were a stamp; the copy prints `unknown` for the missing value.
    expect(facts.version).toBe(
      BUILD_IDENTITY.version === "unknown" ? undefined : BUILD_IDENTITY.version,
    );
    expect(facts.build).toBe(BUILD_IDENTITY.build === "unknown" ? undefined : BUILD_IDENTITY.build);
    expect(facts).toMatchObject({
      app: "opencode-quota-gui",
      contractVersion: DASHBOARD_CONTRACT_VERSION,
      runtime: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        hostVersion: "2.2.1",
        loadMode: "local",
      },
      usageHistory: { engine: "unknown" },
      imports: [],
      analyticsWorker: "ready",
    });
    expect(facts.runtime?.release).toBeTypeOf("string");
    // The payload must pass its own transport guard, or the RPC rejects it.
    expect(isDashboardServerFacts(facts)).toBe(true);
  });

  it("derives the load mode from the module URL and never reports the path", async () => {
    expect(pluginLoadMode("file:///work/repo/src/gui/rpc.ts")).toBe("local");
    expect(
      pluginLoadMode("file:///home/u/.opencode/node_modules/opencode-quota-gui/dist/index.js"),
    ).toBe("package");
    expect(
      pluginLoadMode("file:///C:/Users/u/AppData/Local/opencode/node_modules/pkg/dist/x.js"),
    ).toBe("package");
    expect(pluginLoadMode(undefined)).toBe("unknown");
    expect(pluginLoadMode("")).toBe("unknown");

    const facts = await collectDashboardServerFacts({
      environment: { moduleUrl: "file:///home/sentinel/secret-checkout/src/gui/rpc.ts" },
    });
    expect(facts.runtime?.loadMode).toBe("local");
    expect(JSON.stringify(facts)).not.toContain("sentinel");
    expect(JSON.stringify(facts)).not.toContain("secret-checkout");
  });

  it("drops a process fact that does not match its own charset instead of printing it", async () => {
    const facts = await collectDashboardServerFacts({
      hostVersion: "2.2.1 /Users/sentinel/bin/opencode",
      environment: {
        platform: "C:\\Users\\sentinel",
        release: "/home/sentinel/kernel",
        arch: "x64 arm64",
        nodeVersion: "v22.11.0 sentinel",
        loadMode: "local",
      },
    });

    expect(facts.runtime?.platform).toBeUndefined();
    expect(facts.runtime?.release).toBeUndefined();
    expect(facts.runtime?.arch).toBeUndefined();
    expect(facts.runtime?.node).toBeUndefined();
    expect(facts.runtime?.hostVersion).toBeUndefined();
    expect(facts.runtime?.loadMode).toBe("local");
    expect(JSON.stringify(facts)).not.toContain("sentinel");
  });

  it("prints usage store facts as dates, and unknown when the store cannot be read", async () => {
    const usage = {
      historyFacts: vi.fn(async () => historyFacts()),
      importStatus: vi.fn(async () => []),
    };
    const facts = await collectDashboardServerFacts({ usage });
    expect(facts.usageHistory).toEqual({
      engine: "sqlite",
      schemaVersion: 4,
      seriesCount: 7,
      oldestReadingDate: "2026-01-02",
      newestReadingDate: "2026-03-04",
    });

    const unavailable = await collectDashboardServerFacts({
      usage: {
        historyFacts: vi.fn(async () => {
          throw new Error("SQLITE_BUSY");
        }),
        importStatus: vi.fn(async () => []),
      },
    });
    expect(unavailable.usageHistory).toEqual({ engine: "sqlite" });
    expect(isDashboardServerFacts(unavailable)).toBe(true);

    const absent = await collectDashboardServerFacts({
      usage: { historyFacts: vi.fn(async () => undefined) },
    });
    expect(absent.usageHistory).toEqual({ engine: "sqlite" });
  });

  it("bounds store counts and keeps only allowlisted import outcomes", async () => {
    const facts = await collectDashboardServerFacts({
      usage: {
        historyFacts: vi.fn(async () =>
          historyFacts({ schemaVersion: 100_000, seriesCount: -1, oldestReadingMs: Number.NaN }),
        ),
        importStatus: vi.fn(
          async () =>
            [
              {
                harness: "codex",
                enabled: true,
                status: "error",
                accountLabel: "sentinel@example.com",
              },
              { harness: "claude-code", enabled: false, status: "disabled" },
              { harness: "codex", enabled: true, status: "ok" },
              { harness: "sentinel", enabled: true, status: "ok" },
              { harness: "codex", enabled: "yes", status: "ok" },
            ] as never,
        ),
      },
    });

    expect(facts.usageHistory).toEqual({ engine: "sqlite", newestReadingDate: "2026-03-04" });
    // A duplicated harness cannot have two current outcomes: it reports unknown.
    expect(facts.imports).toEqual([
      { harness: "claude-code", enabled: false, status: "disabled" },
      { harness: "codex", enabled: false, status: "unknown" },
    ]);
    expect(JSON.stringify(facts)).not.toContain("sentinel");
  });

  it("never rejects when a store read or an analytics seam misbehaves", async () => {
    const facts = await collectDashboardServerFacts({
      usage: {
        historyFacts: vi.fn(async () => {
          throw new Error("store unavailable");
        }),
        importStatus: vi.fn(async () => {
          throw new Error("SQLITE_BUSY");
        }),
      },
      analyticsState: () => {
        throw new Error("worker state unavailable");
      },
    });

    expect(facts.usageHistory).toEqual({ engine: "sqlite" });
    expect(facts.imports).toEqual([]);
    // A throwing seam is a bug, not a diagnostic: the read still answers.
    expect(facts.analyticsWorker).toBe("unknown");
    expect(isDashboardServerFacts(facts)).toBe(true);
  });
});
