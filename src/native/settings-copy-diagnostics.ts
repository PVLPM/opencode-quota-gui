import {
  ANALYTICS_WORKER_STATES,
  type DashboardServerFacts,
  PLUGIN_LOAD_MODES,
  USAGE_HISTORY_IMPORT_STATUSES,
  USAGE_STORE_ENGINES,
} from "../contracts/dashboard.js";
import {
  PROVIDER_FAILURE_CATEGORIES,
  type ProviderFailureCategory,
} from "../contracts/provider-failure.js";
import { serverFactText, usageHistoryFacts } from "../contracts/server-facts.js";
import { isUsageImportHarness, type UsageImportHarness } from "../contracts/usage.js";
import { getQuotaProviderRegistration } from "../lib/provider-metadata.js";
import type { CanonicalQuotaProviderId } from "../lib/provider-registration.js";

/** Closed statuses shared by provider availability and quota probe summaries. */
export type NativeSettingsCopyProbeStatus =
  | "success"
  | "partial"
  | "error"
  | "no_data"
  | "unavailable";

export type NativeSettingsCopyProviderStatus = NativeSettingsCopyProbeStatus | "unknown";
export type NativeSettingsCopyProviderReason = ProviderFailureCategory | "no_data" | "unknown";
export type NativeSettingsCopyTemporalPhase = "peak" | "offpeak" | "mixed" | "unknown";

interface NativeSettingsCopyProviderSummary {
  readonly providerId: CanonicalQuotaProviderId;
  readonly status: NativeSettingsCopyProviderStatus;
  readonly reasons?: readonly NativeSettingsCopyProviderReason[];
}

/**
 * Explicit backend-to-diagnostics seam. Callers supply summaries or temporal
 * phase facts and closed provider status summaries only; labels, messages,
 * paths, and raw status details are intentionally not part of this input
 * contract. Provider identifiers are revalidated against the canonical catalog.
 */
export interface NativeSettingsCopyDiagnosticsInput {
  readonly appVersion?: string | null;
  readonly hostVersion?: string | null;
  /** Build stamp of this page's bundle; same charset the build runner stamps. */
  readonly build?: string | null;
  /** Contract revision embedded in this page (`DASHBOARD_CONTRACT_VERSION`). */
  readonly dashboardContractVersion?: number | null;
  /**
   * Usage-import switches, only from settings values the page already holds.
   * Both flags must be present; a partial record is not trustworthy.
   */
  readonly usageImports?: {
    readonly claudeCode?: boolean;
    readonly codex?: boolean;
  } | null;
  readonly providerAvailability?: {
    readonly enabledCount?: number;
    readonly availableCount?: number;
    readonly status?: NativeSettingsCopyProbeStatus;
  };
  readonly providerStatuses?: readonly {
    readonly providerId: string;
    readonly status: NativeSettingsCopyProviderStatus;
    readonly reasons?: readonly NativeSettingsCopyProviderReason[];
  }[];
  readonly quota?: {
    readonly source?: "remote-api" | "local-estimate" | "mixed";
    readonly status?: NativeSettingsCopyProbeStatus;
    readonly stale?: boolean;
    readonly providerCount?: number;
    readonly cardCount?: number;
    readonly errorCount?: number;
  };
  readonly configuration?: {
    readonly source?: "defaults" | "files";
    readonly status?: "ready" | "issues" | "unavailable";
    readonly issueCount?: number;
  };
  readonly pricing?: {
    readonly source?: "runtime" | "bundled" | "empty";
    readonly stale?: boolean;
  };
  readonly temporal?: {
    readonly providers?: readonly {
      readonly discovered?: boolean;
      readonly phase?: NativeSettingsCopyTemporalPhase;
    }[];
  };
  /**
   * Server-side facts from the `diagnostics` RPC, or `null` when the read was
   * attempted and failed. Omitted means the caller never asked: a read that was
   * not attempted prints no server lines at all.
   */
  readonly server?: DashboardServerFacts | null;
}

