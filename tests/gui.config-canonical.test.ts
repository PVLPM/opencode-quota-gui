import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createGuiSettingsStore } from "../src/gui/config.js";
import { buildCardId, buildProviderScopeCardId } from "../src/gui/identity.js";
import {
  buildConfigLayerCandidates,
  createLoadConfigMeta,
  GUI_CONFIG_RELATIVE_PATH,
  getGuiConfigPath,
  loadConfigLayered,
} from "../src/lib/config.js";
import { dashboardProviderScopeHash } from "../src/lib/dashboard-visibility.js";
import {
  createGuiConfigWorkspace,
  type GuiConfigWorkspace,
  quotaConfigSource,
  quotaSidecarConfigSource,
  writeGuiCanonicalConfig,
  writeQuotaSidecarConfig,
  writeQuotaToastConfig,
} from "./helpers/config-loader-test-harness.js";
import { symlinkOrSkip } from "./helpers/symlink-capability.js";

const workspaces: GuiConfigWorkspace[] = [];

function makeWorkspace(): GuiConfigWorkspace {
  const workspace = createGuiConfigWorkspace("opencode-quota-gui-canonical-");
  workspaces.push(workspace);
  return workspace;
}

afterEach(() => {
  for (const workspace of workspaces.splice(0)) {
    workspace.cleanup();
  }
});

async function load(workspace: GuiConfigWorkspace) {
  const meta = createLoadConfigMeta();
  const config = await loadConfigLayered(undefined, meta, {
    configRootDir: workspace.workspaceRoot,
    globalConfigDir: workspace.configDir,
  });
  return { config, meta };
}

