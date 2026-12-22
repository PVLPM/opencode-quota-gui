import { describe, expect, it, vi } from "vitest";
import type { QuotaSnapshot, SettingsSnapshot } from "../src/contracts/dashboard.js";
import {
  copySettingsDiagnostics,
  settingsDiagnosticsFromSnapshots,
  settingsDiagnosticsWithServerFacts,
} from "../src/ui/embed/settings-copy-action.js";

describe("Native Settings diagnostics action", () => {
  it("includes only safe operational aggregates from populated snapshots", () => {
    const quota = {
      stale: false,
      providers: {
        enabledProviders: ["provider-a", "provider-b"],
        cards: [
          { providerId: "provider-a", errors: [] },
          { providerId: "provider-a", errors: [{ message: "SENTINEL_RAW_ERROR" }] },
          { providerId: "provider-b", errors: [] },
        ],
      },
      temporal: {
        providers: [
          { discovered: true, phase: "peak", providerId: "SENTINEL_TEMPORAL_ID" },
          { discovered: false, phase: "offpeak", providerId: "SENTINEL_TEMPORAL_ID_2" },
        ],
      },
    } as QuotaSnapshot;
    const settings = {
      provenance: {
        "dashboard.enabled": { scope: "global" },
        "dashboard.port": { scope: "defaults" },
      },
      sources: { "dashboard.enabled": "C:\\SENTINEL\\config.json" },
      issues: [{ label: "SENTINEL_LABEL", key: "SENTINEL_KEY", message: "SENTINEL_ISSUE" }],
      pathLabel: "C:\\SENTINEL\\config.json",
      values: { "usageImport.claudeCode": true, "usageImport.codex": false },
    } as SettingsSnapshot;

    const output = settingsDiagnosticsFromSnapshots(quota, settings, false, {
      appVersion: "1.3.1",
      hostVersion: "2.4.0",
      build: "1a2b3c4d5e6f",
      dashboardContractVersion: 2,
    });

    expect(output).toContain("Application version: 1.3.1");
    expect(output).toContain("Host version: 2.4.0");
    expect(output).toContain("Build: 1a2b3c4d5e6f");
    expect(output).toContain("Dashboard contract: 2");
    expect(output).toContain("Usage imports: Claude Code on, Codex off");
    expect(output).toContain("Provider availability: partial (1/2 available); status partial");
    expect(output).toContain("Quota: partial; fresh; 2 providers; 3 cards; 1 error");
    expect(output).toContain("Configuration: files; issues (1 issue)");
    expect(output).not.toContain("Pricing:");
    expect(output).toContain(
      "Temporal: available; 2 providers; 1 discovered; peak 1, off-peak 1, mixed 0, unknown 0",
    );
    expect(output).not.toContain("SENTINEL");
    expect(output).not.toContain("config.json");
  });

  it("reports usage-import switches from loaded settings and omits the line without settings", () => {
    const values = (raw: Record<string, unknown>) =>
      ({ issues: [], values: raw }) as unknown as SettingsSnapshot;

    const bothOn = settingsDiagnosticsFromSnapshots(
      undefined,
      values({ "usageImport.claudeCode": true, "usageImport.codex": true }),
      false,
    );
    expect(bothOn).toContain("Usage imports: Claude Code on, Codex on");

    const absent = settingsDiagnosticsFromSnapshots(undefined, values({}), false);
    expect(absent).toContain("Usage imports: Claude Code off, Codex off");

    const noSettings = settingsDiagnosticsFromSnapshots(undefined, undefined, false);
    expect(noSettings).not.toContain("Usage imports:");
  });

  it("distinguishes known unavailable reads from snapshots that are merely missing", () => {
    const missing = settingsDiagnosticsFromSnapshots(undefined, undefined, false);
    expect(missing).toBe("Native Settings diagnostics");

    const untrustedPricing = settingsDiagnosticsFromSnapshots(undefined, undefined, false, {
      pricing: { source: "runtime", stale: false },
    } as never);
    expect(untrustedPricing).not.toContain("Pricing:");

    const unavailable = settingsDiagnosticsFromSnapshots(undefined, undefined, true, {
      quotaUnavailable: true,
      settingsUnavailable: true,
    });
    expect(unavailable).toContain("Quota: unavailable; stale");
    expect(unavailable).toContain("Configuration: unavailable");
    expect(unavailable).not.toContain("Error:");
  });

  it("fails closed when snapshot accessors are hostile", () => {
    const hostileQuota = Object.defineProperty({}, "providers", {
      get() {
        throw new Error("SENTINEL_RAW_EXCEPTION");
      },
    }) as QuotaSnapshot;
    const hostileSettings = Object.defineProperty({}, "issues", {
      get() {
        throw new Error("SENTINEL_SETTINGS_EXCEPTION");
      },
    }) as SettingsSnapshot;

    expect(() => settingsDiagnosticsFromSnapshots(hostileQuota, undefined, false)).not.toThrow();
    expect(() => settingsDiagnosticsFromSnapshots(undefined, hostileSettings, false)).not.toThrow();
    expect(settingsDiagnosticsFromSnapshots(hostileQuota, undefined, false)).toBe(
      "Native Settings diagnostics",
    );
    expect(settingsDiagnosticsFromSnapshots(undefined, hostileSettings, false)).toBe(
      "Native Settings diagnostics",
    );
  });

  it("projects existing snapshots without copying sensitive content", () => {
    const quota = {
      stale: true,
      providers: {
        cards: [
          {
            providerId: "SENTINEL_ID",
            errors: [{ message: "SENTINEL_ERROR" }],
            details: [{ label: "SENTINEL", value: "SENTINEL_TOKEN" }],
          },
        ],
      },
      temporal: {
        providers: [{ discovered: true, phase: "peak", providerId: "SENTINEL_TEMPORAL" }],
      },
    } as QuotaSnapshot;
    const settings = {
      pathLabel: "SENTINEL_PATH",
      issues: [{ message: "SENTINEL_ISSUE" }],
    } as SettingsSnapshot;
    const output = settingsDiagnosticsFromSnapshots(quota, settings, true);
    expect(output).toContain("Quota: error; stale; 1 provider; 1 card; 1 error");
    expect(output).toContain("Configuration: issues (1 issue)");
    expect(output).toContain("Temporal: available; 1 provider; 1 discovered; peak 1");
    expect(output).not.toContain("SENTINEL");
  });

  it("reports provider status from existing cards and never copies raw error text", () => {
    const quota = {
      stale: false,
      providers: {
        enabledProviders: ["openai", "anthropic", "copilot", "gemini", "SENTINEL_PRIVATE_PROVIDER"],
        cards: [
          {
            providerId: "openai",
            rows: [{ rowId: "quota-row", label: "quota" }],
            errors: [{ message: "SENTINEL_RAW_CREDENTIAL_ERROR", failureCategory: "credentials" }],
          },
          { providerId: "anthropic", rows: [], errors: [] },
          {
            providerId: "copilot",
            rows: [],
            errors: [{ message: "SENTINEL_DISCOVERY_ERROR", failureCategory: "discovery" }],
          },
          {
            providerId: "SENTINEL_PRIVATE_PROVIDER",
            rows: [],
            errors: [{ message: "SENTINEL_PRIVATE_MESSAGE", failureCategory: "provider_api" }],
          },
        ],
      },
    } as QuotaSnapshot;

    const output = settingsDiagnosticsFromSnapshots(quota, undefined, false);

    expect(output).toContain("- openai: partial; reasons credentials");
    expect(output).toContain("- anthropic: no_data; reasons no_data");
    expect(output).toContain("- copilot: error; reasons discovery");
    expect(output).toContain("- google-gemini-cli: unknown; reasons unknown");
    expect(output).not.toContain("SENTINEL_PRIVATE_PROVIDER");
    expect(output).not.toContain("SENTINEL");
  });

  it("marks a known provider with no errors and quota rows successful, but absent evidence unknown", () => {
    const quota = {
      stale: false,
      providers: {
        enabledProviders: ["openai", "anthropic"],
        cards: [{ providerId: "openai", rows: [{ rowId: "quota-row" }], errors: [] }],
      },
    } as QuotaSnapshot;

    const output = settingsDiagnosticsFromSnapshots(quota, undefined, false);

    expect(output).toContain("- openai: success");
    expect(output).toContain("- anthropic: unknown; reasons unknown");
  });

  it("copies once and reports success or a fixed failure without exposing errors", async () => {
    const notify = vi.fn();
    const write = vi.fn().mockResolvedValue(undefined);
    await copySettingsDiagnostics(() => "safe", write, notify);
    expect(write).toHaveBeenCalledExactlyOnceWith("safe");
    expect(notify).toHaveBeenLastCalledWith("success", "Diagnostics copied to clipboard.");
    write.mockRejectedValueOnce(new Error("SENTINEL_SECRET"));
    await copySettingsDiagnostics(() => "safe", write, notify);
    expect(notify).toHaveBeenLastCalledWith(
      "error",
      "Could not copy diagnostics. Check clipboard permissions and try again.",
    );
    expect(JSON.stringify(notify.mock.calls)).not.toContain("SENTINEL");
  });

  it("awaits asynchronous diagnostics collection before copying", async () => {
    const notify = vi.fn();
    const write = vi.fn().mockResolvedValue(undefined);
    await copySettingsDiagnostics(async () => "async-safe", write, notify);
    expect(write).toHaveBeenCalledExactlyOnceWith("async-safe");
    expect(notify).toHaveBeenCalledExactlyOnceWith("success", "Diagnostics copied to clipboard.");
  });

  it("handles an unavailable clipboard without claiming success", async () => {
    const notify = vi.fn();
    await copySettingsDiagnostics(() => "safe", undefined, notify);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      "error",
      "Could not copy diagnostics. Check clipboard permissions and try again.",
    );
  });

  describe("server facts", () => {
    const facts = {
      app: "opencode-quota-gui" as const,
      contractVersion: 2,
      version: "1.3.3",
      build: "1a2b3c4d5e6f",
      runtime: { platform: "win32", arch: "x64", node: "v22.11.0", loadMode: "package" as const },
      usageHistory: {
        engine: "sqlite" as const,
        schemaVersion: 4,
        seriesCount: 3,
        oldestReadingDate: "2026-02-01",
        newestReadingDate: "2026-03-01",
      },
      imports: [{ harness: "codex" as const, enabled: true, status: "ok" as const }],
      analyticsWorker: "failed" as const,
    };

    it("reads the facts once and appends them to the snapshot lines", async () => {
      const read = vi.fn().mockResolvedValue(facts);

      const output = await settingsDiagnosticsWithServerFacts(
        read,
        undefined,
        { issues: [], values: { "usageImport.codex": true } } as unknown as SettingsSnapshot,
        false,
        { appVersion: "1.3.3", build: "1a2b3c4d5e6f", dashboardContractVersion: 2 },
      );

      expect(read).toHaveBeenCalledOnce();
      expect(output).toContain("Usage imports: Claude Code off, Codex on");
      expect(output).toContain("Server build: 1.3.3 (1a2b3c4d5e6f)");
      expect(output).toContain("Import status: Codex enabled, last import ok");
      expect(output).toContain("Analytics worker: failed");
      expect(output).toContain("Build match: same (1a2b3c4d5e6f)");
    });

    it("keeps every snapshot line and says so when the server read rejects", async () => {
      const read = vi.fn().mockRejectedValue(new Error("SENTINEL_SECRET"));

      const output = await settingsDiagnosticsWithServerFacts(
        read,
        undefined,
        {
          issues: [{ label: "SENTINEL_LABEL", key: "k", message: "SENTINEL_ISSUE" }],
          values: {},
        } as unknown as SettingsSnapshot,
        false,
        { appVersion: "1.3.3", build: "1a2b3c4d5e6f", dashboardContractVersion: 2 },
      );

      expect(output).toContain("Application version: 1.3.3");
      expect(output).toContain("Build: 1a2b3c4d5e6f");
      expect(output).toContain("Configuration: issues (1 issue)");
      expect(output).toContain("Server facts: unavailable");
      expect(output).not.toContain("Build match:");
      expect(output).not.toContain("SENTINEL");
    });

    it("prints no server section when the page has no reader", async () => {
      const output = await settingsDiagnosticsWithServerFacts(
        undefined,
        undefined,
        undefined,
        true,
        {
          quotaUnavailable: true,
        },
      );

      expect(output).toContain("Quota: unavailable; stale");
      expect(output).not.toContain("Server facts:");
      expect(output).not.toContain("Server build:");
    });
  });
});