export interface NativeSettingsCopyDiagnostics {
  readonly schemaVersion: 1;
  readonly appVersion?: string;
  readonly hostVersion?: string;
  readonly build?: string;
  readonly dashboardContractVersion?: number;
  readonly usageImports?: {
    readonly claudeCode: boolean;
    readonly codex: boolean;
  };
  readonly providers?: {
    readonly enabledCount?: number;
    readonly availableCount?: number;
    readonly availability?: "none" | "partial" | "all";
    readonly status?: NativeSettingsCopyProbeStatus;
    readonly statuses?: readonly NativeSettingsCopyProviderSummary[];
  };
  readonly quota?: {
    readonly source?: "remote-api" | "local-estimate" | "mixed";
    readonly status?: NativeSettingsCopyProbeStatus;
    readonly stale?: boolean;
    readonly providerCount?: number;
    readonly cardCount?: number;
    readonly errorCount?: number;
  };
  readonly configuration?: {
    readonly source?: "defaults" | "files";
    readonly status?: "ready" | "issues" | "unavailable";
    readonly issueCount?: number;
  };
  readonly pricing?: {
    readonly source?: "runtime" | "bundled" | "empty";
    readonly status?: "current" | "stale" | "unavailable";
  };
  readonly temporal?: {
    readonly status: "available" | "no_data";
    readonly providerCount: number;
    readonly discoveredCount: number;
    readonly phases: Readonly<Record<NativeSettingsCopyTemporalPhase, number>>;
  };
  /** Sanitized server facts, or the marker that the read returned nothing. */
  readonly server?: DashboardServerFacts | "unavailable";
}

const MAX_COUNT = 1_000_000;
const MAX_TEMPORAL_PROVIDERS = 10_000;
const VERSION_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
/** Matches `BUILD_PATTERN` in scripts/build-identity.mjs: hex sha, optional -dirty. */
const BUILD_RE = /^[a-f0-9]{7,40}(?:-dirty)?$/;

const PROBE_STATUSES: readonly NativeSettingsCopyProbeStatus[] = [
  "success",
  "partial",
  "error",
  "no_data",
  "unavailable",
];

const TEMPORAL_PHASES: readonly NativeSettingsCopyTemporalPhase[] = [
  "peak",
  "offpeak",
  "mixed",
  "unknown",
];

const PROVIDER_STATUSES: readonly NativeSettingsCopyProviderStatus[] = [
  ...PROBE_STATUSES,
  "unknown",
];
const PROVIDER_REASONS: readonly NativeSettingsCopyProviderReason[] = [
  ...PROVIDER_FAILURE_CATEGORIES,
  "no_data",
  "unknown",
];
const MAX_PROVIDER_STATUS_ENTRIES = 256;

type UnknownRecord = Record<string, unknown>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
/** Writable working copy of the closed DTO, built field-by-field. */
type NativeSettingsCopyDiagnosticsDraft = {
  schemaVersion: 1;
  appVersion?: string;
  hostVersion?: string;
  build?: string;
  dashboardContractVersion?: number;
  usageImports?: NativeSettingsCopyDiagnostics["usageImports"];
  providers?: NativeSettingsCopyDiagnostics["providers"];
  quota?: NativeSettingsCopyDiagnostics["quota"];
  configuration?: NativeSettingsCopyDiagnostics["configuration"];
  pricing?: NativeSettingsCopyDiagnostics["pricing"];
  temporal?: NativeSettingsCopyDiagnostics["temporal"];
  server?: NativeSettingsCopyDiagnostics["server"];
};

function asRecord(value: unknown): UnknownRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.includes(value as T);
}

function validCount(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT
  );
}

function validVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 32 && VERSION_RE.test(value);
}

function validBuild(value: unknown): value is string {
  return typeof value === "string" && value.length <= 48 && BUILD_RE.test(value);
}

function validContractVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 9999;
}

function projectUsageImports(value: unknown): NativeSettingsCopyDiagnostics["usageImports"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const claudeCode = input.claudeCode;
  const codex = input.codex;
  // All-or-nothing: one switch without the other is not a state worth copying.
  if (typeof claudeCode !== "boolean" || typeof codex !== "boolean") return undefined;
  return { claudeCode, codex };
}

/**
 * Identity facts validated identically at both DTO boundaries: projection from
 * backend input and re-validation inside the formatter's sanitizer.
 */