describe("canonical dashboard config layer", () => {
  it("places the canonical candidate after global legacy layers and before project layers", () => {
    const workspace = makeWorkspace();
    const candidates = buildConfigLayerCandidates(workspace.configDir, workspace.workspaceRoot);

    const canonicalIndex = candidates.findIndex((candidate) => candidate.kind === "canonical");
    expect(canonicalIndex).toBeGreaterThan(0);
    expect(candidates.filter((candidate) => candidate.kind === "canonical")).toHaveLength(1);
    expect(candidates[canonicalIndex]).toMatchObject({
      path: getGuiConfigPath(workspace.configDir),
      kind: "canonical",
      scope: "global",
    });
    expect(
      candidates.slice(0, canonicalIndex).every((candidate) => candidate.scope === "global"),
    ).toBe(true);
    expect(
      candidates.slice(canonicalIndex + 1).every((candidate) => candidate.scope === "workspace"),
    ).toBe(true);
    expect(GUI_CONFIG_RELATIVE_PATH).toBe("opencode-quota-gui/config.jsonc");
  });

  it("applies canonical keys that lower layers do not override and keeps project keys", async () => {
    const workspace = makeWorkspace();
    writeQuotaSidecarConfig(workspace.workspaceRoot, {
      minIntervalMs: 1000,
    });
    writeGuiCanonicalConfig(workspace, {
      accountingDetail: "summary",
      waitForQuotaReset: false,
    });

    const { config, meta } = await load(workspace);

    expect(config.accountingDetail).toBe("summary");
    expect(config.waitForQuotaReset).toBe(false);
    expect(config.minIntervalMs).toBe(1000);
    expect(meta.settingSources.accountingDetail).toBe(workspace.guiConfigPath);
    expect(meta.settingSources.minIntervalMs).toBe(
      quotaSidecarConfigSource(workspace.workspaceRoot),
    );
    expect(meta.configIssues).toEqual([]);
  });

  it("loads the Native notification policy without replacing legacy reset configuration", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, {
      nativeQuotaNotifications: {
        enabled: false,
        reset: { windows: [] },
      },
      resetNotifications: { enabled: true, windows: ["daily"] },
    });

    const { config, meta } = await load(workspace);

    expect(config.nativeQuotaNotifications).toEqual({
      enabled: false,
      low: { enabled: true, thresholdRemainingPercent: 10 },
      exhausted: { enabled: true },
      modelChangeToastEnabled: true,
      reset: { enabled: true, windows: [] },
      providerError: { enabled: true },
      duplicateCooldownMinutes: 30,
    });
    expect(config.resetNotifications).toEqual({ enabled: true, windows: ["daily"] });
    expect(meta.settingSources.nativeQuotaNotifications).toBe(workspace.guiConfigPath);
    expect(meta.settingSources["resetNotifications.enabled"]).toBe(workspace.guiConfigPath);
    expect(meta.configIssues).toEqual([]);
  });

  it("migrates explicit legacy threshold and cooldown aliases unless canonical fields override them", async () => {
    const legacyWorkspace = makeWorkspace();
    writeGuiCanonicalConfig(legacyWorkspace, {
      lowQuotaThresholdRemainingPercent: 20,
      duplicateCooldownMinutes: 5,
      nativeQuotaNotifications: { reset: { enabled: false } },
    });

    const { config: legacyConfig } = await load(legacyWorkspace);
    expect(legacyConfig.nativeQuotaNotifications).toEqual({
      enabled: true,
      low: { enabled: true, thresholdRemainingPercent: 20 },
      exhausted: { enabled: true },
      modelChangeToastEnabled: true,
      reset: {
        enabled: false,
        windows: ["fiveHour", "hourly", "daily", "weekly", "monthly", "yearly"],
      },
      providerError: { enabled: true },
      duplicateCooldownMinutes: 5,
    });

    const canonicalWorkspace = makeWorkspace();
    writeGuiCanonicalConfig(canonicalWorkspace, {
      lowQuotaThresholdRemainingPercent: 20,
      duplicateCooldownMinutes: 5,
      nativeQuotaNotifications: {
        low: { thresholdRemainingPercent: 25 },
        duplicateCooldownMinutes: 7,
      },
    });

    const { config: canonicalConfig } = await load(canonicalWorkspace);
    expect(canonicalConfig.nativeQuotaNotifications.low.thresholdRemainingPercent).toBe(25);
    expect(canonicalConfig.nativeQuotaNotifications.duplicateCooldownMinutes).toBe(7);
    expect(canonicalConfig.lowQuotaThresholdRemainingPercent).toBe(20);
    expect(canonicalConfig.duplicateCooldownMinutes).toBe(5);
  });

  it("keeps explicit Native fields ahead of legacy aliases from higher config layers", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, {
      nativeQuotaNotifications: {
        low: { thresholdRemainingPercent: 25 },
        duplicateCooldownMinutes: 7,
      },
    });
    writeQuotaSidecarConfig(workspace.workspaceRoot, {
      lowQuotaThresholdRemainingPercent: 20,
      duplicateCooldownMinutes: 5,
    });

    const { config } = await load(workspace);

    expect(config.nativeQuotaNotifications.low.thresholdRemainingPercent).toBe(25);
    expect(config.nativeQuotaNotifications.duplicateCooldownMinutes).toBe(7);
    expect(config.lowQuotaThresholdRemainingPercent).toBe(20);
    expect(config.duplicateCooldownMinutes).toBe(5);
  });

  it("lets project values win on keys the canonical file also sets", async () => {
    const workspace = makeWorkspace();
    writeQuotaSidecarConfig(workspace.workspaceRoot, {
      minIntervalMs: 2222,
      accountingDetail: "detailed",
    });
    writeGuiCanonicalConfig(workspace, {
      minIntervalMs: 1111,
      accountingDetail: "summary",
      waitForQuotaReset: false,
    });

    const { config, meta } = await load(workspace);

    expect(config.minIntervalMs).toBe(2222);
    expect(config.accountingDetail).toBe("detailed");
    expect(config.waitForQuotaReset).toBe(false);
    expect(meta.settingSources.minIntervalMs).toBe(
      quotaSidecarConfigSource(workspace.workspaceRoot),
    );
    expect(meta.settingSources.accountingDetail).toBe(
      quotaSidecarConfigSource(workspace.workspaceRoot),
    );
    expect(meta.settingSources.waitForQuotaReset).toBe(workspace.guiConfigPath);
    expect(meta.configIssues).toEqual([]);
  });

  it("keeps canonical global precedence over legacy layers in the same root", async () => {
    const workspace = makeWorkspace();
    writeQuotaSidecarConfig(workspace.configDir, {
      minIntervalMs: 1000,
      percentDisplayMode: "used",
      accountingDetail: "detailed",
    });
    writeGuiCanonicalConfig(workspace, { minIntervalMs: 2000, accountingDetail: "summary" });

    const { config, meta } = await load(workspace);

    expect(config.minIntervalMs).toBe(2000);
    expect(config.accountingDetail).toBe("summary");
    expect(config.percentDisplayMode).toBe("used");
    expect(meta.settingSources.minIntervalMs).toBe(workspace.guiConfigPath);
    expect(meta.settingSources.accountingDetail).toBe(workspace.guiConfigPath);
    expect(meta.settingSources.percentDisplayMode).toBe(
      quotaSidecarConfigSource(workspace.configDir),
    );
    expect(meta.configIssues).toEqual([]);
  });

  it("deduplicates project candidates when the project root is the global config dir", async () => {
    const workspace = makeWorkspace();
    writeQuotaSidecarConfig(workspace.configDir, { minIntervalMs: 1000 });
    writeGuiCanonicalConfig(workspace, {
      minIntervalMs: 2000,
      waitForQuotaReset: false,
      opencodeMonthlyLimit: 0,
    });

    const candidates = buildConfigLayerCandidates(workspace.configDir, workspace.configDir);
    expect(candidates.some((candidate) => candidate.scope === "workspace")).toBe(false);
    expect(candidates.filter((candidate) => candidate.kind === "canonical")).toHaveLength(1);

    const meta = createLoadConfigMeta();
    const config = await loadConfigLayered(undefined, meta, {
      configRootDir: workspace.configDir,
      globalConfigDir: workspace.configDir,
    });

    expect(config.minIntervalMs).toBe(2000);
    expect(config.waitForQuotaReset).toBe(false);
    expect(config.opencodeMonthlyLimit).toBe(0);
    expect(meta.settingSources.minIntervalMs).toBe(workspace.guiConfigPath);
    expect(meta.settingSources.opencodeMonthlyLimit).toBe(workspace.guiConfigPath);
    expect(meta.configIssues).toEqual([]);
  });

  it("preserves false and zero values from the canonical file", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, {
      waitForQuotaReset: false,
      resetTimeDecimals: 0,
      opencodeMonthlyLimit: 0,
    });

    const { config, meta } = await load(workspace);

    expect(config.waitForQuotaReset).toBe(false);
    expect(config.resetTimeDecimals).toBe(0);
    expect(config.opencodeMonthlyLimit).toBe(0);
    expect(meta.settingSources.waitForQuotaReset).toBe(workspace.guiConfigPath);
    expect(meta.settingSources.resetTimeDecimals).toBe(workspace.guiConfigPath);
    expect(meta.settingSources.opencodeMonthlyLimit).toBe(workspace.guiConfigPath);
  });

  it("defaults both grey usage switches off and reads explicit booleans from the canonical file", async () => {
    const defaultsWorkspace = makeWorkspace();
    writeGuiCanonicalConfig(defaultsWorkspace, { accountingDetail: "summary" });
    const defaults = await load(defaultsWorkspace);
    expect(defaults.config.greySessionHeaderUsage).toBe(false);
    expect(defaults.config.greyDashboardUsage).toBe(false);
    expect(defaults.meta.settingSources).not.toHaveProperty("greySessionHeaderUsage");
    expect(defaults.meta.settingSources).not.toHaveProperty("greyDashboardUsage");

    const configuredWorkspace = makeWorkspace();
    writeGuiCanonicalConfig(configuredWorkspace, {
      greySessionHeaderUsage: true,
      greyDashboardUsage: false,
    });
    const configured = await load(configuredWorkspace);
    expect(configured.config.greySessionHeaderUsage).toBe(true);
    expect(configured.config.greyDashboardUsage).toBe(false);
    expect(configured.meta.settingSources.greySessionHeaderUsage).toBe(
      configuredWorkspace.guiConfigPath,
    );
    expect(configured.meta.settingSources.greyDashboardUsage).toBe(
      configuredWorkspace.guiConfigPath,
    );
  });

  it("does not suppress the legacy layer in the same root", async () => {
    const workspace = makeWorkspace();
    writeQuotaToastConfig(workspace.configDir, {
      percentDisplayMode: "used",
      accountingDetail: "detailed",
    });
    writeGuiCanonicalConfig(workspace, { minIntervalMs: 2000 });

    const { config, meta } = await load(workspace);

    expect(config.percentDisplayMode).toBe("used");
    expect(config.accountingDetail).toBe("detailed");
    expect(config.minIntervalMs).toBe(2000);
    expect(meta.settingSources.percentDisplayMode).toBe(quotaConfigSource(workspace.configDir));
    expect(meta.settingSources.minIntervalMs).toBe(workspace.guiConfigPath);
  });

  it("parses JSONC comments and trailing commas", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(
      workspace,
      `{
  // GUI-owned values
  "percentDisplayMode": "used",
  "resetTimeDecimals": 2,
  "opencodeGoWindows": ["weekly"],
}
`,
    );

    const { config, meta } = await load(workspace);

    expect(config.percentDisplayMode).toBe("used");
    expect(config.resetTimeDecimals).toBe(2);
    expect(config.opencodeGoWindows).toEqual(["weekly"]);
    expect(meta.configIssues).toEqual([]);
  });

  it("keeps lower layers working on a malformed canonical file and never overwrites it", async () => {
    const workspace = makeWorkspace();
    writeQuotaSidecarConfig(workspace.workspaceRoot, { accountingDetail: "detailed" });
    writeGuiCanonicalConfig(workspace, '{ "accountingDetail": ');
    const before = readFileSync(workspace.guiConfigPath, "utf8");

    const { config, meta } = await load(workspace);

    expect(config.accountingDetail).toBe("detailed");
    expect(meta.source).toBe("files");
    const issue = meta.configIssues.find((entry) => entry.path === workspace.guiConfigPath);
    expect(issue).toBeDefined();
    expect(issue?.key).toBe("$root");
    expect(issue?.message).toMatch(/malformed/i);
    expect(readFileSync(workspace.guiConfigPath, "utf8")).toBe(before);
  });

  it("reads dashboard.port and reports an invalid port as an issue", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { dashboard: { port: 4999 } });

    const configured = await load(workspace);
    expect(configured.config.dashboard.port).toBe(4999);
    expect(configured.meta.settingSources["dashboard.port"]).toBe(workspace.guiConfigPath);

    writeGuiCanonicalConfig(workspace, { dashboard: { port: 70000 } });
    const invalid = await load(workspace);
    expect(invalid.config.dashboard.port).toBe(4144);
    expect(invalid.meta.configIssues.some((entry) => entry.key === "dashboard.port")).toBe(true);
  });

  it("defaults dashboard.enabled to false and validates an explicit boolean", async () => {
    const workspace = makeWorkspace();
    // Absence is the upgrade path from <= 1.2.0: no web listener by default.
    writeGuiCanonicalConfig(workspace, { dashboard: { port: 4999 } });
    const absent = await load(workspace);
    expect(absent.config.dashboard.enabled).toBe(false);
    expect(absent.meta.settingSources).not.toHaveProperty("dashboard.enabled");

    writeGuiCanonicalConfig(workspace, { dashboard: { enabled: true, port: 4999 } });
    const enabled = await load(workspace);
    expect(enabled.config.dashboard.enabled).toBe(true);
    expect(enabled.meta.settingSources["dashboard.enabled"]).toBe(workspace.guiConfigPath);

    writeGuiCanonicalConfig(workspace, { dashboard: { enabled: false } });
    const disabled = await load(workspace);
    expect(disabled.config.dashboard.enabled).toBe(false);
    expect(disabled.meta.settingSources["dashboard.enabled"]).toBe(workspace.guiConfigPath);

    writeGuiCanonicalConfig(workspace, { dashboard: { enabled: "yes" } });
    const invalid = await load(workspace);
    expect(invalid.config.dashboard.enabled).toBe(false);
    expect(invalid.meta.configIssues.some((entry) => entry.key === "dashboard.enabled")).toBe(true);
  });

  it("defaults dashboard.providerOrder to an empty list when the key is absent", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { minIntervalMs: 500 });

    const { config, meta } = await load(workspace);

    expect(config.dashboard.providerOrder).toEqual([]);
    expect(meta.settingSources).not.toHaveProperty("dashboard.providerOrder");
    expect(meta.configIssues).toEqual([]);
  });

  it("reads, dedupes, and merges dashboard.providerOrder across layers", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, {
      dashboard: { providerOrder: ["provider-b", "provider-a", "provider-b"] },
    });

    const global = await load(workspace);
    expect(global.config.dashboard.providerOrder).toEqual(["provider-b", "provider-a"]);
    expect(global.meta.settingSources["dashboard.providerOrder"]).toBe(workspace.guiConfigPath);

    writeQuotaSidecarConfig(workspace.workspaceRoot, {
      dashboard: { providerOrder: ["project-first", "provider-a"] },
    });

    const merged = await load(workspace);
    expect(merged.config.dashboard.providerOrder).toEqual(["project-first", "provider-a"]);
    expect(merged.meta.settingSources["dashboard.providerOrder"]).toBe(
      quotaSidecarConfigSource(workspace.workspaceRoot),
    );
  });

  it("rejects invalid dashboard.providerOrder entries and caps the list", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, {
      dashboard: { providerOrder: ["provider-a", 7] },
    });

    const invalid = await load(workspace);
    expect(invalid.config.dashboard.providerOrder).toEqual([]);
    const issue = invalid.meta.configIssues.find(
      (entry) => entry.key === "dashboard.providerOrder",
    );
    expect(issue?.message).toMatch(/array of id strings/);

    const oversized = Array.from({ length: 501 }, (_value, index) => `provider-${index}`);
    writeGuiCanonicalConfig(workspace, {
      dashboard: { providerOrder: oversized },
    });

    const capped = await load(workspace);
    expect(capped.config.dashboard.providerOrder).toHaveLength(500);
    expect(capped.config.dashboard.providerOrder[0]).toBe("provider-0");
    expect(capped.config.dashboard.providerOrder[499]).toBe("provider-499");
  });

  it("defaults dashboard.cardOrder to an empty list when the key is absent", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { minIntervalMs: 500 });

    const { config, meta } = await load(workspace);

    expect(config.dashboard.cardOrder).toEqual([]);
    expect(meta.settingSources).not.toHaveProperty("dashboard.cardOrder");
    expect(meta.configIssues).toEqual([]);
  });

  it("defaults dashboard.rowOrder to an empty map and reads sparse per-card lists", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { minIntervalMs: 500 });

    const empty = await load(workspace);
    expect(empty.config.dashboard.rowOrder).toEqual({});
    expect(empty.meta.settingSources).not.toHaveProperty("dashboard.rowOrder");

    writeGuiCanonicalConfig(workspace, {
      dashboard: {
        rowOrder: { "card-b": ["row-2", "row-1", "row-2"], "card-a": [] },
      },
    });

    const global = await load(workspace);
    expect(global.config.dashboard.rowOrder).toEqual({
      "card-b": ["row-2", "row-1"],
      "card-a": [],
    });
    expect(global.meta.settingSources["dashboard.rowOrder"]).toBe(workspace.guiConfigPath);

    writeQuotaSidecarConfig(workspace.workspaceRoot, {
      dashboard: { rowOrder: { "card-c": ["row-1"] } },
    });

    const merged = await load(workspace);
    expect(merged.config.dashboard.rowOrder).toEqual({ "card-c": ["row-1"] });
    expect(merged.meta.settingSources["dashboard.rowOrder"]).toBe(
      quotaSidecarConfigSource(workspace.workspaceRoot),
    );
  });

  it("rejects a malformed dashboard.rowOrder and caps each card list", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { dashboard: { rowOrder: { "card-a": "row-1" } } });

    const invalid = await load(workspace);
    expect(invalid.config.dashboard.rowOrder).toEqual({});
    const issue = invalid.meta.configIssues.find((entry) => entry.key === "dashboard.rowOrder");
    expect(issue?.message).toMatch(/card ids mapped to row-id lists/);

    writeGuiCanonicalConfig(workspace, { dashboard: { rowOrder: null } });
    const nullValue = await load(workspace);
    expect(nullValue.config.dashboard.rowOrder).toEqual({});
    expect(nullValue.meta.configIssues.some((entry) => entry.key === "dashboard.rowOrder")).toBe(
      true,
    );

    const oversized = Array.from({ length: 501 }, (_value, index) => `row-${index}`);
    writeGuiCanonicalConfig(workspace, {
      dashboard: { rowOrder: { "card-a": oversized } },
    });

    const capped = await load(workspace);
    expect(capped.config.dashboard.rowOrder["card-a"]).toHaveLength(500);
    expect(capped.config.dashboard.rowOrder["card-a"]?.[0]).toBe("row-0");
    expect(capped.config.dashboard.rowOrder["card-a"]?.[499]).toBe("row-499");
  });

  it("reads, dedupes, and retains unknown dashboard.cardOrder ids across layers", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, {
      dashboard: { cardOrder: ["card-b", "unknown-card", "card-b"] },
    });

    const global = await load(workspace);
    expect(global.config.dashboard.cardOrder).toEqual(["card-b", "unknown-card"]);
    expect(global.meta.settingSources["dashboard.cardOrder"]).toBe(workspace.guiConfigPath);

    writeQuotaSidecarConfig(workspace.workspaceRoot, {
      dashboard: { cardOrder: ["project-card", "card-b"] },
    });

    const merged = await load(workspace);
    expect(merged.config.dashboard.cardOrder).toEqual(["project-card", "card-b"]);
    expect(merged.meta.settingSources["dashboard.cardOrder"]).toBe(
      quotaSidecarConfigSource(workspace.workspaceRoot),
    );
  });

  it("rejects a null or invalid dashboard.cardOrder and caps the list", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { dashboard: { cardOrder: null } });

    const nullValue = await load(workspace);
    expect(nullValue.config.dashboard.cardOrder).toEqual([]);
    expect(nullValue.meta.configIssues.some((entry) => entry.key === "dashboard.cardOrder")).toBe(
      true,
    );

    writeGuiCanonicalConfig(workspace, {
      dashboard: { cardOrder: ["card-a", 7] },
    });

    const invalid = await load(workspace);
    expect(invalid.config.dashboard.cardOrder).toEqual([]);
    const issue = invalid.meta.configIssues.find((entry) => entry.key === "dashboard.cardOrder");
    expect(issue?.message).toMatch(/array of id strings/);

    const oversized = Array.from({ length: 501 }, (_value, index) => `card-${index}`);
    writeGuiCanonicalConfig(workspace, {
      dashboard: { cardOrder: oversized },
    });

    const capped = await load(workspace);
    expect(capped.config.dashboard.cardOrder).toHaveLength(500);
    expect(capped.config.dashboard.cardOrder[0]).toBe("card-0");
    expect(capped.config.dashboard.cardOrder[499]).toBe("card-499");
  });

  it("normalizes a markerless legacy scope card id to a provider group hide", async () => {
    const workspace = makeWorkspace();
    const scope = buildProviderScopeCardId("openai");
    const account = buildCardId("openai", "account-1");
    const bareScopeHash = dashboardProviderScopeHash("openai");
    const rawHiddenCards = [scope, account, "unknown-hidden-card", bareScopeHash];

    writeGuiCanonicalConfig(workspace, {
      dashboard: { hiddenCards: rawHiddenCards },
    });
    const before = readFileSync(workspace.guiConfigPath, "utf8");

    const { config, meta } = await load(workspace);

    expect(config.dashboard.hiddenCards).toEqual([
      "openai",
      account,
      "unknown-hidden-card",
      bareScopeHash,
    ]);
    expect(config.dashboard.hiddenCardsVersion).toBe(2);
    expect(meta.settingSources["dashboard.hiddenCards"]).toBe(workspace.guiConfigPath);
    expect(meta.settingSources).not.toHaveProperty("dashboard.hiddenCardsVersion");
    // Reading only normalizes the effective config; the file stays untouched.
    expect(readFileSync(workspace.guiConfigPath, "utf8")).toBe(before);
  });

  it("preserves an exact provider-scope card id under hiddenCardsVersion 2", async () => {
    const workspace = makeWorkspace();
    const scope = buildProviderScopeCardId("openai");
    const sibling = buildCardId("openai", "account-1");

    writeGuiCanonicalConfig(workspace, {
      dashboard: {
        hiddenCardsVersion: 2,
        hiddenCards: [scope],
      },
    });

    const { config, meta } = await load(workspace);

    expect(config.dashboard.hiddenCards).toEqual([scope]);
    expect(config.dashboard.hiddenCards).not.toContain(sibling);
    expect(config.dashboard.hiddenCardsVersion).toBe(2);
    expect(meta.settingSources["dashboard.hiddenCardsVersion"]).toBe(workspace.guiConfigPath);
  });

  it("treats explicit version 1 as legacy and an unknown version as a reported issue", async () => {
    const workspace = makeWorkspace();
    const scope = buildProviderScopeCardId("opencode-go");

    writeGuiCanonicalConfig(workspace, {
      dashboard: { hiddenCardsVersion: 1, hiddenCards: [scope] },
    });
    const legacy = await load(workspace);
    expect(legacy.config.dashboard.hiddenCards).toEqual(["opencode-go"]);
    expect(legacy.config.dashboard.hiddenCardsVersion).toBe(2);
    expect(legacy.meta.configIssues).toEqual([]);

    writeGuiCanonicalConfig(workspace, {
      dashboard: { hiddenCardsVersion: 3, hiddenCards: [scope] },
    });
    const invalid = await load(workspace);
    expect(invalid.config.dashboard.hiddenCards).toEqual(["opencode-go"]);
    expect(
      invalid.meta.configIssues.some((entry) => entry.key === "dashboard.hiddenCardsVersion"),
    ).toBe(true);
  });

  it("normalizes each dashboard layer by its own hiddenCardsVersion marker", async () => {
    const workspace = makeWorkspace();
    const scope = buildProviderScopeCardId("openai");

    writeGuiCanonicalConfig(workspace, {
      dashboard: { hiddenCardsVersion: 2, hiddenCards: [scope] },
    });
    writeQuotaSidecarConfig(workspace.workspaceRoot, {
      dashboard: { hiddenCards: [scope] },
    });

    const merged = await load(workspace);

    expect(merged.config.dashboard.hiddenCards).toEqual(["openai"]);
    expect(merged.meta.settingSources["dashboard.hiddenCards"]).toBe(
      quotaSidecarConfigSource(workspace.workspaceRoot),
    );
  });

  it("ignores a sibling config.json and raises an unread issue for it", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { minIntervalMs: 500 });
    writeFileSync(workspace.guiConfigJsonPath, JSON.stringify({ accountingDetail: "detailed" }));

    const snapshot = await createGuiSettingsStore({
      configDir: workspace.configDir,
      workspaceRoot: workspace.workspaceRoot,
    }).settings();

    expect(snapshot.values.accountingDetail).toBe("summary");
    const siblingIssue = snapshot.issues.find((issue) => issue.message.includes("config.json"));
    expect(siblingIssue).toBeDefined();
    for (const issue of snapshot.issues) {
      expect(issue.label).not.toContain(workspace.tempDir);
      expect(issue.message).not.toContain(workspace.tempDir);
    }
  });

  it("still works when only the canonical file exists", async () => {
    const workspace = makeWorkspace();
    writeGuiCanonicalConfig(workspace, { enabledProviders: [] });

    const { config, meta } = await load(workspace);

    expect(meta.source).toBe("files");
    expect(meta.paths).toEqual([workspace.guiConfigPath]);
    expect(config.enabledProviders).toEqual([]);
  });
});

