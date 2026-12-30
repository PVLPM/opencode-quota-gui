/**
 * Configuration loader for the opencode-quota-gui product.
 *
 * `loadConfig` is the runtime loader: canonical GUI config plus defaults only.
 * `loadConfigLayered` retains the full precedence below for the explicit
 * legacy settings import/preview:
 * - Global/user config provides defaults.
 * - Workspace config at the resolved config root overrides ordinary settings.
 * - SDK config is used only as a fallback when no file-backed config exists.
 */

import { existsSync, realpathSync } from "fs";
import { join } from "path";
import { ANTHROPIC_OAUTH_MIN_POLL_INTERVAL_MS } from "./anthropic-oauth-throttle.js";
import {
  DASHBOARD_HIDDEN_CARDS_VERSION,
  normalizeLegacyDashboardHiddenCards,
} from "./dashboard-visibility.js";
import { isResetTimeDecimals } from "./format-utils.js";
import {
  buildOpenCodeConfigCandidates,
  readOpenCodeConfigCandidate,
} from "./opencode-config-read.js";
import { getOpencodeRuntimeDirs } from "./opencode-runtime-paths.js";
import { getQuotaProviderRegistration, normalizeQuotaProviderId } from "./provider-metadata.js";
import { isQuotaFormatStyle, resolveQuotaFormatStyle } from "./quota-format-style.js";
import { cloneQuotaProviders, validateQuotaProviders } from "./quota-providers.js";
import type {
  CursorQuotaPlan,
  PercentDisplayMode,
  PercentLabelStyle,
  PricingSnapshotSource,
  QuotaDashboardConfig,
  QuotaResetWindow,
  QuotaToastConfig,
  SessionTokenScope,
  TuiCommandDisplay,
} from "./types.js";
import { DASHBOARD_HIDDEN_ID_LIMIT, DEFAULT_CONFIG } from "./types.js";

export const QUOTA_TOAST_CONFIG_RELATIVE_PATHS = [
  "opencode-quota/quota-toast.jsonc",
  "opencode-quota/quota-toast.json",
] as const;
export const QUOTA_TOAST_CONFIG_RELATIVE_PATH = QUOTA_TOAST_CONFIG_RELATIVE_PATHS[1];

/**
 * Global canonical dashboard config (spec §7): read/written only here, applied
 * after every global legacy layer and before project layers, and never an
 * authoritative sidecar root. The in-repo `opencode-quota-gui/config.jsonc`
 * stays reserved but inactive.
 */
export const GUI_CONFIG_RELATIVE_PATH = "opencode-quota-gui/config.jsonc";
export const GUI_CONFIG_SIBLING_JSON_RELATIVE_PATH = "opencode-quota-gui/config.json";

export function getGuiConfigPath(configDir: string): string {
  return join(configDir, GUI_CONFIG_RELATIVE_PATH);
}

export function getGuiConfigSiblingJsonPath(configDir: string): string {
  return join(configDir, GUI_CONFIG_SIBLING_JSON_RELATIVE_PATH);
}

export const QUOTA_TOAST_SETTING_SOURCE_KEYS = [
  "enabled",
  "enableToast",
  "resetNotifications.enabled",
  "resetNotifications.windows",
  "nativeQuotaNotifications",
  "lowQuotaThresholdRemainingPercent",
  "duplicateCooldownMinutes",
  "tuiCommandDisplay",
  "formatStyle",
  "percentDisplayMode",
  "quotaProjection",
  "percentLabelStyle",
  "greySessionHeaderUsage",
  "greyDashboardUsage",
  "accountingDetail",
  "resetTimeDecimals",
  "resetTimeSpaced",
  "minIntervalMs",
  "claudeAgentPollIntervalMs",
  "requestTimeoutMs",
  "debug",
  "enabledProviders",
  "quotaProviders",
  "anthropicBinaryPath",
  "cursorPlan",
  "cursorIncludedApiUsd",
  "cursorBillingCycleStartDay",
  "opencodeGoWindows",
  "opencodeMonthlyLimit",
  "pricingSnapshot.source",
  "pricingSnapshot.autoRefresh",
  "showOnIdle",
  "showOnQuestion",
  "showOnCompact",
  "showOnBothFail",
  "toastDurationMs",
  "onlyCurrentModel",
  "waitForQuotaReset",
  "autoResumeOnQuotaRecovery",
  "showSessionTokens",
  "sessionTokenScope",
  "tuiSidebarPanel.enabled",
  "tuiSidebarPanel.formatStyle",
  "tuiSidebarPanel.opencodeGoPreferredWindow",
  "tuiCompactStatus.enabled",
  "tuiCompactStatus.homeBottom",
  "tuiCompactStatus.sessionPrompt",
  "tuiCompactStatus.maxWidth",
  "tuiCompactStatus.formatStyle",
  "tuiPromptBar.enabled",
  "maintainerAnnouncements.enabled",
  "maintainerAnnouncements.home",
  "maintainerAnnouncements.homeFrequency",
  "layout.maxWidth",
  "layout.narrowAt",
  "layout.tinyAt",
  "export.enabled",
  "export.path",
  "telemetry.enabled",
  "usageImport.claudeCode",
  "usageImport.codex",
  "dashboard.enabled",
  "dashboard.port",
  "dashboard.hiddenCards",
  "dashboard.hiddenCardsVersion",
  "dashboard.hiddenRows",
  "dashboard.providerOrder",
  "dashboard.cardOrder",
  "dashboard.rowOrder",
  "dashboard.temporalProviderOverrides",
] as const;

export type QuotaToastSettingSourceKey = (typeof QUOTA_TOAST_SETTING_SOURCE_KEYS)[number];
export type QuotaToastSettingSources = Partial<Record<QuotaToastSettingSourceKey, string>>;

export interface LoadConfigIssue {
  path: string;
  key: string;
  message: string;
}

export interface LoadConfigMeta {
  source: "sdk" | "files" | "defaults";
  paths: string[];
  globalConfigPaths: string[];
  workspaceConfigPaths: string[];
  settingSources: QuotaToastSettingSources;
  /** Winning file-layer identity, recorded at application time, not guessed from paths. */
  settingSourceLayers: Partial<
    Record<QuotaToastSettingSourceKey, { scope: ConfigLayerScope; kind: ConfigLayerKind }>
  >;
  networkSettingSources: Record<string, string>;
  configIssues: LoadConfigIssue[];
}

export interface LoadConfigOptions {
  /** @deprecated Prefer configRootDir for new callers. */
  cwd?: string;
  configRootDir?: string;
  /**
   * Global OpenCode config dir override (defaults to `OPENCODE_CONFIG_DIR` or the
   * XDG default). The GUI settings store passes its own explicit dir.
   */
  globalConfigDir?: string;
}

export function createLoadConfigMeta(): LoadConfigMeta {
  return {
    source: "defaults",
    paths: [],
    globalConfigPaths: [],
    workspaceConfigPaths: [],
    settingSources: {},
    settingSourceLayers: {},
    networkSettingSources: {},
    configIssues: [],
  };
}

const NETWORK_SETTING_SOURCE_KEYS = [
  "enabled",
  "enabledProviders",
  "quotaProviders",
  "minIntervalMs",
  "claudeAgentPollIntervalMs",
  "requestTimeoutMs",
  "pricingSnapshot.source",
  "pricingSnapshot.autoRefresh",
  "showOnIdle",
  "showOnQuestion",
  "showOnCompact",
  "showOnBothFail",
] as const satisfies readonly QuotaToastSettingSourceKey[];

type PricingSnapshotPatch = Partial<QuotaToastConfig["pricingSnapshot"]>;
type QuotaResetNotificationsPatch = Partial<QuotaToastConfig["resetNotifications"]>;
type NativeQuotaNotificationPolicyPatch = {
  enabled?: boolean;
  modelChangeToastEnabled?: boolean;
  low?: Partial<QuotaToastConfig["nativeQuotaNotifications"]["low"]>;
  exhausted?: Partial<QuotaToastConfig["nativeQuotaNotifications"]["exhausted"]>;
  reset?: Partial<QuotaToastConfig["nativeQuotaNotifications"]["reset"]>;
  providerError?: Partial<QuotaToastConfig["nativeQuotaNotifications"]["providerError"]>;
  duplicateCooldownMinutes?: number;
};
type NativeQuotaNotificationCanonicalField =
  | "low.thresholdRemainingPercent"
  | "duplicateCooldownMinutes";
type TuiSidebarPanelPatch = Partial<QuotaToastConfig["tuiSidebarPanel"]>;
type TuiCompactStatusPatch = Partial<QuotaToastConfig["tuiCompactStatus"]>;
type TuiPromptBarPatch = Partial<QuotaToastConfig["tuiPromptBar"]>;
type MaintainerAnnouncementsPatch = Partial<QuotaToastConfig["maintainerAnnouncements"]>;
type LayoutPatch = Partial<QuotaToastConfig["layout"]>;
type ExportConfigPatch = Partial<QuotaToastConfig["export"]>;
type TelemetryConfigPatch = Partial<QuotaToastConfig["telemetry"]>;
type UsageImportConfigPatch = Partial<QuotaToastConfig["usageImport"]>;
type DashboardConfigPatch = Partial<QuotaDashboardConfig>;

type ValidatedQuotaToastPatch = {
  enabled?: boolean;
  enableToast?: boolean;
  resetNotifications?: QuotaResetNotificationsPatch;
  nativeQuotaNotifications?: NativeQuotaNotificationPolicyPatch;
  lowQuotaThresholdRemainingPercent?: number;
  duplicateCooldownMinutes?: number;
  tuiCommandDisplay?: TuiCommandDisplay;
  formatStyle?: QuotaToastConfig["formatStyle"];
  percentDisplayMode?: PercentDisplayMode;
  quotaProjection?: "runway";
  percentLabelStyle?: PercentLabelStyle;
  greySessionHeaderUsage?: boolean;
  greyDashboardUsage?: boolean;
  accountingDetail?: QuotaToastConfig["accountingDetail"];
  resetTimeDecimals?: number;
  resetTimeSpaced?: boolean;
  minIntervalMs?: number;
  claudeAgentPollIntervalMs?: number;
  requestTimeoutMs?: number;
  debug?: boolean;
  enabledProviders?: string[] | "auto";
  enabledProvidersInvalidEmpty?: boolean;
  anthropicBinaryPath?: string;
  cursorPlan?: CursorQuotaPlan;
  cursorIncludedApiUsd?: number;
  cursorBillingCycleStartDay?: number;
  opencodeGoWindows?: Array<"rolling" | "weekly" | "monthly">;
  opencodeMonthlyLimit?: number;
  pricingSnapshot?: PricingSnapshotPatch;
  showOnIdle?: boolean;
  showOnQuestion?: boolean;
  showOnCompact?: boolean;
  showOnBothFail?: boolean;
  toastDurationMs?: number;
  onlyCurrentModel?: boolean;
  waitForQuotaReset?: boolean;
  autoResumeOnQuotaRecovery?: boolean;
  showSessionTokens?: boolean;
  sessionTokenScope?: SessionTokenScope;
  tuiSidebarPanel?: TuiSidebarPanelPatch;
  tuiCompactStatus?: TuiCompactStatusPatch;
  tuiPromptBar?: TuiPromptBarPatch;
  maintainerAnnouncements?: MaintainerAnnouncementsPatch;
  layout?: LayoutPatch;
  export?: ExportConfigPatch;
  telemetry?: TelemetryConfigPatch;
  usageImport?: UsageImportConfigPatch;
  dashboard?: DashboardConfigPatch;
};