function projectHeaderFacts(input: UnknownRecord): {
  appVersion?: string;
  hostVersion?: string;
  build?: string;
  dashboardContractVersion?: number;
  usageImports?: NativeSettingsCopyDiagnostics["usageImports"];
} {
  const appVersion = input.appVersion;
  const hostVersion = input.hostVersion;
  const build = input.build;
  const dashboardContractVersion = input.dashboardContractVersion;
  const usageImports = projectUsageImports(input.usageImports);
  const projected: {
    appVersion?: string;
    hostVersion?: string;
    build?: string;
    dashboardContractVersion?: number;
    usageImports?: NativeSettingsCopyDiagnostics["usageImports"];
  } = {};
  if (validVersion(appVersion)) projected.appVersion = appVersion;
  if (validVersion(hostVersion)) projected.hostVersion = hostVersion;
  if (validBuild(build)) projected.build = build;
  if (validContractVersion(dashboardContractVersion))
    projected.dashboardContractVersion = dashboardContractVersion;
  if (usageImports !== undefined) projected.usageImports = usageImports;
  return projected;
}

function canonicalProviderId(value: unknown): CanonicalQuotaProviderId | undefined {
  if (typeof value !== "string" || value.length > 128) return undefined;
  return getQuotaProviderRegistration(value)?.id;
}

function projectProviderStatuses(value: unknown): NativeSettingsCopyProviderSummary[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PROVIDER_STATUS_ENTRIES) {
    return undefined;
  }

  const byProvider = new Map<CanonicalQuotaProviderId, NativeSettingsCopyProviderSummary>();
  for (const rawStatus of value) {
    const input = asRecord(rawStatus);
    if (!input) continue;
    const providerId = canonicalProviderId(input.providerId);
    if (!providerId) continue;
    if (byProvider.has(providerId)) {
      // Duplicate entries are ambiguous and not reliable enough to report as a
      // successful state or as a provider-supplied reason.
      byProvider.set(providerId, { providerId, status: "unknown", reasons: ["unknown"] });
      continue;
    }

    const rawStatusValue = input.status;
    const status = isOneOf(rawStatusValue, PROVIDER_STATUSES) ? rawStatusValue : "unknown";
    let reasons: NativeSettingsCopyProviderReason[] | undefined;
    if (status === "unknown") {
      reasons = ["unknown"];
    } else if (status === "no_data") {
      reasons = ["no_data"];
    } else if (status === "error" || status === "partial") {
      const rawReasons = input.reasons;
      const safeReasons = new Set<NativeSettingsCopyProviderReason>();
      if (Array.isArray(rawReasons) && rawReasons.length <= PROVIDER_REASONS.length) {
        for (const rawReason of rawReasons) {
          if (isOneOf(rawReason, PROVIDER_FAILURE_CATEGORIES)) safeReasons.add(rawReason);
          else safeReasons.add("unknown");
        }
      }
      if (safeReasons.size === 0) safeReasons.add("unknown");
      reasons = [...safeReasons].sort();
    }

    byProvider.set(providerId, {
      providerId,
      status,
      ...(reasons === undefined ? {} : { reasons }),
    });
  }

  if (byProvider.size === 0) return undefined;
  return [...byProvider.values()].sort((left, right) =>
    left.providerId < right.providerId ? -1 : left.providerId > right.providerId ? 1 : 0,
  );
}

