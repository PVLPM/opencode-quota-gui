import { describe, expect, it } from "vitest";
import {
  formatNativeSettingsCopyDiagnostics,
  projectNativeSettingsCopyDiagnostics,
} from "../src/native/settings-copy-diagnostics.js";

describe("Native Settings Copy diagnostics projection", () => {
  it("projects only validated operational summaries and formats them with fixed labels", () => {
    const diagnostics = projectNativeSettingsCopyDiagnostics({
      appVersion: "1.3.0",
      hostVersion: "2.4.1",
      build: "1a2b3c4d5e6f",
      dashboardContractVersion: 2,
      usageImports: { claudeCode: true, codex: false },
      providerAvailability: {
        enabledCount: 4,
        availableCount: 2,
        status: "partial",
      },
      quota: {
        source: "remote-api",
        status: "partial",
        stale: true,
        providerCount: 3,
        cardCount: 4,
        errorCount: 1,
      },
      configuration: { source: "files", status: "issues", issueCount: 2 },
      pricing: { source: "runtime", stale: true },
      temporal: {
        providers: [
          { discovered: true, phase: "peak" },
          { discovered: false, phase: "offpeak" },
          { discovered: true, phase: "unknown" },
        ],
      },
    });

    expect(diagnostics).toEqual({
      schemaVersion: 1,
      appVersion: "1.3.0",
      hostVersion: "2.4.1",
      build: "1a2b3c4d5e6f",
      dashboardContractVersion: 2,
      usageImports: { claudeCode: true, codex: false },
      providers: {
        enabledCount: 4,
        availableCount: 2,
        availability: "partial",
        status: "partial",
      },
      quota: {
        source: "remote-api",
        status: "partial",
        stale: true,
        providerCount: 3,
        cardCount: 4,
        errorCount: 1,
      },
      configuration: { source: "files", status: "issues", issueCount: 2 },
      pricing: { source: "runtime", status: "stale" },
      temporal: {
        status: "available",
        providerCount: 3,
        discoveredCount: 2,
        phases: { peak: 1, offpeak: 1, mixed: 0, unknown: 1 },
      },
    });

    expect(formatNativeSettingsCopyDiagnostics(diagnostics)).toBe(
      [
        "Native Settings diagnostics",
        "Application version: 1.3.0",
        "Host version: 2.4.1",
        "Build: 1a2b3c4d5e6f",
        "Dashboard contract: 2",
        "Usage imports: Claude Code on, Codex off",
        "Provider availability: partial (2/4 available); status partial",
        "Quota: remote API; partial; stale; 3 providers; 4 cards; 1 error",
        "Configuration: files; issues (2 issues)",
        "Pricing: runtime; stale",
        "Temporal: available; 3 providers; 2 discovered; peak 1, off-peak 1, mixed 0, unknown 1",
      ].join("\n"),
    );
  });

  it("keeps provider statuses and reasons to allowlisted identifiers and fixed enums", () => {
    const diagnostics = projectNativeSettingsCopyDiagnostics({
      providerStatuses: [
        { providerId: "openai", status: "error", reasons: ["credentials"] },
        { providerId: "copilot", status: "unknown", reasons: ["unknown"] },
        { providerId: "anthropic", status: "error", reasons: ["SENTINEL_PRIVATE_REASON"] },
        {
          providerId: "SENTINEL_PRIVATE_PROVIDER",
          status: "error",
          reasons: ["SENTINEL_PRIVATE_REASON"],
        },
      ],
    } as never);

    expect(diagnostics.providers?.statuses).toEqual([
      { providerId: "anthropic", status: "error", reasons: ["unknown"] },
      { providerId: "copilot", status: "unknown", reasons: ["unknown"] },
      { providerId: "openai", status: "error", reasons: ["credentials"] },
    ]);
    expect(formatNativeSettingsCopyDiagnostics(diagnostics)).toContain(
      [
        "Provider diagnostics:",
        "- anthropic: error; reasons unknown",
        "- copilot: unknown; reasons unknown",
        "- openai: error; reasons credentials",
      ].join("\n"),
    );
    expect(JSON.stringify(diagnostics)).not.toContain("SENTINEL");
  });

  it("drops raw status details, freeform strings, identities, paths, and unknown fields", () => {
    const diagnostics = projectNativeSettingsCopyDiagnostics({
      appVersion: "1.3.0",
      build: "C:\\SENTINEL\\build.exe",
      usageImports: { claudeCode: "SENTINEL_IMPORT_STATE", codex: "SENTINEL_IMPORT_STATE" },
      providerAvailability: {
        enabledCount: 1,
        availableCount: 1,
        status: "success",
        providerId: "SENTINEL_PROVIDER_ID",
        accountLabel: "SENTINEL_ACCOUNT_LABEL",
      },
      quota: {
        source: "local-estimate",
        status: "success",
        stale: false,
        providerCount: 1,
        cardCount: 1,
        errorCount: 0,
        statusDetails: [
          { key: "SENTINEL_STATUS_KEY", value: "SENTINEL_STATUS_VALUE" },
          { key: "config_path", value: "C:\\SENTINEL\\private.json" },
        ],
        rawDetails: [{ key: "token", value: "SENTINEL_TOKEN" }],
        providerId: "SENTINEL_RAW_PROVIDER",
        endpoint: "https://SENTINEL_ENDPOINT.invalid/path",
        apiKey: "SENTINEL_CREDENTIAL",
        exception: "SENTINEL_EXCEPTION_TEXT",
      },
      configuration: {
        source: "defaults",
        status: "ready",
        issueCount: 0,
        path: "C:\\SENTINEL\\config.json",
        values: { secret: "SENTINEL_CONFIG_VALUE" },
        content: "SENTINEL_CONFIG_CONTENT",
      },
      pricing: {
        source: "bundled",
        stale: false,
        url: "https://SENTINEL_PRICING_ENDPOINT.invalid",
      },
      temporal: {
        providers: [
          {
            discovered: true,
            phase: "offpeak",
            providerId: "SENTINEL_TEMPORAL_PROVIDER",
            providerLabel: "SENTINEL_TEMPORAL_LABEL",
            modelId: "SENTINEL_MODEL_ID",
            reason: "SENTINEL_TEMPORAL_REASON",
            source: { url: "https://SENTINEL_TEMPORAL_SOURCE.invalid" },
          },
        ],
        statusDetails: "SENTINEL_TEMPORAL_DETAILS",
      },
      statusDetails: [{ key: "SENTINEL_TOP_STATUS", value: "SENTINEL_TOP_VALUE" }],
      configPath: "SENTINEL_TOP_PATH",
      credentials: "SENTINEL_TOP_CREDENTIAL",
      token: "SENTINEL_TOP_TOKEN",
      content: "SENTINEL_TOP_CONTENT",
    } as never);

    const forgedDto = {
      ...diagnostics,
      statusDetails: [{ key: "SENTINEL_FORMATTER_KEY", value: "SENTINEL_FORMATTER_VALUE" }],
      build: "SENTINEL_FORMATTER_BUILD",
      dashboardContractVersion: "SENTINEL_FORMATTER_CONTRACT",
      usageImports: { claudeCode: "SENTINEL_FORMATTER_IMPORT", codex: false },
      quota: {
        ...diagnostics.quota,
        path: "SENTINEL_FORMATTER_PATH",
        endpoint: "SENTINEL_FORMATTER_ENDPOINT",
      },
    };
    const serialized = `${JSON.stringify(diagnostics)}\n${formatNativeSettingsCopyDiagnostics(forgedDto as never)}`;
    for (const sentinel of [
      "SENTINEL_STATUS_KEY",
      "SENTINEL_STATUS_VALUE",
      "SENTINEL_TOKEN",
      "SENTINEL_PROVIDER_ID",
      "SENTINEL_ACCOUNT_LABEL",
      "SENTINEL_RAW_PROVIDER",
      "SENTINEL_ENDPOINT",
      "SENTINEL_CREDENTIAL",
      "SENTINEL_EXCEPTION_TEXT",
      "SENTINEL_CONFIG_VALUE",
      "SENTINEL_CONFIG_CONTENT",
      "SENTINEL_PRICING_ENDPOINT",
      "SENTINEL_TEMPORAL_PROVIDER",
      "SENTINEL_TEMPORAL_LABEL",
      "SENTINEL_MODEL_ID",
      "SENTINEL_TEMPORAL_REASON",
      "SENTINEL_TEMPORAL_SOURCE",
      "SENTINEL_TEMPORAL_DETAILS",
      "SENTINEL_TOP_STATUS",
      "SENTINEL_TOP_VALUE",
      "SENTINEL_TOP_PATH",
      "SENTINEL_TOP_CREDENTIAL",
      "SENTINEL_TOP_TOKEN",
      "SENTINEL_TOP_CONTENT",
      "SENTINEL_FORMATTER_KEY",
      "SENTINEL_FORMATTER_VALUE",
      "SENTINEL_FORMATTER_PATH",
      "SENTINEL_FORMATTER_ENDPOINT",
      "SENTINEL_FORMATTER_BUILD",
      "SENTINEL_FORMATTER_CONTRACT",
      "SENTINEL_FORMATTER_IMPORT",
      "SENTINEL_IMPORT_STATE",
      "private.json",
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
  });

  it("accepts only stable semantic versions and controlled values with bounded counts", () => {
    const diagnostics = projectNativeSettingsCopyDiagnostics({
      appVersion: "01.3.0",
      hostVersion: "C:\\Users\\SENTINEL\\host\\2.4.1",
      build: "C:\\SENTINEL\\build.exe",
      dashboardContractVersion: "2",
      usageImports: { claudeCode: "true", codex: true },
      providerAvailability: {
        enabledCount: 1_000_001,
        availableCount: 1,
        status: "SENTINEL_PROVIDER_STATUS",
      },
      quota: {
        source: "https://SENTINEL_SOURCE.invalid",
        status: "SENTINEL_QUOTA_STATUS",
        stale: "SENTINEL_BOOLEAN",
        errorCount: -1,
      },
      configuration: {
        source: "C:\\SENTINEL\\config.json",
        status: "SENTINEL_CONFIG_STATUS",
        issueCount: 2.5,
      },
      pricing: { source: "SENTINEL_PRICING_SOURCE", stale: "false" },
      temporal: {
        providers: [
          { discovered: true, phase: "SENTINEL_TEMPORAL_PHASE" },
          { discovered: "true", phase: "peak" },
        ],
      },
      error: "SENTINEL_EXCEPTION_TEXT",
    } as never);

    expect(diagnostics).toEqual({ schemaVersion: 1 });
  });

  it("drops malformed build, contract, and usage-import facts instead of copying them", () => {
    for (const build of [
      "unknown",
      "G123456",
      "1a2b3c",
      "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b",
      "1a2b3c4d5e6f-dirty.exe",
      " 1a2b3c4d5e6f",
      { sha: "1a2b3c4d5e6f" },
    ]) {
      expect(projectNativeSettingsCopyDiagnostics({ build } as never).build).toBeUndefined();
      expect(
        formatNativeSettingsCopyDiagnostics({ schemaVersion: 1, build } as never),
      ).not.toContain("Build:");
    }

    for (const dashboardContractVersion of [
      0,
      -1,
      2.5,
      10_000,
      Number.MAX_SAFE_INTEGER,
      "2",
      null,
    ]) {
      const projected = projectNativeSettingsCopyDiagnostics({ dashboardContractVersion } as never);
      expect(projected.dashboardContractVersion).toBeUndefined();
    }

    for (const usageImports of [
      { claudeCode: true },
      { codex: false },
      { claudeCode: "on", codex: "off" },
      { claudeCode: 1, codex: 0 },
      [],
      "SENTINEL_USAGE_IMPORTS",
    ]) {
      expect(
        projectNativeSettingsCopyDiagnostics({ usageImports } as never).usageImports,
      ).toBeUndefined();
    }
  });

  it("keeps dirty builds and a valid contract version, and omits absent ones", () => {
    const dirty = projectNativeSettingsCopyDiagnostics({
      build: "1a2b3c4d5e6f-dirty",
      dashboardContractVersion: 3,
    });
    expect(dirty.build).toBe("1a2b3c4d5e6f-dirty");
    expect(dirty.dashboardContractVersion).toBe(3);
    expect(formatNativeSettingsCopyDiagnostics(dirty)).toContain("Build: 1a2b3c4d5e6f-dirty");
    expect(formatNativeSettingsCopyDiagnostics(dirty)).toContain("Dashboard contract: 3");

    // The formatter re-validates a forged DTO: injected build/contract/import
    // values never reach the clipboard.
    const forged = formatNativeSettingsCopyDiagnostics({
      schemaVersion: 1,
      build: "SENTINEL_FORGED_BUILD",
      dashboardContractVersion: "SENTINEL_FORGED_CONTRACT",
      usageImports: { claudeCode: "SENTINEL_FORGED_IMPORT", codex: true },
    } as never);
    expect(forged).not.toContain("SENTINEL");
    expect(forged).not.toContain("Build:");
    expect(forged).not.toContain("Dashboard contract:");
    expect(forged).not.toContain("Usage imports:");
  });

  it("never turns a thrown exception into copied diagnostics", () => {
    const source = Object.defineProperty({}, "quota", {
      get() {
        throw new Error("SENTINEL_EXCEPTION_TEXT");
      },
    });

    expect(() => projectNativeSettingsCopyDiagnostics(source as never)).not.toThrow();
    const diagnostics = projectNativeSettingsCopyDiagnostics(source as never);
    expect(diagnostics).toEqual({ schemaVersion: 1 });
    expect(formatNativeSettingsCopyDiagnostics(diagnostics)).toBe("Native Settings diagnostics");
    expect(JSON.stringify(diagnostics)).not.toContain("SENTINEL_EXCEPTION_TEXT");

    const forgedDto = Object.defineProperty({ schemaVersion: 1 }, "quota", {
      get() {
        throw new Error("SENTINEL_FORMATTER_EXCEPTION_TEXT");
      },
    });
    expect(() => formatNativeSettingsCopyDiagnostics(forgedDto as never)).not.toThrow();
    expect(formatNativeSettingsCopyDiagnostics(forgedDto as never)).toBe(
      "Native Settings diagnostics",
    );
  });

  it("reads changing getters only once while projecting and formatting", () => {
    let projectedVersionReads = 0;
    let projectedSourceReads = 0;
    let temporalProvidersReads = 0;
    let temporalDiscoveredReads = 0;
    let temporalPhaseReads = 0;
    const temporalProvider = {
      get discovered() {
        temporalDiscoveredReads += 1;
        return temporalDiscoveredReads === 1 ? true : "SENTINEL_DISCOVERED";
      },
      get phase() {
        temporalPhaseReads += 1;
        return temporalPhaseReads === 1 ? "peak" : "SENTINEL_PHASE";
      },
    };
    const hostileInput = {
      get appVersion() {
        projectedVersionReads += 1;
        return projectedVersionReads === 1 ? "1.2.3" : "SENTINEL_PROJECT_VERSION";
      },
      quota: {
        get source() {
          projectedSourceReads += 1;
          return projectedSourceReads === 1 ? "remote-api" : "SENTINEL_PROJECT_SOURCE";
        },
      },
      temporal: {
        get providers() {
          temporalProvidersReads += 1;
          return [temporalProvider];
        },
      },
    };
    const projected = projectNativeSettingsCopyDiagnostics(hostileInput as never);
    expect(projectedVersionReads).toBe(1);
    expect(projectedSourceReads).toBe(1);
    expect(temporalProvidersReads).toBe(1);
    expect(temporalDiscoveredReads).toBe(1);
    expect(temporalPhaseReads).toBe(1);
    expect(JSON.stringify(projected)).not.toContain("SENTINEL");

    let formattedVersionReads = 0;
    let formattedStatusReads = 0;
    const hostileDto = {
      schemaVersion: 1,
      get appVersion() {
        formattedVersionReads += 1;
        return formattedVersionReads === 1 ? "2.3.4" : "SENTINEL_FORMATTER_VERSION";
      },
      quota: {
        get status() {
          formattedStatusReads += 1;
          return formattedStatusReads === 1 ? "success" : "SENTINEL_FORMATTER_STATUS";
        },
      },
    };
    const formatted = formatNativeSettingsCopyDiagnostics(hostileDto as never);
    expect(formattedVersionReads).toBe(1);
    expect(formattedStatusReads).toBe(1);
    expect(formatted).toContain("Application version: 2.3.4");
    expect(formatted).not.toContain("SENTINEL");
  });
});