export type ConfigLayerScope = "global" | "workspace";
export type ConfigLayerKind = "legacy" | "plugin" | "canonical";

export interface ConfigLayerCandidate {
  path: string;
  rootDir: string;
  scope: ConfigLayerScope;
  kind: ConfigLayerKind;
}

export function getQuotaToastConfigPath(
  configRootDir: string,
  format: "json" | "jsonc" = "json",
): string {
  return join(configRootDir, `opencode-quota/quota-toast.${format}`);
}

export function resolveQuotaToastConfigPath(configRootDir: string): string {
  return (
    QUOTA_TOAST_CONFIG_RELATIVE_PATHS.map((relativePath) => join(configRootDir, relativePath)).find(
      (path) => existsSync(path),
    ) ?? getQuotaToastConfigPath(configRootDir)
  );
}

function hasOwnKey<T extends object>(value: T, key: PropertyKey): boolean {
  return Object.hasOwn(value, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidCursorQuotaPlan(plan: unknown): plan is CursorQuotaPlan {
  return typeof plan === "string" && ["none", "pro", "pro-plus", "ultra"].includes(plan);
}

function isValidPricingSnapshotSource(source: unknown): source is PricingSnapshotSource {
  return typeof source === "string" && ["auto", "bundled", "runtime"].includes(source);
}

function isValidPricingSnapshotAutoRefresh(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isValidPercentDisplayMode(value: unknown): value is PercentDisplayMode {
  return value === "remaining" || value === "used";
}

function isValidPercentLabelStyle(value: unknown): value is PercentLabelStyle {
  return value === "full" || value === "bare";
}

function isValidAccountingDetail(value: unknown): value is QuotaToastConfig["accountingDetail"] {
  return value === "summary" || value === "detailed";
}

function isValidTuiCommandDisplay(value: unknown): value is TuiCommandDisplay {
  return value === "inline" || value === "dialog";
}

function isValidSessionTokenScope(value: unknown): value is SessionTokenScope {
  return value === "current" || value === "tree";
}

export function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidDashboardPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isValidCursorBillingCycleStartDay(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 28;
}

const VALID_OPENCODE_GO_WINDOWS = ["rolling", "weekly", "monthly"] as const;

function isValidOpenCodeGoWindow(
  value: unknown,
): value is QuotaToastConfig["opencodeGoWindows"][number] {
  return (
    typeof value === "string" &&
    VALID_OPENCODE_GO_WINDOWS.includes(value as (typeof VALID_OPENCODE_GO_WINDOWS)[number])
  );
}

export function isValidOpenCodeGoWindows(
  value: unknown,
): value is Array<"rolling" | "weekly" | "monthly"> {
  if (!Array.isArray(value)) return false;
  if (value.length === 0) return false;
  return value.every(isValidOpenCodeGoWindow);
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function getExplicitFormatStyle(
  config: { formatStyle?: unknown } | undefined | null,
): QuotaToastConfig["formatStyle"] | undefined {
  if (!config || !isQuotaFormatStyle(config.formatStyle)) {
    return undefined;
  }

  return resolveQuotaFormatStyle(config.formatStyle);
}

function getConfiguredFormatStyle(
  quotaToastConfig: Partial<QuotaToastConfig> | undefined | null,
): QuotaToastConfig["formatStyle"] | undefined {
  const formatStyle = getExplicitFormatStyle(quotaToastConfig);
  if (formatStyle) {
    return formatStyle;
  }

  const legacyFormatStyle = (quotaToastConfig as { toastStyle?: unknown } | undefined | null)
    ?.toastStyle;
  if (isQuotaFormatStyle(legacyFormatStyle)) {
    return resolveQuotaFormatStyle(legacyFormatStyle);
  }

  return undefined;
}

/**
 * Remove duplicates from an array while preserving order
 */
function dedupe<T>(list: T[]): T[] {
  return [...new Set(list)];
}

function cloneDefaultConfig(): QuotaToastConfig {
  return cloneConfig(DEFAULT_CONFIG);
}

function cloneConfig(config: QuotaToastConfig): QuotaToastConfig {
  return {
    ...config,
    enabledProviders: Array.isArray(config.enabledProviders)
      ? [...config.enabledProviders]
      : config.enabledProviders,
    quotaProviders: cloneQuotaProviders(config.quotaProviders),
    resetNotifications: {
      ...config.resetNotifications,
      windows: [...config.resetNotifications.windows],
    },
    nativeQuotaNotifications: {
      ...config.nativeQuotaNotifications,
      low: { ...config.nativeQuotaNotifications.low },
      exhausted: { ...config.nativeQuotaNotifications.exhausted },
      reset: {
        ...config.nativeQuotaNotifications.reset,
        windows: [...config.nativeQuotaNotifications.reset.windows],
      },
      providerError: { ...config.nativeQuotaNotifications.providerError },
    },
    opencodeGoWindows: [...config.opencodeGoWindows],
    opencodeMonthlyLimit: config.opencodeMonthlyLimit,
    pricingSnapshot: { ...config.pricingSnapshot },
    tuiSidebarPanel: { ...config.tuiSidebarPanel },
    tuiCompactStatus: { ...config.tuiCompactStatus },
    tuiPromptBar: { ...config.tuiPromptBar },
    maintainerAnnouncements: { ...config.maintainerAnnouncements },
    layout: { ...config.layout },
    export: { ...config.export },
    telemetry: { ...config.telemetry },
    usageImport: { ...config.usageImport },
    dashboard: {
      enabled: config.dashboard.enabled,
      port: config.dashboard.port,
      hiddenCards: [...config.dashboard.hiddenCards],
      hiddenCardsVersion: config.dashboard.hiddenCardsVersion,
      hiddenRows: [...config.dashboard.hiddenRows],
      providerOrder: [...config.dashboard.providerOrder],
      cardOrder: [...config.dashboard.cardOrder],
      rowOrder: Object.fromEntries(
        Object.entries(config.dashboard.rowOrder).map(([cardId, ids]) => [cardId, [...ids]]),
      ),
      temporalProviderOverrides: { ...config.dashboard.temporalProviderOverrides },
    },
  };
}

const QUOTA_RESET_WINDOWS: readonly QuotaResetWindow[] = [
  "fiveHour",
  "hourly",
  "daily",
  "weekly",
  "monthly",
  "yearly",
];

/** Quota alert threshold: a whole percent remaining, from 1 through 100. */
export function isValidLowQuotaThresholdRemainingPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

/** Duplicate alert cooldown: a whole number of minutes, zero or more. */
export function isValidDuplicateCooldownMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function extractQuotaResetNotificationsPatch(
  value: unknown,
  reportIssue?: (key: string, message: string) => void,
): QuotaResetNotificationsPatch | undefined {
  if (!isPlainObject(value)) return undefined;

  const patch: QuotaResetNotificationsPatch = {};
  if (hasOwnKey(value, "enabled")) {
    if (typeof value.enabled === "boolean") patch.enabled = value.enabled;
    else reportIssue?.("resetNotifications.enabled", "expected boolean");
  }

  if (hasOwnKey(value, "windows")) {
    if (
      Array.isArray(value.windows) &&
      value.windows.length > 0 &&
      value.windows.every((window): window is QuotaResetWindow =>
        QUOTA_RESET_WINDOWS.includes(window as QuotaResetWindow),
      )
    ) {
      patch.windows = dedupe(value.windows);
    } else {
      reportIssue?.(
        "resetNotifications.windows",
        `expected a non-empty array of: ${QUOTA_RESET_WINDOWS.join(", ")}`,
      );
    }
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

export function isValidNativeQuotaNotificationPolicy(
  value: unknown,
): value is QuotaToastConfig["nativeQuotaNotifications"] {
  if (!isPlainObject(value)) return false;
  if (typeof value.enabled !== "boolean") return false;
  if (typeof value.modelChangeToastEnabled !== "boolean") return false;
  if (!isPlainObject(value.low) || typeof value.low.enabled !== "boolean") return false;
  if (!isValidLowQuotaThresholdRemainingPercent(value.low.thresholdRemainingPercent)) return false;
  if (!isPlainObject(value.exhausted) || typeof value.exhausted.enabled !== "boolean") return false;
  if (!isPlainObject(value.reset) || typeof value.reset.enabled !== "boolean") return false;
  if (
    !Array.isArray(value.reset.windows) ||
    !value.reset.windows.every((window) => QUOTA_RESET_WINDOWS.includes(window as QuotaResetWindow))
  ) {
    return false;
  }
  if (!isPlainObject(value.providerError) || typeof value.providerError.enabled !== "boolean") {
    return false;
  }
  return isValidDuplicateCooldownMinutes(value.duplicateCooldownMinutes);
}

function extractNativeQuotaNotificationPolicyPatch(
  value: unknown,
  reportIssue?: (key: string, message: string) => void,
): NativeQuotaNotificationPolicyPatch | undefined {
  if (!isPlainObject(value)) return undefined;

  const patch: NativeQuotaNotificationPolicyPatch = {};
  if (hasOwnKey(value, "enabled")) {
    if (typeof value.enabled === "boolean") patch.enabled = value.enabled;
    else reportIssue?.("nativeQuotaNotifications.enabled", "expected boolean");
  }

  if (hasOwnKey(value, "modelChangeToastEnabled")) {
    if (typeof value.modelChangeToastEnabled === "boolean") {
      patch.modelChangeToastEnabled = value.modelChangeToastEnabled;
    } else {
      reportIssue?.("nativeQuotaNotifications.modelChangeToastEnabled", "expected boolean");
    }
  }

  if (hasOwnKey(value, "low")) {
    if (!isPlainObject(value.low)) {
      reportIssue?.("nativeQuotaNotifications.low", "expected object");
    } else {
      const low: NonNullable<NativeQuotaNotificationPolicyPatch["low"]> = {};
      if (hasOwnKey(value.low, "enabled")) {
        if (typeof value.low.enabled === "boolean") low.enabled = value.low.enabled;
        else reportIssue?.("nativeQuotaNotifications.low.enabled", "expected boolean");
      }
      if (hasOwnKey(value.low, "thresholdRemainingPercent")) {
        if (isValidLowQuotaThresholdRemainingPercent(value.low.thresholdRemainingPercent)) {
          low.thresholdRemainingPercent = value.low.thresholdRemainingPercent;
        } else {
          reportIssue?.(
            "nativeQuotaNotifications.low.thresholdRemainingPercent",
            "expected an integer between 1 and 100",
          );
        }
      }
      if (Object.keys(low).length > 0) patch.low = low;
    }
  }

  if (hasOwnKey(value, "exhausted")) {
    if (!isPlainObject(value.exhausted)) {
      reportIssue?.("nativeQuotaNotifications.exhausted", "expected object");
    } else if (hasOwnKey(value.exhausted, "enabled")) {
      if (typeof value.exhausted.enabled === "boolean") {
        patch.exhausted = { enabled: value.exhausted.enabled };
      } else {
        reportIssue?.("nativeQuotaNotifications.exhausted.enabled", "expected boolean");
      }
    }
  }

  if (hasOwnKey(value, "reset")) {
    if (!isPlainObject(value.reset)) {
      reportIssue?.("nativeQuotaNotifications.reset", "expected object");
    } else {
      const reset: NonNullable<NativeQuotaNotificationPolicyPatch["reset"]> = {};
      if (hasOwnKey(value.reset, "enabled")) {
        if (typeof value.reset.enabled === "boolean") reset.enabled = value.reset.enabled;
        else reportIssue?.("nativeQuotaNotifications.reset.enabled", "expected boolean");
      }
      if (hasOwnKey(value.reset, "windows")) {
        if (
          Array.isArray(value.reset.windows) &&
          value.reset.windows.every((window): window is QuotaResetWindow =>
            QUOTA_RESET_WINDOWS.includes(window as QuotaResetWindow),
          )
        ) {
          reset.windows = dedupe(value.reset.windows);
        } else {
          reportIssue?.(
            "nativeQuotaNotifications.reset.windows",
            `expected an array of: ${QUOTA_RESET_WINDOWS.join(", ")}`,
          );
        }
      }
      if (Object.keys(reset).length > 0) patch.reset = reset;
    }
  }

  if (hasOwnKey(value, "providerError")) {
    if (!isPlainObject(value.providerError)) {
      reportIssue?.("nativeQuotaNotifications.providerError", "expected object");
    } else if (hasOwnKey(value.providerError, "enabled")) {
      if (typeof value.providerError.enabled === "boolean") {
        patch.providerError = { enabled: value.providerError.enabled };
      } else {
        reportIssue?.("nativeQuotaNotifications.providerError.enabled", "expected boolean");
      }
    }
  }

  if (hasOwnKey(value, "duplicateCooldownMinutes")) {
    if (isValidDuplicateCooldownMinutes(value.duplicateCooldownMinutes)) {
      patch.duplicateCooldownMinutes = value.duplicateCooldownMinutes;
    } else {
      reportIssue?.(
        "nativeQuotaNotifications.duplicateCooldownMinutes",
        "expected an integer of 0 or more",
      );
    }
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

type NormalizedEnabledProviders = {
  value?: string[] | "auto";
  issues: string[];
  invalidEmpty?: boolean;
};

function describeInvalidProviderValue(value: unknown): string {
  return typeof value === "string" ? value : typeof value;
}

/** Shared `enabledProviders` normalization (loader + GUI settings writes). */
export function normalizeEnabledProviders(value: unknown): NormalizedEnabledProviders {
  if (value === "auto") {
    return { value: "auto", issues: [] };
  }

  if (!Array.isArray(value)) {
    return {
      value: [],
      issues: ['expected "auto" or an array of provider ids'],
      invalidEmpty: true,
    };
  }

  if (value.length === 0) {
    return { value: [], issues: [] };
  }

  const validProviders: string[] = [];
  const invalidProviders: string[] = [];

  for (const provider of value) {
    if (typeof provider !== "string") {
      invalidProviders.push(describeInvalidProviderValue(provider));
      continue;
    }

    const normalized = normalizeQuotaProviderId(provider);
    if (normalized && getQuotaProviderRegistration(normalized)) {
      validProviders.push(normalized);
    } else {
      invalidProviders.push(provider);
    }
  }

  const issues = invalidProviders.length
    ? [`unknown provider id(s): ${dedupe(invalidProviders).join(", ")}`]
    : [];

  const normalizedProviders = dedupe(validProviders);
  return {
    value: normalizedProviders,
    issues,
    invalidEmpty: normalizedProviders.length === 0 && invalidProviders.length > 0,
  };
}

function extractPricingSnapshotPatch(value: unknown): PricingSnapshotPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: PricingSnapshotPatch = {};

  if (hasOwnKey(value, "source") && isValidPricingSnapshotSource(value.source)) {
    patch.source = value.source;
  }

  if (hasOwnKey(value, "autoRefresh") && isValidPricingSnapshotAutoRefresh(value.autoRefresh)) {
    patch.autoRefresh = value.autoRefresh;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractTuiSidebarPanelPatch(value: unknown): TuiSidebarPanelPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: TuiSidebarPanelPatch = {};

  if (hasOwnKey(value, "enabled") && typeof value.enabled === "boolean") {
    patch.enabled = value.enabled;
  }

  const sidebarFormatStyle = getExplicitFormatStyle(value);
  if (sidebarFormatStyle) {
    patch.formatStyle = sidebarFormatStyle;
  }

  if (
    hasOwnKey(value, "opencodeGoPreferredWindow") &&
    isValidOpenCodeGoWindow(value.opencodeGoPreferredWindow)
  ) {
    patch.opencodeGoPreferredWindow = value.opencodeGoPreferredWindow;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractTuiCompactStatusPatch(value: unknown): TuiCompactStatusPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: TuiCompactStatusPatch = {};

  if (hasOwnKey(value, "enabled") && typeof value.enabled === "boolean") {
    patch.enabled = value.enabled;
  }

  if (hasOwnKey(value, "homeBottom") && typeof value.homeBottom === "boolean") {
    patch.homeBottom = value.homeBottom;
  }

  if (hasOwnKey(value, "sessionPrompt") && typeof value.sessionPrompt === "boolean") {
    patch.sessionPrompt = value.sessionPrompt;
  }

  if (hasOwnKey(value, "maxWidth") && isPositiveNumber(value.maxWidth)) {
    patch.maxWidth = value.maxWidth;
  }

  const compactFormatStyle = getExplicitFormatStyle(value);
  if (compactFormatStyle) {
    patch.formatStyle = compactFormatStyle;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractTuiPromptBarPatch(value: unknown): TuiPromptBarPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: TuiPromptBarPatch = {};

  if (hasOwnKey(value, "enabled") && typeof value.enabled === "boolean") {
    patch.enabled = value.enabled;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractMaintainerAnnouncementsPatch(
  value: unknown,
): MaintainerAnnouncementsPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: MaintainerAnnouncementsPatch = {};

  if (hasOwnKey(value, "enabled") && typeof value.enabled === "boolean") {
    patch.enabled = value.enabled;
  }

  if (hasOwnKey(value, "home") && typeof value.home === "boolean") {
    patch.home = value.home;
  }

  if (
    hasOwnKey(value, "homeFrequency") &&
    (value.homeFrequency === "daily" || value.homeFrequency === "always")
  ) {
    patch.homeFrequency = value.homeFrequency;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractLayoutPatch(value: unknown): LayoutPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: LayoutPatch = {};

  if (hasOwnKey(value, "maxWidth") && isPositiveNumber(value.maxWidth)) {
    patch.maxWidth = value.maxWidth;
  }

  if (hasOwnKey(value, "narrowAt") && isPositiveNumber(value.narrowAt)) {
    patch.narrowAt = value.narrowAt;
  }

  if (hasOwnKey(value, "tinyAt") && isPositiveNumber(value.tinyAt)) {
    patch.tinyAt = value.tinyAt;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractExportConfigPatch(value: unknown): ExportConfigPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: ExportConfigPatch = {};

  if (hasOwnKey(value, "enabled") && typeof value.enabled === "boolean") {
    patch.enabled = value.enabled;
  }

  if (hasOwnKey(value, "path") && typeof value.path === "string") {
    patch.path = value.path;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractTelemetryConfigPatch(value: unknown): TelemetryConfigPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: TelemetryConfigPatch = {};

  if (hasOwnKey(value, "enabled") && typeof value.enabled === "boolean") {
    patch.enabled = value.enabled;
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

/** A malformed harness flag is reported and left at its previous value. */
function extractUsageImportConfigPatch(
  value: unknown,
  reportIssue?: (key: string, message: string) => void,
): UsageImportConfigPatch | undefined {
  if (!isPlainObject(value)) return undefined;
  const patch: UsageImportConfigPatch = {};
  for (const harness of ["claudeCode", "codex"] as const) {
    if (!hasOwnKey(value, harness)) continue;
    if (typeof value[harness] === "boolean") patch[harness] = value[harness];
    else reportIssue?.(`usageImport.${harness}`, "expected boolean");
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

function normalizeHiddenIdList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > 512) {
      return undefined;
    }
    ids.push(entry);
  }

  return dedupe(ids).slice(0, DASHBOARD_HIDDEN_ID_LIMIT);
}

/** Sparse provider → explicit visibility map. Only booleans are accepted. */
function normalizeTemporalProviderOverrides(value: unknown): Record<string, boolean> | undefined {
  if (!isPlainObject(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > DASHBOARD_HIDDEN_ID_LIMIT) return undefined;
  const overrides: [string, boolean][] = [];
  for (const [providerId, enabled] of entries) {
    if (providerId.length === 0 || providerId.length > 512 || typeof enabled !== "boolean") {
      return undefined;
    }
    overrides.push([providerId, enabled]);
  }
  return Object.fromEntries(overrides);
}

/**
 * Sparse card → ordered row-id list. Each list is deduped and capped like the
 * flat dashboard id lists; one malformed entry rejects the whole map, matching
 * the temporal override semantics.
 */
function normalizeRowOrder(value: unknown): Record<string, string[]> | undefined {
  if (!isPlainObject(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > DASHBOARD_HIDDEN_ID_LIMIT) return undefined;
  const rowOrder: [string, string[]][] = [];
  for (const [cardId, ids] of entries) {
    if (cardId.length === 0 || cardId.length > 512 || !Array.isArray(ids)) return undefined;
    const normalized: string[] = [];
    for (const id of ids) {
      if (typeof id !== "string" || id.length === 0 || id.length > 512) return undefined;
      normalized.push(id);
    }
    rowOrder.push([cardId, dedupe(normalized).slice(0, DASHBOARD_HIDDEN_ID_LIMIT)]);
  }
  return Object.fromEntries(rowOrder);
}

function extractDashboardPatch(
  value: unknown,
  reportIssue?: (key: string, message: string) => void,
): DashboardConfigPatch | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }

  const patch: DashboardConfigPatch = {};

  if (hasOwnKey(value, "enabled")) {
    if (typeof value.enabled === "boolean") {
      patch.enabled = value.enabled;
    } else {
      reportIssue?.("dashboard.enabled", "expected boolean");
    }
  }

  if (hasOwnKey(value, "port")) {
    if (isValidDashboardPort(value.port)) {
      patch.port = value.port;
    } else {
      reportIssue?.("dashboard.port", "expected an integer between 1 and 65535");
    }
  }

  if (hasOwnKey(value, "hiddenCardsVersion")) {
    if (value.hiddenCardsVersion === DASHBOARD_HIDDEN_CARDS_VERSION) {
      patch.hiddenCardsVersion = DASHBOARD_HIDDEN_CARDS_VERSION;
    } else if (value.hiddenCardsVersion !== 1) {
      reportIssue?.("dashboard.hiddenCardsVersion", "expected 2");
    }
  }

  for (const key of ["hiddenCards", "hiddenRows", "providerOrder", "cardOrder"] as const) {
    if (!hasOwnKey(value, key)) {
      continue;
    }
    const ids = normalizeHiddenIdList(value[key]);
    if (!ids) {
      reportIssue?.(`dashboard.${key}`, "expected an array of id strings");
      continue;
    }
    // A layer without a v2 marker owns legacy semantics: a full provider-scope
    // card id meant the whole provider group. Version 2 preserves exact ids.
    // Legacy aggregate row ids stay verbatim and resolve at render/notification
    // time to the card's first emitted row, until Settings rewrites them.
    patch[key] =
      key === "hiddenCards" && value.hiddenCardsVersion !== DASHBOARD_HIDDEN_CARDS_VERSION
        ? normalizeLegacyDashboardHiddenCards(ids)
        : ids;
  }

  if (hasOwnKey(value, "temporalProviderOverrides")) {
    const overrides = normalizeTemporalProviderOverrides(value.temporalProviderOverrides);
    if (overrides === undefined) {
      reportIssue?.(
        "dashboard.temporalProviderOverrides",
        "expected an object of provider ids mapped to booleans",
      );
    } else {
      patch.temporalProviderOverrides = overrides;
    }
  }

  if (hasOwnKey(value, "rowOrder")) {
    const rowOrder = normalizeRowOrder(value.rowOrder);
    if (rowOrder === undefined) {
      reportIssue?.("dashboard.rowOrder", "expected an object of card ids mapped to row-id lists");
    } else {
      patch.rowOrder = rowOrder;
    }
  }

  return Object.keys(patch).length > 0 ? patch : undefined;
}

function extractValidatedQuotaToastPatch(
  quotaToastConfig: Record<string, unknown>,
  reportIssue?: (key: string, message: string) => void,
  options: { allowZeroMonthlyLimit?: boolean } = {},
): ValidatedQuotaToastPatch {
  const patch: ValidatedQuotaToastPatch = {};

  if (hasOwnKey(quotaToastConfig, "enabled") && typeof quotaToastConfig.enabled === "boolean") {
    patch.enabled = quotaToastConfig.enabled;
  }

  if (
    hasOwnKey(quotaToastConfig, "enableToast") &&
    typeof quotaToastConfig.enableToast === "boolean"
  ) {
    patch.enableToast = quotaToastConfig.enableToast;
  }

  if (hasOwnKey(quotaToastConfig, "resetNotifications")) {
    const resetNotifications = extractQuotaResetNotificationsPatch(
      quotaToastConfig.resetNotifications,
      reportIssue,
    );
    if (resetNotifications) patch.resetNotifications = resetNotifications;
  }

  if (hasOwnKey(quotaToastConfig, "nativeQuotaNotifications")) {
    const nativeQuotaNotifications = extractNativeQuotaNotificationPolicyPatch(
      quotaToastConfig.nativeQuotaNotifications,
      reportIssue,
    );
    if (nativeQuotaNotifications) patch.nativeQuotaNotifications = nativeQuotaNotifications;
  }

  if (hasOwnKey(quotaToastConfig, "lowQuotaThresholdRemainingPercent")) {
    if (
      isValidLowQuotaThresholdRemainingPercent(quotaToastConfig.lowQuotaThresholdRemainingPercent)
    ) {
      patch.lowQuotaThresholdRemainingPercent = quotaToastConfig.lowQuotaThresholdRemainingPercent;
    } else {
      reportIssue?.("lowQuotaThresholdRemainingPercent", "expected an integer between 1 and 100");
    }
  }

  if (hasOwnKey(quotaToastConfig, "duplicateCooldownMinutes")) {
    if (isValidDuplicateCooldownMinutes(quotaToastConfig.duplicateCooldownMinutes)) {
      patch.duplicateCooldownMinutes = quotaToastConfig.duplicateCooldownMinutes;
    } else {
      reportIssue?.("duplicateCooldownMinutes", "expected an integer of 0 or more");
    }
  }

  if (hasOwnKey(quotaToastConfig, "tuiCommandDisplay")) {
    if (isValidTuiCommandDisplay(quotaToastConfig.tuiCommandDisplay)) {
      patch.tuiCommandDisplay = quotaToastConfig.tuiCommandDisplay;
    } else {
      reportIssue?.("tuiCommandDisplay", 'expected "inline" or "dialog"');
    }
  }

  const formatStyle = getConfiguredFormatStyle(quotaToastConfig as Partial<QuotaToastConfig>);
  if (formatStyle) {
    patch.formatStyle = formatStyle;
  }

  if (
    hasOwnKey(quotaToastConfig, "percentDisplayMode") &&
    isValidPercentDisplayMode(quotaToastConfig.percentDisplayMode)
  ) {
    patch.percentDisplayMode = quotaToastConfig.percentDisplayMode;
  }

  if (hasOwnKey(quotaToastConfig, "quotaProjection")) {
    if (quotaToastConfig.quotaProjection === "runway") {
      patch.quotaProjection = "runway";
    } else {
      reportIssue?.("quotaProjection", 'expected "runway"');
    }
  }

  if (
    hasOwnKey(quotaToastConfig, "percentLabelStyle") &&
    isValidPercentLabelStyle(quotaToastConfig.percentLabelStyle)
  ) {
    patch.percentLabelStyle = quotaToastConfig.percentLabelStyle;
  }

  if (
    hasOwnKey(quotaToastConfig, "greySessionHeaderUsage") &&
    typeof quotaToastConfig.greySessionHeaderUsage === "boolean"
  ) {
    patch.greySessionHeaderUsage = quotaToastConfig.greySessionHeaderUsage;
  }

  if (
    hasOwnKey(quotaToastConfig, "greyDashboardUsage") &&
    typeof quotaToastConfig.greyDashboardUsage === "boolean"
  ) {
    patch.greyDashboardUsage = quotaToastConfig.greyDashboardUsage;
  }

  if (hasOwnKey(quotaToastConfig, "accountingDetail")) {
    if (isValidAccountingDetail(quotaToastConfig.accountingDetail)) {
      patch.accountingDetail = quotaToastConfig.accountingDetail;
    } else {
      reportIssue?.("accountingDetail", 'expected "summary" or "detailed"');
    }
  }

  if (
    hasOwnKey(quotaToastConfig, "resetTimeDecimals") &&
    isResetTimeDecimals(quotaToastConfig.resetTimeDecimals)
  ) {
    patch.resetTimeDecimals = quotaToastConfig.resetTimeDecimals;
  }

  if (
    hasOwnKey(quotaToastConfig, "resetTimeSpaced") &&
    typeof quotaToastConfig.resetTimeSpaced === "boolean"
  ) {
    patch.resetTimeSpaced = quotaToastConfig.resetTimeSpaced;
  }

  if (
    hasOwnKey(quotaToastConfig, "minIntervalMs") &&
    isPositiveNumber(quotaToastConfig.minIntervalMs)
  ) {
    patch.minIntervalMs = quotaToastConfig.minIntervalMs;
  }

  if (
    hasOwnKey(quotaToastConfig, "claudeAgentPollIntervalMs") &&
    isPositiveNumber(quotaToastConfig.claudeAgentPollIntervalMs)
  ) {
    patch.claudeAgentPollIntervalMs = Math.max(
      ANTHROPIC_OAUTH_MIN_POLL_INTERVAL_MS,
      quotaToastConfig.claudeAgentPollIntervalMs,
    );
  }

  if (
    hasOwnKey(quotaToastConfig, "requestTimeoutMs") &&
    isPositiveNumber(quotaToastConfig.requestTimeoutMs)
  ) {
    patch.requestTimeoutMs = quotaToastConfig.requestTimeoutMs;
  }

  if (hasOwnKey(quotaToastConfig, "debug") && typeof quotaToastConfig.debug === "boolean") {
    patch.debug = quotaToastConfig.debug;
  }

  if (hasOwnKey(quotaToastConfig, "enabledProviders")) {
    const enabledProviders = normalizeEnabledProviders(quotaToastConfig.enabledProviders);
    for (const issue of enabledProviders.issues) {
      reportIssue?.("enabledProviders", issue);
    }
    if (enabledProviders.value !== undefined) {
      patch.enabledProviders = enabledProviders.value;
      if (enabledProviders.invalidEmpty) {
        patch.enabledProvidersInvalidEmpty = true;
      }
    }
  }

  if (hasOwnKey(quotaToastConfig, "anthropicBinaryPath")) {
    const anthropicBinaryPath = normalizeOptionalString(quotaToastConfig.anthropicBinaryPath);
    if (anthropicBinaryPath !== undefined) {
      patch.anthropicBinaryPath = anthropicBinaryPath;
    }
  }

  if (
    hasOwnKey(quotaToastConfig, "cursorPlan") &&
    isValidCursorQuotaPlan(quotaToastConfig.cursorPlan)
  ) {
    patch.cursorPlan = quotaToastConfig.cursorPlan;
  }

  if (
    hasOwnKey(quotaToastConfig, "cursorIncludedApiUsd") &&
    isPositiveNumber(quotaToastConfig.cursorIncludedApiUsd)
  ) {
    patch.cursorIncludedApiUsd = quotaToastConfig.cursorIncludedApiUsd;
  }

  if (
    hasOwnKey(quotaToastConfig, "cursorBillingCycleStartDay") &&
    isValidCursorBillingCycleStartDay(quotaToastConfig.cursorBillingCycleStartDay)
  ) {
    patch.cursorBillingCycleStartDay = quotaToastConfig.cursorBillingCycleStartDay;
  }

  if (
    hasOwnKey(quotaToastConfig, "opencodeGoWindows") &&
    isValidOpenCodeGoWindows(quotaToastConfig.opencodeGoWindows)
  ) {
    patch.opencodeGoWindows = quotaToastConfig.opencodeGoWindows;
  }

  if (hasOwnKey(quotaToastConfig, "opencodeMonthlyLimit")) {
    const monthlyLimit = quotaToastConfig.opencodeMonthlyLimit;
    // The GUI table accepts 0 as a real budget; legacy layers keep the strict form.
    const monthlyLimitIsValid = options.allowZeroMonthlyLimit
      ? isNonNegativeNumber(monthlyLimit)
      : isPositiveNumber(monthlyLimit);
    if (monthlyLimitIsValid && typeof monthlyLimit === "number") {
      patch.opencodeMonthlyLimit = monthlyLimit;
    }
  }

  if (hasOwnKey(quotaToastConfig, "opencodeZenDisplay")) {
    reportIssue?.(
      "opencodeZenDisplay",
      'removed; use root "accountingDetail" ("summary" or "detailed")',
    );
  }

  if (hasOwnKey(quotaToastConfig, "pricingSnapshot")) {
    const pricingSnapshot = extractPricingSnapshotPatch(quotaToastConfig.pricingSnapshot);
    if (pricingSnapshot) {
      patch.pricingSnapshot = pricingSnapshot;
    }
  }

  if (
    hasOwnKey(quotaToastConfig, "showOnIdle") &&
    typeof quotaToastConfig.showOnIdle === "boolean"
  ) {
    patch.showOnIdle = quotaToastConfig.showOnIdle;
  }

  if (
    hasOwnKey(quotaToastConfig, "showOnQuestion") &&
    typeof quotaToastConfig.showOnQuestion === "boolean"
  ) {
    patch.showOnQuestion = quotaToastConfig.showOnQuestion;
  }

  if (
    hasOwnKey(quotaToastConfig, "showOnCompact") &&
    typeof quotaToastConfig.showOnCompact === "boolean"
  ) {
    patch.showOnCompact = quotaToastConfig.showOnCompact;
  }

  if (
    hasOwnKey(quotaToastConfig, "showOnBothFail") &&
    typeof quotaToastConfig.showOnBothFail === "boolean"
  ) {
    patch.showOnBothFail = quotaToastConfig.showOnBothFail;
  }

  if (
    hasOwnKey(quotaToastConfig, "toastDurationMs") &&
    isPositiveNumber(quotaToastConfig.toastDurationMs)
  ) {
    patch.toastDurationMs = quotaToastConfig.toastDurationMs;
  }

  if (
    hasOwnKey(quotaToastConfig, "onlyCurrentModel") &&
    typeof quotaToastConfig.onlyCurrentModel === "boolean"
  ) {
    patch.onlyCurrentModel = quotaToastConfig.onlyCurrentModel;
  }

  if (
    hasOwnKey(quotaToastConfig, "waitForQuotaReset") &&
    typeof quotaToastConfig.waitForQuotaReset === "boolean"
  ) {
    patch.waitForQuotaReset = quotaToastConfig.waitForQuotaReset;
  }

  if (
    hasOwnKey(quotaToastConfig, "autoResumeOnQuotaRecovery") &&
    typeof quotaToastConfig.autoResumeOnQuotaRecovery === "boolean"
  ) {
    patch.autoResumeOnQuotaRecovery = quotaToastConfig.autoResumeOnQuotaRecovery;
  }

  if (
    hasOwnKey(quotaToastConfig, "showSessionTokens") &&
    typeof quotaToastConfig.showSessionTokens === "boolean"
  ) {
    patch.showSessionTokens = quotaToastConfig.showSessionTokens;
  }

  if (hasOwnKey(quotaToastConfig, "sessionTokenScope")) {
    if (isValidSessionTokenScope(quotaToastConfig.sessionTokenScope)) {
      patch.sessionTokenScope = quotaToastConfig.sessionTokenScope;
    } else {
      reportIssue?.("sessionTokenScope", 'expected "current" or "tree"');
    }
  }

  if (hasOwnKey(quotaToastConfig, "tuiSidebarPanel")) {
    const tuiSidebarPanel = extractTuiSidebarPanelPatch(quotaToastConfig.tuiSidebarPanel);
    if (tuiSidebarPanel) {
      patch.tuiSidebarPanel = tuiSidebarPanel;
    }
  }

  if (hasOwnKey(quotaToastConfig, "tuiCompactStatus")) {
    const tuiCompactStatus = extractTuiCompactStatusPatch(quotaToastConfig.tuiCompactStatus);
    if (tuiCompactStatus) {
      patch.tuiCompactStatus = tuiCompactStatus;
    }
  }

  if (hasOwnKey(quotaToastConfig, "tuiPromptBar")) {
    const tuiPromptBar = extractTuiPromptBarPatch(quotaToastConfig.tuiPromptBar);
    if (tuiPromptBar) {
      patch.tuiPromptBar = tuiPromptBar;
    }
  }

  if (hasOwnKey(quotaToastConfig, "maintainerAnnouncements")) {
    const maintainerAnnouncements = extractMaintainerAnnouncementsPatch(
      quotaToastConfig.maintainerAnnouncements,
    );
    if (maintainerAnnouncements) {
      patch.maintainerAnnouncements = maintainerAnnouncements;
    }
  }

  if (hasOwnKey(quotaToastConfig, "layout")) {
    const layout = extractLayoutPatch(quotaToastConfig.layout);
    if (layout) {
      patch.layout = layout;
    }
  }

  if (hasOwnKey(quotaToastConfig, "export")) {
    const exportConfig = extractExportConfigPatch(quotaToastConfig.export);
    if (exportConfig) {
      patch.export = exportConfig;
    }
  }

  if (hasOwnKey(quotaToastConfig, "telemetry")) {
    const telemetry = extractTelemetryConfigPatch(quotaToastConfig.telemetry);
    if (telemetry) {
      patch.telemetry = telemetry;
    }
  }

  if (hasOwnKey(quotaToastConfig, "usageImport")) {
    const usageImport = extractUsageImportConfigPatch(quotaToastConfig.usageImport, reportIssue);
    if (usageImport) {
      patch.usageImport = usageImport;
    }
  }

  if (hasOwnKey(quotaToastConfig, "dashboard")) {
    const dashboard = extractDashboardPatch(quotaToastConfig.dashboard, reportIssue);
    if (dashboard) {
      patch.dashboard = dashboard;
    }
  }

  return patch;
}

function applySettingSource(
  settingSources: QuotaToastSettingSources,
  key: QuotaToastSettingSourceKey,
  sourcePath: string,
): void {
  settingSources[key] = sourcePath;
}

function applyValidatedQuotaToastPatch(
  config: QuotaToastConfig,
  patch: ValidatedQuotaToastPatch,
  sourcePath: string,
  settingSources: QuotaToastSettingSources,
  nativeQuotaNotificationCanonicalFields: Set<NativeQuotaNotificationCanonicalField> = new Set(),
): void {
  if (hasOwnKey(patch, "enabled")) {
    config.enabled = patch.enabled!;
    applySettingSource(settingSources, "enabled", sourcePath);
  }

  if (hasOwnKey(patch, "enableToast")) {
    config.enableToast = patch.enableToast!;
    applySettingSource(settingSources, "enableToast", sourcePath);
  }

  if (patch.resetNotifications) {
    if (hasOwnKey(patch.resetNotifications, "enabled")) {
      config.resetNotifications.enabled = patch.resetNotifications.enabled!;
      applySettingSource(settingSources, "resetNotifications.enabled", sourcePath);
    }
    if (hasOwnKey(patch.resetNotifications, "windows")) {
      config.resetNotifications.windows = [...patch.resetNotifications.windows!];
      applySettingSource(settingSources, "resetNotifications.windows", sourcePath);
    }
  }

  if (patch.nativeQuotaNotifications) {
    const policy = patch.nativeQuotaNotifications;
    if (hasOwnKey(policy, "enabled")) {
      config.nativeQuotaNotifications.enabled = policy.enabled!;
    }
    if (hasOwnKey(policy, "modelChangeToastEnabled")) {
      config.nativeQuotaNotifications.modelChangeToastEnabled = policy.modelChangeToastEnabled!;
    }
    if (policy.low) {
      if (hasOwnKey(policy.low, "enabled")) {
        config.nativeQuotaNotifications.low.enabled = policy.low.enabled!;
      }
      if (hasOwnKey(policy.low, "thresholdRemainingPercent")) {
        config.nativeQuotaNotifications.low.thresholdRemainingPercent =
          policy.low.thresholdRemainingPercent!;
        nativeQuotaNotificationCanonicalFields.add("low.thresholdRemainingPercent");
      }
    }
    if (policy.exhausted && hasOwnKey(policy.exhausted, "enabled")) {
      config.nativeQuotaNotifications.exhausted.enabled = policy.exhausted.enabled!;
    }
    if (policy.reset) {
      if (hasOwnKey(policy.reset, "enabled")) {
        config.nativeQuotaNotifications.reset.enabled = policy.reset.enabled!;
      }
      if (hasOwnKey(policy.reset, "windows")) {
        config.nativeQuotaNotifications.reset.windows = [...policy.reset.windows!];
      }
    }
    if (policy.providerError && hasOwnKey(policy.providerError, "enabled")) {
      config.nativeQuotaNotifications.providerError.enabled = policy.providerError.enabled!;
    }
    if (hasOwnKey(policy, "duplicateCooldownMinutes")) {
      config.nativeQuotaNotifications.duplicateCooldownMinutes = policy.duplicateCooldownMinutes!;
      nativeQuotaNotificationCanonicalFields.add("duplicateCooldownMinutes");
    }
    applySettingSource(settingSources, "nativeQuotaNotifications", sourcePath);
  }

  if (hasOwnKey(patch, "lowQuotaThresholdRemainingPercent")) {
    config.lowQuotaThresholdRemainingPercent = patch.lowQuotaThresholdRemainingPercent!;
    applySettingSource(settingSources, "lowQuotaThresholdRemainingPercent", sourcePath);
    if (!nativeQuotaNotificationCanonicalFields.has("low.thresholdRemainingPercent")) {
      config.nativeQuotaNotifications.low.thresholdRemainingPercent =
        patch.lowQuotaThresholdRemainingPercent!;
      applySettingSource(settingSources, "nativeQuotaNotifications", sourcePath);
    }
  }

  if (hasOwnKey(patch, "duplicateCooldownMinutes")) {
    config.duplicateCooldownMinutes = patch.duplicateCooldownMinutes!;
    applySettingSource(settingSources, "duplicateCooldownMinutes", sourcePath);
    if (!nativeQuotaNotificationCanonicalFields.has("duplicateCooldownMinutes")) {
      config.nativeQuotaNotifications.duplicateCooldownMinutes = patch.duplicateCooldownMinutes!;
      applySettingSource(settingSources, "nativeQuotaNotifications", sourcePath);
    }
  }

  if (hasOwnKey(patch, "tuiCommandDisplay")) {
    config.tuiCommandDisplay = patch.tuiCommandDisplay!;
    applySettingSource(settingSources, "tuiCommandDisplay", sourcePath);
  }

  if (hasOwnKey(patch, "formatStyle")) {
    config.formatStyle = patch.formatStyle!;
    applySettingSource(settingSources, "formatStyle", sourcePath);
  }

  if (hasOwnKey(patch, "percentDisplayMode")) {
    config.percentDisplayMode = patch.percentDisplayMode!;
    applySettingSource(settingSources, "percentDisplayMode", sourcePath);
  }

  if (hasOwnKey(patch, "quotaProjection")) {
    config.quotaProjection = patch.quotaProjection;
    applySettingSource(settingSources, "quotaProjection", sourcePath);
  }

  if (hasOwnKey(patch, "percentLabelStyle")) {
    config.percentLabelStyle = patch.percentLabelStyle;
    applySettingSource(settingSources, "percentLabelStyle", sourcePath);
  }

  if (hasOwnKey(patch, "greySessionHeaderUsage")) {
    config.greySessionHeaderUsage = patch.greySessionHeaderUsage!;
    applySettingSource(settingSources, "greySessionHeaderUsage", sourcePath);
  }

  if (hasOwnKey(patch, "greyDashboardUsage")) {
    config.greyDashboardUsage = patch.greyDashboardUsage!;
    applySettingSource(settingSources, "greyDashboardUsage", sourcePath);
  }

  if (hasOwnKey(patch, "accountingDetail")) {
    config.accountingDetail = patch.accountingDetail!;
    applySettingSource(settingSources, "accountingDetail", sourcePath);
  }

  if (hasOwnKey(patch, "resetTimeDecimals")) {
    config.resetTimeDecimals = patch.resetTimeDecimals;
    applySettingSource(settingSources, "resetTimeDecimals", sourcePath);
  }

  if (hasOwnKey(patch, "resetTimeSpaced")) {
    config.resetTimeSpaced = patch.resetTimeSpaced;
    applySettingSource(settingSources, "resetTimeSpaced", sourcePath);
  }

  if (hasOwnKey(patch, "minIntervalMs")) {
    config.minIntervalMs = patch.minIntervalMs!;
    applySettingSource(settingSources, "minIntervalMs", sourcePath);
  }

  if (hasOwnKey(patch, "claudeAgentPollIntervalMs")) {
    config.claudeAgentPollIntervalMs = Math.max(
      ANTHROPIC_OAUTH_MIN_POLL_INTERVAL_MS,
      patch.claudeAgentPollIntervalMs!,
    );
    applySettingSource(settingSources, "claudeAgentPollIntervalMs", sourcePath);
  }

  if (hasOwnKey(patch, "requestTimeoutMs")) {
    config.requestTimeoutMs = patch.requestTimeoutMs!;
    applySettingSource(settingSources, "requestTimeoutMs", sourcePath);
  }

  if (hasOwnKey(patch, "debug")) {
    config.debug = patch.debug!;
    applySettingSource(settingSources, "debug", sourcePath);
  }

  if (hasOwnKey(patch, "enabledProviders")) {
    if (!(patch.enabledProvidersInvalidEmpty && settingSources.enabledProviders)) {
      config.enabledProviders =
        patch.enabledProviders === "auto" ? "auto" : [...patch.enabledProviders!];
      applySettingSource(settingSources, "enabledProviders", sourcePath);
    }
  }

  if (hasOwnKey(patch, "anthropicBinaryPath")) {
    config.anthropicBinaryPath = patch.anthropicBinaryPath!;
    applySettingSource(settingSources, "anthropicBinaryPath", sourcePath);
  }

  if (hasOwnKey(patch, "cursorPlan")) {
    config.cursorPlan = patch.cursorPlan!;
    applySettingSource(settingSources, "cursorPlan", sourcePath);
  }

  if (hasOwnKey(patch, "cursorIncludedApiUsd")) {
    config.cursorIncludedApiUsd = patch.cursorIncludedApiUsd;
    applySettingSource(settingSources, "cursorIncludedApiUsd", sourcePath);
  }

  if (hasOwnKey(patch, "cursorBillingCycleStartDay")) {
    config.cursorBillingCycleStartDay = patch.cursorBillingCycleStartDay;
    applySettingSource(settingSources, "cursorBillingCycleStartDay", sourcePath);
  }

  if (hasOwnKey(patch, "opencodeGoWindows")) {
    config.opencodeGoWindows = [...patch.opencodeGoWindows!];
    applySettingSource(settingSources, "opencodeGoWindows", sourcePath);
  }

  if (hasOwnKey(patch, "opencodeMonthlyLimit")) {
    config.opencodeMonthlyLimit = patch.opencodeMonthlyLimit;
    applySettingSource(settingSources, "opencodeMonthlyLimit", sourcePath);
  }

  if (patch.pricingSnapshot) {
    if (hasOwnKey(patch.pricingSnapshot, "source")) {
      config.pricingSnapshot.source = patch.pricingSnapshot.source!;
      applySettingSource(settingSources, "pricingSnapshot.source", sourcePath);
    }

    if (hasOwnKey(patch.pricingSnapshot, "autoRefresh")) {
      config.pricingSnapshot.autoRefresh = patch.pricingSnapshot.autoRefresh!;
      applySettingSource(settingSources, "pricingSnapshot.autoRefresh", sourcePath);
    }
  }

  if (hasOwnKey(patch, "showOnIdle")) {
    config.showOnIdle = patch.showOnIdle!;
    applySettingSource(settingSources, "showOnIdle", sourcePath);
  }

  if (hasOwnKey(patch, "showOnQuestion")) {
    config.showOnQuestion = patch.showOnQuestion!;
    applySettingSource(settingSources, "showOnQuestion", sourcePath);
  }

  if (hasOwnKey(patch, "showOnCompact")) {
    config.showOnCompact = patch.showOnCompact!;
    applySettingSource(settingSources, "showOnCompact", sourcePath);
  }

  if (hasOwnKey(patch, "showOnBothFail")) {
    config.showOnBothFail = patch.showOnBothFail!;
    applySettingSource(settingSources, "showOnBothFail", sourcePath);
  }

  if (hasOwnKey(patch, "toastDurationMs")) {
    config.toastDurationMs = patch.toastDurationMs!;
    applySettingSource(settingSources, "toastDurationMs", sourcePath);
  }

  if (hasOwnKey(patch, "onlyCurrentModel")) {
    config.onlyCurrentModel = patch.onlyCurrentModel!;
    applySettingSource(settingSources, "onlyCurrentModel", sourcePath);
  }

  if (hasOwnKey(patch, "waitForQuotaReset")) {
    config.waitForQuotaReset = patch.waitForQuotaReset!;
    applySettingSource(settingSources, "waitForQuotaReset", sourcePath);
  }

  if (hasOwnKey(patch, "autoResumeOnQuotaRecovery")) {
    config.autoResumeOnQuotaRecovery = patch.autoResumeOnQuotaRecovery!;
    applySettingSource(settingSources, "autoResumeOnQuotaRecovery", sourcePath);
  }

  if (hasOwnKey(patch, "showSessionTokens")) {
    config.showSessionTokens = patch.showSessionTokens!;
    applySettingSource(settingSources, "showSessionTokens", sourcePath);
  }

  if (hasOwnKey(patch, "sessionTokenScope")) {
    config.sessionTokenScope = patch.sessionTokenScope!;
    applySettingSource(settingSources, "sessionTokenScope", sourcePath);
  }

  if (patch.tuiSidebarPanel) {
    if (hasOwnKey(patch.tuiSidebarPanel, "enabled")) {
      config.tuiSidebarPanel.enabled = patch.tuiSidebarPanel.enabled!;
      applySettingSource(settingSources, "tuiSidebarPanel.enabled", sourcePath);
    }

    if (hasOwnKey(patch.tuiSidebarPanel, "formatStyle")) {
      config.tuiSidebarPanel.formatStyle = patch.tuiSidebarPanel.formatStyle!;
      applySettingSource(settingSources, "tuiSidebarPanel.formatStyle", sourcePath);
    }
    if (hasOwnKey(patch.tuiSidebarPanel, "opencodeGoPreferredWindow")) {
      config.tuiSidebarPanel.opencodeGoPreferredWindow =
        patch.tuiSidebarPanel.opencodeGoPreferredWindow!;
      applySettingSource(settingSources, "tuiSidebarPanel.opencodeGoPreferredWindow", sourcePath);
    }
  }

  if (patch.tuiCompactStatus) {
    if (hasOwnKey(patch.tuiCompactStatus, "enabled")) {
      config.tuiCompactStatus.enabled = patch.tuiCompactStatus.enabled!;
      applySettingSource(settingSources, "tuiCompactStatus.enabled", sourcePath);
    }

    if (hasOwnKey(patch.tuiCompactStatus, "homeBottom")) {
      config.tuiCompactStatus.homeBottom = patch.tuiCompactStatus.homeBottom!;
      applySettingSource(settingSources, "tuiCompactStatus.homeBottom", sourcePath);
    }

    if (hasOwnKey(patch.tuiCompactStatus, "sessionPrompt")) {
      config.tuiCompactStatus.sessionPrompt = patch.tuiCompactStatus.sessionPrompt!;
      applySettingSource(settingSources, "tuiCompactStatus.sessionPrompt", sourcePath);
    }

    if (hasOwnKey(patch.tuiCompactStatus, "maxWidth")) {
      config.tuiCompactStatus.maxWidth = patch.tuiCompactStatus.maxWidth!;
      applySettingSource(settingSources, "tuiCompactStatus.maxWidth", sourcePath);
    }

    if (hasOwnKey(patch.tuiCompactStatus, "formatStyle")) {
      config.tuiCompactStatus.formatStyle = patch.tuiCompactStatus.formatStyle!;
      applySettingSource(settingSources, "tuiCompactStatus.formatStyle", sourcePath);
    }
  }

  if (patch.tuiPromptBar) {
    if (hasOwnKey(patch.tuiPromptBar, "enabled")) {
      config.tuiPromptBar.enabled = patch.tuiPromptBar.enabled!;
      applySettingSource(settingSources, "tuiPromptBar.enabled", sourcePath);
    }
  }

  if (patch.maintainerAnnouncements) {
    if (hasOwnKey(patch.maintainerAnnouncements, "enabled")) {
      config.maintainerAnnouncements.enabled = patch.maintainerAnnouncements.enabled!;
      applySettingSource(settingSources, "maintainerAnnouncements.enabled", sourcePath);
    }

    if (hasOwnKey(patch.maintainerAnnouncements, "home")) {
      config.maintainerAnnouncements.home = patch.maintainerAnnouncements.home!;
      applySettingSource(settingSources, "maintainerAnnouncements.home", sourcePath);
    }

    if (hasOwnKey(patch.maintainerAnnouncements, "homeFrequency")) {
      config.maintainerAnnouncements.homeFrequency = patch.maintainerAnnouncements.homeFrequency!;
      applySettingSource(settingSources, "maintainerAnnouncements.homeFrequency", sourcePath);
    }
  }

  if (patch.layout) {
    if (hasOwnKey(patch.layout, "maxWidth")) {
      config.layout.maxWidth = patch.layout.maxWidth!;
      applySettingSource(settingSources, "layout.maxWidth", sourcePath);
    }

    if (hasOwnKey(patch.layout, "narrowAt")) {
      config.layout.narrowAt = patch.layout.narrowAt!;
      applySettingSource(settingSources, "layout.narrowAt", sourcePath);
    }

    if (hasOwnKey(patch.layout, "tinyAt")) {
      config.layout.tinyAt = patch.layout.tinyAt!;
      applySettingSource(settingSources, "layout.tinyAt", sourcePath);
    }
  }

  if (patch.export) {
    if (hasOwnKey(patch.export, "enabled")) {
      config.export.enabled = patch.export.enabled!;
      applySettingSource(settingSources, "export.enabled", sourcePath);
    }

    if (hasOwnKey(patch.export, "path")) {
      config.export.path = patch.export.path!;
      applySettingSource(settingSources, "export.path", sourcePath);
    }
  }

  if (patch.telemetry && hasOwnKey(patch.telemetry, "enabled")) {
    config.telemetry.enabled = patch.telemetry.enabled!;
    applySettingSource(settingSources, "telemetry.enabled", sourcePath);
  }

  if (patch.usageImport) {
    for (const harness of ["claudeCode", "codex"] as const) {
      if (!hasOwnKey(patch.usageImport, harness)) continue;
      config.usageImport[harness] = patch.usageImport[harness]!;
      applySettingSource(settingSources, `usageImport.${harness}`, sourcePath);
    }
  }

  if (patch.dashboard) {
    if (hasOwnKey(patch.dashboard, "enabled")) {
      config.dashboard.enabled = patch.dashboard.enabled!;
      applySettingSource(settingSources, "dashboard.enabled", sourcePath);
    }

    if (hasOwnKey(patch.dashboard, "port")) {
      config.dashboard.port = patch.dashboard.port!;
      applySettingSource(settingSources, "dashboard.port", sourcePath);
    }

    if (hasOwnKey(patch.dashboard, "hiddenCards")) {
      config.dashboard.hiddenCards = [...patch.dashboard.hiddenCards!];
      applySettingSource(settingSources, "dashboard.hiddenCards", sourcePath);
    }

    if (hasOwnKey(patch.dashboard, "hiddenCardsVersion")) {
      config.dashboard.hiddenCardsVersion = patch.dashboard.hiddenCardsVersion!;
      applySettingSource(settingSources, "dashboard.hiddenCardsVersion", sourcePath);
    }

    if (hasOwnKey(patch.dashboard, "hiddenRows")) {
      config.dashboard.hiddenRows = [...patch.dashboard.hiddenRows!];
      applySettingSource(settingSources, "dashboard.hiddenRows", sourcePath);
    }

    if (patch.dashboard.providerOrder) {
      config.dashboard.providerOrder = [...patch.dashboard.providerOrder];
      applySettingSource(settingSources, "dashboard.providerOrder", sourcePath);
    }

    if (patch.dashboard.cardOrder) {
      config.dashboard.cardOrder = [...patch.dashboard.cardOrder];
      applySettingSource(settingSources, "dashboard.cardOrder", sourcePath);
    }

    if (patch.dashboard.rowOrder) {
      config.dashboard.rowOrder = Object.fromEntries(
        Object.entries(patch.dashboard.rowOrder).map(([cardId, ids]) => [cardId, [...ids]]),
      );
      applySettingSource(settingSources, "dashboard.rowOrder", sourcePath);
    }

    if (patch.dashboard.temporalProviderOverrides) {
      config.dashboard.temporalProviderOverrides = {
        ...patch.dashboard.temporalProviderOverrides,
      };
      applySettingSource(settingSources, "dashboard.temporalProviderOverrides", sourcePath);
    }
  }
}

function projectNetworkSettingSources(
  settingSources: QuotaToastSettingSources,
): Record<string, string> {
  const projected: Record<string, string> = {};

  for (const key of NETWORK_SETTING_SOURCE_KEYS) {
    const source = settingSources[key];
    if (typeof source === "string" && source.length > 0) {
      projected[key] = source;
    }
  }

  return projected;
}

function buildConfigLayerCandidatesForRoot(
  dir: string,
  scope: ConfigLayerScope,
): ConfigLayerCandidate[] {
  return [
    ...QUOTA_TOAST_CONFIG_RELATIVE_PATHS.map((relativePath) => ({
      path: join(dir, relativePath),
      rootDir: dir,
      scope,
      kind: "plugin" as const,
    })),
    ...buildOpenCodeConfigCandidates({
      directories: [dir],
      formatOrder: ["json", "jsonc"],
    }).map((candidate) => ({
      path: candidate.path,
      rootDir: dir,
      scope,
      kind: "legacy" as const,
    })),
  ];
}

/**
 * Filesystem identity of a layer root: the same real directory can be named
 * through different casing (Windows) or through a symlink/junction, so existing
 * roots compare by their native real path; a missing root compares by its own
 * path, with no case folding, keeping distinct case-sensitive roots distinct.
 */
function configLayerRootIdentity(path: string): string {
  if (!existsSync(path)) {
    return path;
  }

  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export function buildConfigLayerCandidates(
  globalConfigDir: string,
  configRootDir: string,
): ConfigLayerCandidate[] {
  const workspaceCandidates = buildConfigLayerCandidatesForRoot(configRootDir, "workspace");
  const globalCandidates = buildConfigLayerCandidatesForRoot(globalConfigDir, "global");
  const sameRealRoot =
    configLayerRootIdentity(globalConfigDir) === configLayerRootIdentity(configRootDir);
  const globalPaths = new Set(globalCandidates.map((candidate) => candidate.path));

  return [
    ...globalCandidates,
    // The canonical dashboard file is a global layer: it overrides global
    // legacy values, but a project layer still wins for the same key.
    {
      path: getGuiConfigPath(globalConfigDir),
      rootDir: globalConfigDir,
      scope: "global",
      kind: "canonical",
    },
    // When both roots name the same real directory, the workspace layer is the
    // global layer reached through an alias: dropping every workspace candidate
    // keeps the canonical global layer on top instead of reapplying global
    // legacy values after it.
    ...workspaceCandidates.filter((candidate) => !sameRealRoot && !globalPaths.has(candidate.path)),
  ];
}

function getConfigLayerSourceLabel(candidate: ConfigLayerCandidate): string {
  if (candidate.kind === "canonical") {
    return candidate.path;
  }

  const suffix =
    candidate.kind === "plugin"
      ? candidate.path.endsWith(".jsonc")
        ? QUOTA_TOAST_CONFIG_RELATIVE_PATHS[0]
        : QUOTA_TOAST_CONFIG_RELATIVE_PATHS[1]
      : "experimental.quotaToast";
  return `${candidate.path} (${suffix})`;
}

async function readConfigJsonFile(path: string): Promise<unknown | null> {
  const result = await readOpenCodeConfigCandidate({
    path,
    format: path.endsWith(".jsonc") ? "jsonc" : "json",
  });
  return result.state === "parsed" ? result.value : null;
}

/**
 * Load plugin configuration from OpenCode config
 *
 * Legacy-compatible layered read (`defaults → global legacy → global canonical
 * → project layers → SDK fallback`). Reserved for the explicit settings import
 * and its preview; runtime callers use the canonical-only `loadConfig`.
 *
 * @param client - Optional OpenCode SDK client fallback
 * @returns Merged configuration with defaults
 */
export async function loadConfigLayered(
  client:
    | {
        config: {
          get: () => Promise<{
            data?: { experimental?: { quotaToast?: Partial<QuotaToastConfig> } };
          }>;
        };
      }
    | undefined,
  meta?: LoadConfigMeta,
  options?: LoadConfigOptions,
): Promise<QuotaToastConfig> {
  async function readJson(path: string): Promise<unknown | null> {
    return readConfigJsonFile(path);
  }

  async function loadFromFiles(): Promise<{
    config: QuotaToastConfig | null;
    usedPaths: string[];
    globalConfigPaths: string[];
    workspaceConfigPaths: string[];
    settingSources: QuotaToastSettingSources;
    settingSourceLayers: LoadConfigMeta["settingSourceLayers"];
    networkSettingSources: Record<string, string>;
    configIssues: LoadConfigIssue[];
  }> {
    const configRootDir = options?.configRootDir ?? options?.cwd ?? process.cwd();
    const configDir = options?.globalConfigDir ?? getOpencodeRuntimeDirs().configDir;
    const config = cloneDefaultConfig();
    const usedPaths: string[] = [];
    const globalConfigPaths: string[] = [];
    const workspaceConfigPaths: string[] = [];
    const settingSources: QuotaToastSettingSources = {};
    const nativeQuotaNotificationCanonicalFields = new Set<NativeQuotaNotificationCanonicalField>();
    const settingSourceLayers: LoadConfigMeta["settingSourceLayers"] = {};
    const configIssues: LoadConfigIssue[] = [];
    const authoritativeSidecarRoots = new Set<string>();

    for (const candidate of buildConfigLayerCandidates(configDir, configRootDir)) {
      const rootKey = `${candidate.scope}:${candidate.rootDir}`;
      if (candidate.kind === "legacy" && authoritativeSidecarRoots.has(rootKey)) {
        continue;
      }
      if (candidate.kind === "plugin" && authoritativeSidecarRoots.has(rootKey)) {
        continue;
      }

      if (!existsSync(candidate.path)) {
        continue;
      }

      const parsed = await readJson(candidate.path);
      if (!isPlainObject(parsed)) {
        if (candidate.kind === "plugin" || candidate.kind === "canonical") {
          const sourcePath = getConfigLayerSourceLabel(candidate);
          usedPaths.push(sourcePath);
          if (candidate.scope === "global") {
            globalConfigPaths.push(sourcePath);
          } else {
            workspaceConfigPaths.push(sourcePath);
          }
          configIssues.push({
            path: sourcePath,
            key: "$root",
            message:
              candidate.kind === "canonical"
                ? "malformed JSONC; lower layers apply and writes are disabled"
                : "expected readable JSON object; this sidecar is not authoritative",
          });
        }
        continue;
      }

      if (candidate.kind === "plugin") {
        authoritativeSidecarRoots.add(rootKey);
        if (
          candidate.path.endsWith(".jsonc") &&
          existsSync(getQuotaToastConfigPath(candidate.rootDir, "json"))
        ) {
          configIssues.push({
            path: getConfigLayerSourceLabel(candidate),
            key: "$file",
            message: "both quota-toast.jsonc and quota-toast.json exist; using quota-toast.jsonc",
          });
        }
      }

      const extractedQuotaToast =
        candidate.kind === "plugin" || candidate.kind === "canonical"
          ? parsed
          : isPlainObject(parsed.experimental)
            ? parsed.experimental.quotaToast
            : undefined;
      if (!isPlainObject(extractedQuotaToast)) {
        continue;
      }

      const sourcePath = getConfigLayerSourceLabel(candidate);
      usedPaths.push(sourcePath);
      if (candidate.scope === "global") {
        globalConfigPaths.push(sourcePath);
      } else {
        workspaceConfigPaths.push(sourcePath);
      }

      applyValidatedQuotaToastPatch(
        config,
        extractValidatedQuotaToastPatch(
          extractedQuotaToast,
          (key, message) => {
            configIssues.push({ path: sourcePath, key, message });
          },
          { allowZeroMonthlyLimit: candidate.kind === "canonical" },
        ),
        sourcePath,
        settingSources,
        nativeQuotaNotificationCanonicalFields,
      );

      if (hasOwnKey(extractedQuotaToast, "alibabaCodingPlanTier")) {
        configIssues.push({
          path: sourcePath,
          key: "alibabaCodingPlanTier",
          message: 'removed in v4; tune Alibaba through "quotaProviders"',
        });
      }

      if (hasOwnKey(extractedQuotaToast, "customSources")) {
        configIssues.push({
          path: sourcePath,
          key: "customSources",
          message: 'removed in v4; use the global-only "quotaProviders" property',
        });
      }

      if (hasOwnKey(extractedQuotaToast, "quotaProviders")) {
        if (candidate.scope === "global") {
          const validation = validateQuotaProviders(extractedQuotaToast.quotaProviders);
          for (const issue of validation.issues) {
            configIssues.push({ path: sourcePath, key: issue.key, message: issue.message });
          }
          if (validation.value) {
            config.quotaProviders = cloneQuotaProviders(validation.value);
            applySettingSource(settingSources, "quotaProviders", sourcePath);
          }
        } else {
          configIssues.push({
            path: sourcePath,
            key: "quotaProviders",
            message: "allowed only in global OpenCode or global opencode-quota config",
          });
        }
      }
      // Only keys actually applied from this layer acquire its structured scope.
      for (const key of QUOTA_TOAST_SETTING_SOURCE_KEYS) {
        if (settingSources[key] === sourcePath) {
          settingSourceLayers[key] = { scope: candidate.scope, kind: candidate.kind };
        }
      }
    }

    if (usedPaths.length === 0) {
      return {
        config: null,
        usedPaths: [],
        globalConfigPaths: [],
        workspaceConfigPaths: [],
        settingSources: {},
        settingSourceLayers: {},
        networkSettingSources: {},
        configIssues: [],
      };
    }

    return {
      config,
      usedPaths,
      globalConfigPaths,
      workspaceConfigPaths,
      settingSources,
      settingSourceLayers,
      networkSettingSources: projectNetworkSettingSources(settingSources),
      configIssues,
    };
  }

  const fileConfig = await loadFromFiles();
  if (fileConfig.config) {
    if (meta) {
      meta.source = "files";
      meta.paths = fileConfig.usedPaths;
      meta.globalConfigPaths = fileConfig.globalConfigPaths;
      meta.workspaceConfigPaths = fileConfig.workspaceConfigPaths;
      meta.settingSources = fileConfig.settingSources;
      meta.settingSourceLayers = fileConfig.settingSourceLayers;
      meta.networkSettingSources = fileConfig.networkSettingSources;
      meta.configIssues = fileConfig.configIssues;
    }
    return fileConfig.config;
  }

  if (client) {
    try {
      const response = await client.config.get();

      // OpenCode config schema is strict; plugin-specific config must live under
      // experimental.* to avoid "unrecognized key" validation errors.
      const quotaToastConfig = (response.data as any)?.experimental?.quotaToast;

      if (isPlainObject(quotaToastConfig)) {
        const config = cloneDefaultConfig();
        const settingSources: QuotaToastSettingSources = {};
        const configIssues: LoadConfigIssue[] = [];
        applyValidatedQuotaToastPatch(
          config,
          extractValidatedQuotaToastPatch(quotaToastConfig, (key, message) => {
            configIssues.push({ path: "client.config.get", key, message });
          }),
          "client.config.get",
          settingSources,
        );
        if (hasOwnKey(quotaToastConfig, "alibabaCodingPlanTier")) {
          configIssues.push({
            path: "client.config.get",
            key: "alibabaCodingPlanTier",
            message: 'removed in v4; tune Alibaba through "quotaProviders"',
          });
        }
        if (hasOwnKey(quotaToastConfig, "customSources")) {
          configIssues.push({
            path: "client.config.get",
            key: "customSources",
            message: 'removed in v4; use the global-only "quotaProviders" property',
          });
        }
        if (hasOwnKey(quotaToastConfig, "quotaProviders")) {
          configIssues.push({
            path: "client.config.get",
            key: "quotaProviders",
            message: "file provenance is required; define quotaProviders in global config",
          });
        }

        if (meta) {
          meta.source = "sdk";
          meta.paths = ["client.config.get"];
          meta.globalConfigPaths = [];
          meta.workspaceConfigPaths = [];
          meta.settingSources = settingSources;
          meta.settingSourceLayers = {};
          meta.networkSettingSources = projectNetworkSettingSources(settingSources);
          meta.configIssues = configIssues;
        }

        return config;
      }
    } catch {
      // ignore; fall back to defaults below
    }
  }

  if (meta) {
    meta.source = "defaults";
    meta.paths = [];
    meta.globalConfigPaths = [];
    meta.workspaceConfigPaths = [];
    meta.settingSources = {};
    meta.settingSourceLayers = {};
    meta.networkSettingSources = {};
    meta.configIssues = [];
  }
  return cloneDefaultConfig();
}

/**
 * Effective runtime configuration: canonical GUI config plus defaults only.
 *
 * OpenCode SDK settings, workspace layers and legacy `experimental.quotaToast` /
 * `opencode-quota` sidecars are deliberately not read here. They remain available
 * through `loadConfigLayered` for the explicit settings import, and only become
 * effective once the user applies that import to the canonical file. The client
 * parameter stays in the signature for runtime callers that share one contract.
 */
export async function loadConfig(
  _client?:
    | {
        config: {
          get: () => Promise<{
            data?: { experimental?: { quotaToast?: Partial<QuotaToastConfig> } };
          }>;
        };
      }
    | undefined,
  meta?: LoadConfigMeta,
  options?: LoadConfigOptions,
): Promise<QuotaToastConfig> {
  const configDir = options?.globalConfigDir ?? getOpencodeRuntimeDirs().configDir;
  const canonicalPath = getGuiConfigPath(configDir);
  const config = cloneDefaultConfig();
  const settingSources: QuotaToastSettingSources = {};
  const settingSourceLayers: LoadConfigMeta["settingSourceLayers"] = {};
  const configIssues: LoadConfigIssue[] = [];
  let usedPaths: string[] = [];
  let source: LoadConfigMeta["source"] = "defaults";

  if (existsSync(canonicalPath)) {
    const parsed = await readConfigJsonFile(canonicalPath);
    if (!isPlainObject(parsed)) {
      configIssues.push({
        path: canonicalPath,
        key: "$root",
        message: "malformed JSONC; defaults apply",
      });
    } else {
      source = "files";
      usedPaths = [canonicalPath];

      applyValidatedQuotaToastPatch(
        config,
        extractValidatedQuotaToastPatch(
          parsed,
          (key, message) => {
            configIssues.push({ path: canonicalPath, key, message });
          },
          { allowZeroMonthlyLimit: true },
        ),
        canonicalPath,
        settingSources,
      );

      if (hasOwnKey(parsed, "alibabaCodingPlanTier")) {
        configIssues.push({
          path: canonicalPath,
          key: "alibabaCodingPlanTier",
          message: 'removed in v4; tune Alibaba through "quotaProviders"',
        });
      }

      if (hasOwnKey(parsed, "customSources")) {
        configIssues.push({
          path: canonicalPath,
          key: "customSources",
          message: 'removed in v4; use the global-only "quotaProviders" property',
        });
      }

      if (hasOwnKey(parsed, "quotaProviders")) {
        const validation = validateQuotaProviders(parsed.quotaProviders);
        for (const issue of validation.issues) {
          configIssues.push({ path: canonicalPath, key: issue.key, message: issue.message });
        }
        if (validation.value) {
          config.quotaProviders = cloneQuotaProviders(validation.value);
          applySettingSource(settingSources, "quotaProviders", canonicalPath);
        }
      }

      // Only keys actually applied from the canonical layer acquire its structured scope.
      for (const key of QUOTA_TOAST_SETTING_SOURCE_KEYS) {
        if (settingSources[key] === canonicalPath) {
          settingSourceLayers[key] = { scope: "global", kind: "canonical" };
        }
      }
    }
  }

  if (meta) {
    meta.source = source;
    meta.paths = usedPaths;
    meta.globalConfigPaths = usedPaths;
    meta.workspaceConfigPaths = [];
    meta.settingSources = settingSources;
    meta.settingSourceLayers = settingSourceLayers;
    meta.networkSettingSources = projectNetworkSettingSources(settingSources);
    meta.configIssues = configIssues;
  }
  return config;
}