function projectProviders(value: unknown): NativeSettingsCopyDiagnostics["providers"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const rawEnabledCount = input.enabledCount;
  const rawAvailableCount = input.availableCount;
  const rawStatus = input.status;
  const rawProviderStatuses = input.statuses;
  const enabledCount = validCount(rawEnabledCount) ? rawEnabledCount : undefined;
  const availableCount = validCount(rawAvailableCount) ? rawAvailableCount : undefined;
  const status = isOneOf(rawStatus, PROBE_STATUSES) ? rawStatus : undefined;
  const statuses = projectProviderStatuses(rawProviderStatuses);
  const projected: {
    enabledCount?: number;
    availableCount?: number;
    availability?: "none" | "partial" | "all";
    status?: NativeSettingsCopyProbeStatus;
    statuses?: readonly NativeSettingsCopyProviderSummary[];
  } = {};

  if (
    enabledCount !== undefined &&
    availableCount !== undefined &&
    availableCount <= enabledCount
  ) {
    projected.enabledCount = enabledCount;
    projected.availableCount = availableCount;
    projected.availability =
      availableCount === 0 ? "none" : availableCount === enabledCount ? "all" : "partial";
  }
  if (status !== undefined) projected.status = status;
  if (statuses !== undefined) projected.statuses = statuses;
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function projectQuota(value: unknown): NativeSettingsCopyDiagnostics["quota"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const source = input.source;
  const status = input.status;
  const stale = input.stale;
  const providerCount = input.providerCount;
  const cardCount = input.cardCount;
  const errorCount = input.errorCount;
  const projected: Mutable<NonNullable<NativeSettingsCopyDiagnostics["quota"]>> = {};
  if (isOneOf(source, ["remote-api", "local-estimate", "mixed"] as const))
    projected.source = source;
  if (isOneOf(status, PROBE_STATUSES)) projected.status = status;
  if (typeof stale === "boolean") projected.stale = stale;
  if (validCount(providerCount)) projected.providerCount = providerCount;
  if (validCount(cardCount)) projected.cardCount = cardCount;
  if (validCount(errorCount)) projected.errorCount = errorCount;
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function projectConfiguration(value: unknown): NativeSettingsCopyDiagnostics["configuration"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const source = input.source;
  const status = input.status;
  const issueCount = input.issueCount;
  const projected: Mutable<NonNullable<NativeSettingsCopyDiagnostics["configuration"]>> = {};
  if (isOneOf(source, ["defaults", "files"] as const)) projected.source = source;
  if (isOneOf(status, ["ready", "issues", "unavailable"] as const)) {
    projected.status = status;
  }
  if (validCount(issueCount)) projected.issueCount = issueCount;
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function projectPricing(value: unknown): NativeSettingsCopyDiagnostics["pricing"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const rawSource = input.source;
  const rawStale = input.stale;
  const source = isOneOf(rawSource, ["runtime", "bundled", "empty"] as const)
    ? rawSource
    : undefined;
  const stale = typeof rawStale === "boolean" ? rawStale : undefined;
  const projected: Mutable<NonNullable<NativeSettingsCopyDiagnostics["pricing"]>> = {};
  if (source !== undefined) projected.source = source;
  if (source !== undefined && stale !== undefined) {
    projected.status = source === "empty" ? "unavailable" : stale ? "stale" : "current";
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function sanitizePricingDto(value: unknown): NativeSettingsCopyDiagnostics["pricing"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const rawSource = input.source;
  const status = input.status;
  const projected: Mutable<NonNullable<NativeSettingsCopyDiagnostics["pricing"]>> = {};
  const source = isOneOf(rawSource, ["runtime", "bundled", "empty"] as const)
    ? rawSource
    : undefined;
  if (source !== undefined) projected.source = source;
  if (source === "empty" && status === "unavailable") {
    projected.status = "unavailable";
  } else if (
    (source === "runtime" || source === "bundled") &&
    isOneOf(status, ["current", "stale"] as const)
  ) {
    projected.status = status;
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function projectTemporal(value: unknown): NativeSettingsCopyDiagnostics["temporal"] {
  const input = asRecord(value);
  if (!input) {
    return undefined;
  }
  const providers = input.providers;
  if (!Array.isArray(providers)) return undefined;
  const providersLength = providers.length;
  if (providersLength > MAX_TEMPORAL_PROVIDERS) return undefined;

  const phases: Record<NativeSettingsCopyTemporalPhase, number> = {
    peak: 0,
    offpeak: 0,
    mixed: 0,
    unknown: 0,
  };
  let providerCount = 0;
  let discoveredCount = 0;
  for (let index = 0; index < providersLength; index += 1) {
    const rawProvider = providers[index];
    const provider = asRecord(rawProvider);
    if (!provider) continue;
    const discovered = provider.discovered;
    const phase = provider.phase;
    if (typeof discovered !== "boolean") continue;
    if (!isOneOf(phase, TEMPORAL_PHASES)) continue;
    providerCount += 1;
    if (discovered) discoveredCount += 1;
    phases[phase] += 1;
  }

  // An explicitly empty list is trustworthy. If a non-empty list contains no
  // recognized records, its status is unknown, so do not report a false zero.
  if (providerCount === 0 && providersLength > 0) return undefined;
  return {
    status: providerCount === 0 ? "no_data" : "available",
    providerCount,
    discoveredCount,
    phases,
  };
}

const MAX_SERVER_IMPORT_ENTRIES = 8;

function projectServerRuntime(value: unknown): DashboardServerFacts["runtime"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const platform = serverFactText(input.platform, "platform");
  const release = serverFactText(input.release, "release");
  const arch = serverFactText(input.arch, "arch");
  const node = serverFactText(input.node, "node");
  const hostVersion = serverFactText(input.hostVersion, "hostVersion");
  const loadMode = isOneOf(input.loadMode, PLUGIN_LOAD_MODES) ? input.loadMode : undefined;
  const projected: Mutable<NonNullable<DashboardServerFacts["runtime"]>> = {};
  if (platform !== undefined) projected.platform = platform;
  if (release !== undefined) projected.release = release;
  if (arch !== undefined) projected.arch = arch;
  if (node !== undefined) projected.node = node;
  if (hostVersion !== undefined) projected.hostVersion = hostVersion;
  if (loadMode !== undefined) projected.loadMode = loadMode;
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function projectServerUsageHistory(value: unknown): DashboardServerFacts["usageHistory"] {
  const input = asRecord(value);
  if (!input) return undefined;
  const engine = isOneOf(input.engine, USAGE_STORE_ENGINES) ? input.engine : undefined;
  if (engine === undefined) return undefined;
  return usageHistoryFacts({
    engine,
    schemaVersion: validCount(input.schemaVersion) ? input.schemaVersion : undefined,
    seriesCount: validCount(input.seriesCount) ? input.seriesCount : undefined,
    oldestReadingDate: projectReadingDate(input.oldestReadingDate),
    newestReadingDate: projectReadingDate(input.newestReadingDate),
  });
}

/** A UTC calendar day (`YYYY-MM-DD`); a diagnostics copy carries no clock time. */
function projectReadingDate(value: unknown): string | undefined {
  return serverFactText(value, "date");
}

function projectServerImports(
  value: unknown,
): NonNullable<DashboardServerFacts["imports"]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const byHarness = new Map<
    UsageImportHarness,
    {
      harness: UsageImportHarness;
      enabled: boolean;
      status: (typeof USAGE_HISTORY_IMPORT_STATUSES)[number];
    }
  >();
  for (const rawEntry of value.slice(0, MAX_SERVER_IMPORT_ENTRIES)) {
    const entry = asRecord(rawEntry);
    if (!entry) continue;
    const harness = isUsageImportHarness(entry.harness) ? entry.harness : undefined;
    const status = isOneOf(entry.status, USAGE_HISTORY_IMPORT_STATUSES) ? entry.status : undefined;
    if (harness === undefined || status === undefined) continue;
    if (byHarness.has(harness)) {
      // Two outcomes for one harness cannot both be current: report neither.
      byHarness.set(harness, { harness, enabled: false, status: "unknown" });
      continue;
    }
    byHarness.set(harness, { harness, enabled: entry.enabled === true, status });
  }
  if (byHarness.size === 0) return undefined;
  return [...byHarness.values()].sort((left, right) =>
    left.harness < right.harness ? -1 : left.harness > right.harness ? 1 : 0,
  );
}

/**
 * Project a server-facts payload into the same closed shape the transport
 * guard accepts. Every field is re-validated against its own charset here: the
 * clipboard is the last boundary, so nothing unproven survives it.
 */
function projectServerFacts(value: unknown): DashboardServerFacts | undefined {
  const input = asRecord(value);
  if (!input) return undefined;
  if (input.app !== "opencode-quota-gui") return undefined;
  const contractVersion = validContractVersion(input.contractVersion)
    ? input.contractVersion
    : undefined;
  if (contractVersion === undefined) return undefined;
  const version = serverFactText(input.version, "version");
  const build = serverFactText(input.build, "build");
  const runtime = projectServerRuntime(input.runtime);
  const usageHistory = projectServerUsageHistory(input.usageHistory);
  const imports = projectServerImports(input.imports);
  const analyticsWorker = isOneOf(input.analyticsWorker, ANALYTICS_WORKER_STATES)
    ? input.analyticsWorker
    : undefined;
  return {
    app: "opencode-quota-gui",
    contractVersion,
    ...(version !== undefined ? { version } : {}),
    ...(build !== undefined ? { build } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(usageHistory !== undefined ? { usageHistory } : {}),
    ...(imports !== undefined ? { imports } : {}),
    ...(analyticsWorker !== undefined ? { analyticsWorker } : {}),
  };
}

/**
 * The server section of a diagnostics copy: the facts, or the single marker
 * that the read failed. A missing value is never a reason to hide the section.
 */
function projectServerSection(value: unknown): DashboardServerFacts | "unavailable" | undefined {
  if (value === null || value === "unavailable") return "unavailable";
  if (value === undefined) return undefined;
  const facts = projectServerFacts(value);
  // An unreadable payload is as usable as a failed read, and says so.
  return facts ?? "unavailable";
}

/**
 * Project backend diagnostics into a fresh, closed, privacy-safe DTO. Unknown
 * properties are never enumerated or copied; malformed source data is omitted.
 */
export function projectNativeSettingsCopyDiagnostics(
  source: NativeSettingsCopyDiagnosticsInput,
): NativeSettingsCopyDiagnostics {
  const projected: NativeSettingsCopyDiagnosticsDraft = { schemaVersion: 1 };

  try {
    const input = asRecord(source);
    if (!input) return projected;
    Object.assign(projected, projectHeaderFacts(input));
    const providerAvailability = input.providerAvailability;
    const providerStatusesValue = input.providerStatuses;
    const quotaValue = input.quota;
    const configurationValue = input.configuration;
    const pricingValue = input.pricing;
    const temporalValue = input.temporal;
    const providerAvailabilitySummary = projectProviders(providerAvailability);
    const providerStatuses = projectProviderStatuses(providerStatusesValue);
    const providers =
      providerAvailabilitySummary === undefined && providerStatuses === undefined
        ? undefined
        : {
            ...providerAvailabilitySummary,
            ...(providerStatuses === undefined ? {} : { statuses: providerStatuses }),
          };
    const quota = projectQuota(quotaValue);
    const configuration = projectConfiguration(configurationValue);
    const pricing = projectPricing(pricingValue);
    const temporal = projectTemporal(temporalValue);
    if (providers !== undefined) projected.providers = providers;
    if (quota !== undefined) projected.quota = quota;
    if (configuration !== undefined) projected.configuration = configuration;
    if (pricing !== undefined) projected.pricing = pricing;
    if (temporal !== undefined) projected.temporal = temporal;
    const server = projectServerSection(input.server);
    if (server !== undefined) projected.server = server;
    return projected;
  } catch {
    // A hostile or broken getter is not diagnostic content. Fail closed without
    // retaining even the fields read before the failure.
    return { schemaVersion: 1 };
  }
}

function sanitizeDto(value: unknown): NativeSettingsCopyDiagnostics {
  const empty: NativeSettingsCopyDiagnostics = { schemaVersion: 1 };
  try {
    const input = asRecord(value);
    if (!input) return empty;
    const schemaVersion = input.schemaVersion;
    if (schemaVersion !== 1) return empty;
    const providersValue = input.providers;
    const quotaValue = input.quota;
    const configurationValue = input.configuration;
    const pricingValue = input.pricing;
    const temporalValue = input.temporal;
    const safe: NativeSettingsCopyDiagnosticsDraft = { schemaVersion: 1 };

    Object.assign(safe, projectHeaderFacts(input));
    const providers = projectProviders(providersValue);
    const quota = projectQuota(quotaValue);
    const configuration = projectConfiguration(configurationValue);
    const pricing = sanitizePricingDto(pricingValue);
    if (providers !== undefined) safe.providers = providers;
    if (quota !== undefined) safe.quota = quota;
    if (configuration !== undefined) safe.configuration = configuration;
    if (pricing !== undefined) safe.pricing = pricing;

    const server = projectServerSection(input.server);
    if (server !== undefined) safe.server = server;

    const temporal = asRecord(temporalValue);
    const rawStatus = temporal?.status;
    const rawProviderCount = temporal?.providerCount;
    const rawDiscoveredCount = temporal?.discoveredCount;
    const phases = asRecord(temporal?.phases);
    const rawPeak = phases?.peak;
    const rawOffpeak = phases?.offpeak;
    const rawMixed = phases?.mixed;
    const rawUnknown = phases?.unknown;
    const phaseCounts: Record<NativeSettingsCopyTemporalPhase, unknown> = {
      peak: rawPeak,
      offpeak: rawOffpeak,
      mixed: rawMixed,
      unknown: rawUnknown,
    };
    const phaseCountValues = TEMPORAL_PHASES.map((phase) => phaseCounts[phase]);
    const phaseTotal = phaseCountValues.reduce<number>(
      (total, count) => total + (typeof count === "number" ? count : 0),
      0,
    );
    if (
      temporal &&
      phases &&
      isOneOf(rawStatus, ["available", "no_data"] as const) &&
      validCount(rawProviderCount) &&
      validCount(rawDiscoveredCount) &&
      rawDiscoveredCount <= rawProviderCount &&
      phaseCountValues.every(validCount) &&
      phaseTotal === rawProviderCount &&
      (rawStatus === "available" ? rawProviderCount > 0 : rawProviderCount === 0)
    ) {
      safe.temporal = {
        status: rawStatus,
        providerCount: rawProviderCount,
        discoveredCount: rawDiscoveredCount,
        phases: {
          peak: rawPeak as number,
          offpeak: rawOffpeak as number,
          mixed: rawMixed as number,
          unknown: rawUnknown as number,
        },
      };
    }
    return safe;
  } catch {
    return empty;
  }
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** `unknown` for a value the server could not prove; a line is never dropped for it. */
function text(value: string | undefined): string {
  return value ?? "unknown";
}

function countText(value: number | undefined): string {
  return value === undefined ? "unknown" : String(value);
}

function importLine(entry: NonNullable<DashboardServerFacts["imports"]>[number]): string {
  const harness = entry.harness === "claude-code" ? "Claude Code" : "Codex";
  if (entry.status === "unknown") return `${harness} unknown`;
  return entry.enabled ? `${harness} enabled, last import ${entry.status}` : `${harness} disabled`;
}

/** Both build stamps, so a stale webview and a stale server are told apart. */
function buildMatchLine(webview: string | undefined, server: string | undefined): string {
  if (webview === undefined || server === undefined) {
    return `Build match: unknown (webview ${text(webview)}, server ${text(server)})`;
  }
  return webview === server
    ? `Build match: same (${webview})`
    : `Build match: mismatch (webview ${webview}, server ${server})`;
}

function contractMatchLine(webview: number | undefined, server: number): string {
  if (webview === undefined) {
    return `Contract match: unknown (webview unknown, server ${server})`;
  }
  return webview === server
    ? `Contract match: same (${server})`
    : `Contract match: mismatch (webview ${webview}, server ${server})`;
}

/** What the Node side sees, printed next to the webview's own identity lines. */
function serverLines(server: DashboardServerFacts | "unavailable", lines: string[]): void {
  if (server === "unavailable") {
    lines.push("Server facts: unavailable");
    return;
  }
  const runtime = server.runtime;
  const usageHistory = server.usageHistory;
  const imports = server.imports ?? [];
  lines.push(
    `Server build: ${text(server.version)} (${text(server.build)})`,
    `Server contract: ${server.contractVersion}`,
    `Server runtime: ${[
      `platform ${text(runtime?.platform)}`,
      `release ${text(runtime?.release)}`,
      `arch ${text(runtime?.arch)}`,
      `Node ${text(runtime?.node)}`,
      `OpenCode ${text(runtime?.hostVersion)}`,
      `load mode ${text(runtime?.loadMode)}`,
    ].join("; ")}`,
    `Usage history: ${[
      `engine ${text(usageHistory?.engine)}`,
      `schema ${countText(usageHistory?.schemaVersion)}`,
      `series ${countText(usageHistory?.seriesCount)}`,
      `oldest reading ${text(usageHistory?.oldestReadingDate)}`,
      `newest reading ${text(usageHistory?.newestReadingDate)}`,
    ].join("; ")}`,
    imports.length === 0
      ? "Import status: unknown"
      : `Import status: ${imports.map(importLine).join("; ")}`,
    `Analytics worker: ${text(server.analyticsWorker)}`,
  );
}

/** Format only the closed DTO, using fixed labels and controlled enum values. */
export function formatNativeSettingsCopyDiagnostics(
  diagnostics: NativeSettingsCopyDiagnostics,
): string {
  const safe = sanitizeDto(diagnostics);
  const lines = ["Native Settings diagnostics"];
  if (safe.appVersion !== undefined) lines.push(`Application version: ${safe.appVersion}`);
  if (safe.hostVersion !== undefined) lines.push(`Host version: ${safe.hostVersion}`);
  if (safe.build !== undefined) lines.push(`Build: ${safe.build}`);
  if (safe.dashboardContractVersion !== undefined)
    lines.push(`Dashboard contract: ${safe.dashboardContractVersion}`);
  if (safe.usageImports !== undefined)
    lines.push(
      `Usage imports: Claude Code ${safe.usageImports.claudeCode ? "on" : "off"}, Codex ${
        safe.usageImports.codex ? "on" : "off"
      }`,
    );

  const server = safe.server;
  if (server !== undefined) {
    serverLines(server, lines);
    if (server !== "unavailable") {
      lines.push(
        buildMatchLine(safe.build, server.build),
        contractMatchLine(safe.dashboardContractVersion, server.contractVersion),
      );
    }
  }

  const providers = safe.providers;
  if (providers) {
    if (providers.availability !== undefined) {
      lines.push(
        `Provider availability: ${providers.availability} (${providers.availableCount}/${providers.enabledCount} available)${
          providers.status === undefined ? "" : `; status ${providers.status}`
        }`,
      );
    } else if (providers.status !== undefined) {
      lines.push(`Provider status: ${providers.status}`);
    }
    if (providers.statuses && providers.statuses.length > 0) {
      lines.push("Provider diagnostics:");
      for (const provider of providers.statuses) {
        const reasons = provider.reasons;
        lines.push(
          `- ${provider.providerId}: ${provider.status}${
            reasons && reasons.length > 0 ? `; reasons ${reasons.join(", ")}` : ""
          }`,
        );
      }
    }
  }

  const quota = safe.quota;
  if (quota) {
    const parts: string[] = [];
    if (quota.source !== undefined) {
      parts.push(
        quota.source === "remote-api"
          ? "remote API"
          : quota.source === "local-estimate"
            ? "local estimate"
            : "mixed",
      );
    }
    if (quota.status !== undefined) parts.push(quota.status);
    if (quota.stale !== undefined) parts.push(quota.stale ? "stale" : "fresh");
    if (quota.providerCount !== undefined) parts.push(plural(quota.providerCount, "provider"));
    if (quota.cardCount !== undefined) parts.push(plural(quota.cardCount, "card"));
    if (quota.errorCount !== undefined) parts.push(plural(quota.errorCount, "error"));
    if (parts.length > 0) lines.push(`Quota: ${parts.join("; ")}`);
  }

  const configuration = safe.configuration;
  if (configuration) {
    const parts: string[] = [];
    if (configuration.source !== undefined) parts.push(configuration.source);
    if (configuration.status !== undefined) parts.push(configuration.status);
    const issueCount =
      configuration.issueCount === undefined
        ? ""
        : ` (${plural(configuration.issueCount, "issue")})`;
    if (parts.length > 0) lines.push(`Configuration: ${parts.join("; ")}${issueCount}`);
  }

  const pricing = safe.pricing;
  if (pricing) {
    const parts: string[] = [];
    if (pricing.source !== undefined) parts.push(pricing.source);
    if (pricing.status !== undefined) parts.push(pricing.status);
    if (parts.length > 0) lines.push(`Pricing: ${parts.join("; ")}`);
  }

  const temporal = safe.temporal;
  if (temporal) {
    lines.push(
      `Temporal: ${temporal.status}; ${plural(temporal.providerCount, "provider")}; ${temporal.discoveredCount} discovered; peak ${temporal.phases.peak}, off-peak ${temporal.phases.offpeak}, mixed ${temporal.phases.mixed}, unknown ${temporal.phases.unknown}`,
    );
  }
  return lines.join("\n");
}