/**
 * A workspace root path that reaches the same real directory as `dir` but with
 * a differently cased final segment: the natural Windows/macOS case alias when
 * that path already resolves, otherwise a junction/symlink at the same
 * differently cased name. Returns `undefined` after a capability skip when
 * neither is possible.
 */
function differentlyCasedAliasFor(
  context: { skip: (note?: string) => void },
  dir: string,
): string | undefined {
  const base = basename(dir);
  const upper = base.toUpperCase();
  if (upper === base) return undefined;

  const alias = join(dirname(dir), upper);
  if (existsSync(alias)) {
    // A case-insensitive root already resolves the differently cased name.
    if (realpathSync.native(alias) === realpathSync.native(dir)) return alias;
    context.skip("a differently cased path exists here but is a distinct real directory");
    return undefined;
  }

  const linkType = process.platform === "win32" ? "junction" : "dir";
  return symlinkOrSkip(context, dir, alias, linkType) ? alias : undefined;
}

async function expectAliasResolvesAsGlobal(
  workspace: GuiConfigWorkspace,
  aliasRoot: string,
): Promise<void> {
  expect(realpathSync.native(aliasRoot)).toBe(realpathSync.native(workspace.configDir));

  writeQuotaSidecarConfig(workspace.configDir, {
    minIntervalMs: 1000,
    accountingDetail: "detailed",
  });
  writeGuiCanonicalConfig(workspace, { minIntervalMs: 2000 });

  const meta = createLoadConfigMeta();
  const config = await loadConfigLayered(undefined, meta, {
    configRootDir: aliasRoot,
    globalConfigDir: workspace.configDir,
  });

  expect(config.minIntervalMs).toBe(2000);
  expect(config.accountingDetail).toBe("detailed");
  expect(meta.settingSources.minIntervalMs).toBe(workspace.guiConfigPath);
  expect(meta.globalConfigPaths).toContain(workspace.guiConfigPath);
  expect(meta.workspaceConfigPaths).toEqual([]);
  expect(meta.configIssues).toEqual([]);

  const candidates = buildConfigLayerCandidates(workspace.configDir, aliasRoot);
  expect(candidates.some((candidate) => candidate.scope === "workspace")).toBe(false);
}

describe("same-root layer identity", () => {
  it("deduplicates a differently cased workspace root that is the global config dir", async (context) => {
    const workspace = makeWorkspace();
    const aliasRoot = differentlyCasedAliasFor(context, workspace.configDir);
    if (aliasRoot === undefined) return;

    await expectAliasResolvesAsGlobal(workspace, aliasRoot);
  });

  it("deduplicates a junction or symlinked workspace root aliasing the global config dir", async (context) => {
    const workspace = makeWorkspace();
    const aliasRoot = join(workspace.tempDir, "alias-root");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    if (!symlinkOrSkip(context, workspace.configDir, aliasRoot, linkType)) return;

    await expectAliasResolvesAsGlobal(workspace, aliasRoot);
  });

  it("keeps a genuinely case-distinct project root as a project layer", async (context) => {
    const workspace = makeWorkspace();
    const distinctRoot = join(workspace.tempDir, "CONFIG");
    mkdirSync(distinctRoot, { recursive: true });
    if (realpathSync.native(distinctRoot) === realpathSync.native(workspace.configDir)) {
      context.skip("this filesystem is case-insensitive; case-distinct roots cannot coexist");
      return;
    }

    writeQuotaSidecarConfig(workspace.configDir, { minIntervalMs: 1000 });
    writeGuiCanonicalConfig(workspace, { minIntervalMs: 2000 });
    writeQuotaSidecarConfig(distinctRoot, { minIntervalMs: 3000 });

    const meta = createLoadConfigMeta();
    const config = await loadConfigLayered(undefined, meta, {
      configRootDir: distinctRoot,
      globalConfigDir: workspace.configDir,
    });

    expect(config.minIntervalMs).toBe(3000);
    expect(meta.settingSources.minIntervalMs).toBe(quotaSidecarConfigSource(distinctRoot));
  });
});
