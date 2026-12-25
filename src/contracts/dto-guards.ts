/**
 * Browser-safe structural guards for every dashboard DTO that crosses a
 * transport boundary.
 *
 * These are deliberately separate from the richer UI decoders: they answer
 * "is this the documented DTO shape?" without constructing a new object, so a
 * transport can reject a malformed payload while preserving additive fields.
 * Existing narrow guards (`isTokenStack`, `isCostedTokens`, `isRangeKey`) are
 * reused rather than re-implemented.
 */

import type { AnalyticsTemporalBreakdown } from "./analytics-temporal.js";
import type {
  AccountingMetric,
  AccountingResultType,
  AccountingUnit,
  AnalyticsDimension,
  AnalyticsEntityIdentity,
  AnalyticsGroupFilter,
  AnalyticsGroupQuery,
  AnalyticsGroupRow,
  AnalyticsGroupSnapshot,
  AnalyticsRefreshStatus,
  AnalyticsSeries,
  AnalyticsSeriesChildBucket,
  Bucket,
  ClaudeAgentAliasPricingProvenance,
  DashboardHealth,
  DashboardServerFacts,
  DeleteImportedHistoryResult,
  HomeSnapshot,
  ImportPreview,
  JsonValue,
  ModelIdentity,
  ProjectActivityRow,
  ProjectRootRow,
  ProjectSnapshot,
  ProviderCard,
  QuotaCardRow,
  QuotaSnapshot,
  RunwayProjection,
  SessionNode,
  SessionSnapshot,
  SettingsSnapshot,
  SettingsWriteResult,
  StepPoint,
  Usage,
  UtcOffsetSpan,
} from "./dashboard.js";
import {
  ANALYTICS_WORKER_STATES,
  isPrimaryQuotaWindowResultType,
  PLUGIN_LOAD_MODES,
  PRIMARY_QUOTA_WINDOW_LIMIT,
  USAGE_HISTORY_IMPORT_STATUSES,
  USAGE_STORE_ENGINES,
} from "./dashboard.js";
import { isCostedTokens, isTokenStack } from "./guards.js";
import type { BankedResetAvailability } from "./openai-quota.js";
import {
  isProviderFailureCategory,
  isQuotaAttemptOutcome,
  type ProviderFailureCategory,
  type QuotaAttemptOutcome,
} from "./provider-failure.js";
import { type BucketUnit, isRangeKey, type RangeWindow } from "./ranges.js";
import { type ServerFactTextKind, serverFactText } from "./server-facts.js";
import type {
  TemporalEffect,
  TemporalModelInterval,
  TemporalModelStatus,
  TemporalPolicySource,
  TemporalProviderStatus,
  TemporalStatusSnapshot,
  TemporalWeeklySchedule,
  TemporalWeeklyWindow,
} from "./temporal.js";
import {
  isUsageImportHarness,
  isUsageRangeKey,
  USAGE_IMPORT_HARNESSES,
  type UsageAccountActivity,
  type UsageActivity,
  type UsageActivityIntervalTotals,
  type UsageActivityModelTotals,
  type UsageActivitySnapshot,
  type UsageActivitySource,
  type UsageActivityWindowTotals,
  type UsageBoundaryKind,
  type UsageBreakdownRow,
  type UsageCoverage,
  type UsageIdentityChange,
  type UsageImportedActivity,
  type UsageInterval,
  type UsageLink,
  type UsageMeasurementKind,
  type UsageModelKey,
  type UsagePoint,
  type UsageSnapshot,
  type UsageSource,
  type UsageUnattributedReason,
} from "./usage.js";

type RecordValue = Record<string, unknown>;

const RESULT_TYPES = [
  "quota",
  "rate_limit",
  "usage",
  "spend",
  "budget",
  "balance",
  "status",
] as const satisfies readonly AccountingResultType[];

const COUNT_UNITS = ["request", "token", "credit", "message", "interaction", "unit"] as const;

const ROW_KINDS = ["percent", "value", "quantity", "boolean"] as const;
const LABEL_SOURCES = ["connection", "org", "account", "provider"] as const;
const PROVENANCE_SCOPES = ["defaults", "global", "workspace", "project", "legacy"] as const;
const TEMPORAL_PHASES = ["peak", "offpeak", "mixed", "unknown"] as const;
const TEMPORAL_MODEL_PHASES = ["peak", "offpeak", "unknown"] as const;
const TEMPORAL_EFFECT_DIRECTIONS = ["peak", "offpeak", "unchanged"] as const;
const TEMPORAL_EFFECT_UNITS = ["api_price", "quota_points"] as const;
const TEMPORAL_HOLIDAYS = ["CN", "US", "CA"] as const;
const TEMPORAL_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/**
 * The widest zone offset a payload may carry, in seconds: one day either side.
 * The real range is -12:00 to +14:00, so this only stops a table from claiming
 * an offset no calendar has while leaving room for a historical local mean time.
 */
const MAX_UTC_OFFSET_SECONDS = 86_400;

export function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isText(value: unknown): value is string {
  return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

function isIntegerBetween(value: unknown, minimum: number, maximum: number): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= minimum && value <= maximum;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && allowed.some((entry) => entry === value);
}

function isArrayOf(value: unknown, guard: (entry: unknown) => boolean): value is unknown[] {
  return Array.isArray(value) && value.every((entry) => guard(entry));
}

function isOptional(value: unknown, guard: (entry: unknown) => boolean): boolean {
  return value === undefined || guard(value);
}

/**
 * A payload's zone-offset table: sorted strictly ascending, so the entry in
 * force at an instant is unambiguous, and every offset within a day of UTC.
 *
 * A table that repeated or reordered a `fromMs` would make the offset at that
 * instant depend on the search, so it is rejected rather than read as the
 * client's own choice. `undefined` is the field's absent case and passes here;
 * each payload's guard keeps it optional, since a server older than the field
 * sends no table at all.
 */
function isUtcOffsetSpans(value: unknown): value is UtcOffsetSpan[] {
  if (!Array.isArray(value)) return false;
  let previous = Number.NEGATIVE_INFINITY;
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !isFiniteNumber(entry.fromMs) ||
      !isIntegerBetween(entry.offsetSeconds, -MAX_UTC_OFFSET_SECONDS, MAX_UTC_OFFSET_SECONDS) ||
      entry.fromMs <= previous
    ) {
      return false;
    }
    previous = entry.fromMs;
  }
  return true;
}

function hasExactKeys(value: RecordValue, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function isDimension(value: unknown): value is AnalyticsDimension {
  return value === "model" || value === "provider";
}

function isBucketUnit(value: unknown): value is BucketUnit {
  return value === "hour" || value === "day";
}

export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 32) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (isFiniteNumber(value)) return true;
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1));
  if (isRecord(value)) {
    return Object.values(value).every((entry) => isJsonValue(entry, depth + 1));
  }
  return false;
}

function isRangeWindow(value: unknown): value is RangeWindow {
  return (
    isRecord(value) && isFiniteNumber(value.untilMs) && isOptional(value.sinceMs, isFiniteNumber)
  );
}

function isBucket(value: unknown): value is Bucket {
  return (
    isRecord(value) &&
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs) &&
    isCostedTokens(value.tokens)
  );
}

function isAccountingMetric(value: unknown): value is AccountingMetric {
  if (!isRecord(value)) return false;
  if (value.kind === "aggregate") return true;
  if (value.kind === "window") {
    return isOneOf(value.window, [
      "rpm",
      "hour",
      "five_hour",
      "day",
      "week",
      "month",
      "year",
      "mcp",
      "code_review",
    ] as const);
  }
  if (value.kind === "component") {
    return isOneOf(value.component, [
      "current_balance",
      "total_balance",
      "cash_balance",
      "gift_balance",
      "granted_balance",
      "topped_up_balance",
      "remaining_credits",
      "auto_reload",
      "auto_reload_amount",
      "auto_reload_trigger",
    ] as const);
  }
  return value.kind === "named" && isText(value.name);
}

function isAccountingUnit(value: unknown): value is AccountingUnit {
  if (!isRecord(value)) return false;
  if (value.kind === "currency") return isText(value.code);
  if (value.kind === "count") return isOneOf(value.unit, COUNT_UNITS);
  return value.kind === "custom" && isText(value.symbol);
}

/** The `{ label, value }` line lists a row renders as details or badge lines. */
function isLabelValueLines(value: unknown): value is { label: string; value: string }[] {
  return isArrayOf(value, (line) => isRecord(line) && isText(line.label) && isText(line.value));
}

function isRunwayProjection(value: unknown): value is RunwayProjection {
  if (!isRecord(value)) return false;
  if (value.kind === "before_reset") return isText(value.projectedAtIso);
  return value.kind === "lasts_past_reset" && isFiniteNumber(value.projectedRemainingPercent);
}

function isBankedResets(value: unknown): value is BankedResetAvailability {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.availableCount) &&
    isArrayOf(value.credits, (credit) => {
      if (!isRecord(credit)) return false;
      return (
        isOptional(credit.title, isText) &&
        isOptional(credit.expiresAtIso, (entry) => entry === null || isText(entry))
      );
    })
  );
}

function isQuotaCardRow(value: unknown): value is QuotaCardRow {
  if (!isRecord(value)) return false;
  if (
    !isText(value.rowId) ||
    !isText(value.label) ||
    !isOneOf(value.kind, ROW_KINDS) ||
    !isOneOf(value.resultType, RESULT_TYPES)
  ) {
    return false;
  }
  if (!isOptional(value.info, isText)) return false;
  if (!isOptional(value.percentRemaining, isFiniteNumber)) return false;
  if (!isOptional(value.percentUsed, isFiniteNumber)) return false;
  if (!isOptional(value.pacePercent, isPercentValue)) return false;
  if (!isOptional(value.value, isText)) return false;
  if (!isOptional(value.booleanValue, isBoolean)) return false;
  if (!isOptional(value.resetAtIso, isText)) return false;
  if (!isOptional(value.countdown, isText)) return false;
  if (!isOptional(value.metric, isAccountingMetric)) return false;
  if (value.quantity !== undefined) {
    if (!isRecord(value.quantity)) return false;
    if (!isText(value.quantity.decimal) || !isAccountingUnit(value.quantity.unit)) return false;
  }
  if (!isOptional(value.runway, isRunwayProjection)) return false;
  if (!isOptional(value.detailRows, isLabelValueLines)) return false;
  if (!isOptional(value.badgeDetails, isLabelValueLines)) return false;
  return isOptional(value.bankedResets, isBankedResets);
}

function isCardPresentation(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!isOptional(value.duplicateOf, isText)) return false;
  // An empty marker (no key at all) claims nothing and is refused outright.
  return value.duplicateOf !== undefined;
}

function isProviderCard(value: unknown): value is ProviderCard {
  if (!isRecord(value)) return false;
  if (
    !isText(value.cardId) ||
    !isText(value.providerId) ||
    !isText(value.providerLabel) ||
    !isOneOf(value.labelSource, LABEL_SOURCES) ||
    !isArrayOf(value.rows, isQuotaCardRow)
  ) {
    return false;
  }
  if (!isOptional(value.planLabel, isText)) return false;
  if (!isOptional(value.accountLabel, isText)) return false;
  if (!isOptional(value.accountSourceLabel, isText)) return false;
  if (!isOptional(value.stale, (stale) => stale === true)) return false;
  if (!isOptional(value.providerScopeId, isText)) return false;
  if (!isOptional(value.providerScopeHash, isText)) return false;
  if (!isOptional(value.presentation, isCardPresentation)) return false;
  if (!isOptional(value.observedAtIso, isText)) return false;
  if (
    !isOptional(
      value.errors,
      (
        errors,
      ): errors is {
        label: string;
        message: string;
        retryable?: boolean;
        retryAtMs?: number;
        attemptOutcome?: QuotaAttemptOutcome;
        kind?: "intentional-filter";
        failureCategory?: ProviderFailureCategory;
      }[] =>
        isArrayOf(
          errors,
          (entry) =>
            isRecord(entry) &&
            isText(entry.label) &&
            isText(entry.message) &&
            isOptional(entry.retryable, isBoolean) &&
            isOptional(entry.retryAtMs, isFiniteNumber) &&
            isOptional(entry.attemptOutcome, isQuotaAttemptOutcome) &&
            isOptional(
              entry.kind,
              (kind): kind is "intentional-filter" => kind === "intentional-filter",
            ) &&
            isOptional(entry.failureCategory, isProviderFailureCategory),
        ),
    )
  ) {
    return false;
  }
  if (!isOptional(value.details, isLabelValueLines)) return false;
  if (
    !isOptional(
      value.visibilityRows,
      (
        rows,
      ): rows is {
        rowId: string;
        label: string;
        info?: string;
        aliases?: string[];
      }[] =>
        isArrayOf(
          rows,
          (row) =>
            isRecord(row) &&
            isText(row.rowId) &&
            isText(row.label) &&
            isOptional(row.info, isText) &&
            isOptional(row.aliases, (aliases): aliases is string[] => isArrayOf(aliases, isText)),
        ),
    )
  ) {
    return false;
  }

  const rowsById = new Map<string, QuotaCardRow>(
    (value.rows as QuotaCardRow[]).map((row) => [row.rowId, row] as const),
  );
  return isOptional(value.primaryQuotaWindows, (windows): windows is unknown[] => {
    if (!Array.isArray(windows) || windows.length > PRIMARY_QUOTA_WINDOW_LIMIT) return false;
    const seenRowIds = new Set<string>();
    const seenSlots = new Set<number>();
    return windows.every((window) => {
      if (
        !isRecord(window) ||
        !isText(window.rowId) ||
        !isIntegerBetween(window.slot, 0, 2) ||
        seenRowIds.has(window.rowId) ||
        seenSlots.has(window.slot)
      ) {
        return false;
      }
      const row = rowsById.get(window.rowId);
      if (
        row === undefined ||
        row.kind !== "percent" ||
        !isPrimaryQuotaWindowResultType(row.resultType) ||
        !isFiniteNumber(row.percentRemaining)
      ) {
        return false;
      }
      seenRowIds.add(window.rowId);
      seenSlots.add(window.slot);
      return true;
    });
  });
}

function isProviders(value: unknown): value is HomeSnapshot["providers"] {
  return (
    isRecord(value) &&
    isArrayOf(value.cards, isProviderCard) &&
    (value.enabledProviders === "auto" || isArrayOf(value.enabledProviders, isText)) &&
    isFiniteNumber(value.polledAtMs)
  );
}

function isUsage(value: unknown): value is Usage {
  return (
    isRecord(value) &&
    isRangeKey(value.range) &&
    isRangeWindow(value.window) &&
    isBucketUnit(value.bucketUnit) &&
    isText(value.timeZone) &&
    isOptional(value.utcOffsets, isUtcOffsetSpans) &&
    isArrayOf(value.buckets, isBucket) &&
    isCostedTokens(value.totals) &&
    isFiniteNumber(value.stepCount) &&
    isFiniteNumber(value.sessionCount) &&
    isBoolean(value.stale)
  );
}

function isProjectActivityRow(value: unknown, bucketCount: number): value is ProjectActivityRow {
  return (
    isRecord(value) &&
    isText(value.projectId) &&
    isText(value.name) &&
    isCostedTokens(value.tokens) &&
    isFiniteNumber(value.rootSessionCount) &&
    isFiniteNumber(value.latestActivityAtMs) &&
    isOptional(
      value.buckets,
      (buckets) => isArrayOf(buckets, isCostedTokens) && buckets.length === bucketCount,
    )
  );
}

function isTemporalEffect(value: unknown): value is TemporalEffect {
  if (!isRecord(value)) return false;
  if (
    !isFiniteNumber(value.factor) ||
    !isOneOf(value.direction, TEMPORAL_EFFECT_DIRECTIONS) ||
    !isOneOf(value.unit, TEMPORAL_EFFECT_UNITS) ||
    !isOptional(value.scalar, isBoolean)
  ) {
    return false;
  }
  // Quota-point effects are scalar by contract and must not carry the
  // cross-rate classification field.
  return value.unit !== "quota_points" || value.scalar === undefined;
}

function isTemporalModelInterval(value: unknown): value is TemporalModelInterval {
  return (
    isRecord(value) &&
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs) &&
    isOneOf(value.phase, TEMPORAL_MODEL_PHASES) &&
    isOptional(value.effect, isTemporalEffect) &&
    isOptional(value.reason, isText)
  );
}

function isTemporalWeeklyWindow(value: unknown): value is TemporalWeeklyWindow {
  if (!isRecord(value)) return false;
  if (
    !isArrayOf(value.days, (day) => isOneOf(day, TEMPORAL_WEEKDAYS)) ||
    !isIntegerBetween(value.startMinute, 0, 1439) ||
    !isIntegerBetween(value.endMinute, 1, 1440) ||
    value.endMinute <= value.startMinute ||
    !isOneOf(value.phase, TEMPORAL_MODEL_PHASES) ||
    !isOptional(value.effect, isTemporalEffect)
  ) {
    return false;
  }
  return new Set(value.days).size === value.days.length;
}

function isTemporalWeekly(value: unknown): value is TemporalWeeklySchedule {
  if (!isRecord(value)) return false;
  if (
    !isText(value.timeZone) ||
    value.timeZone.length === 0 ||
    !isIntegerBetween(value.utcOffsetMinutes, -1440, 1440) ||
    !isOneOf(value.basePhase, TEMPORAL_MODEL_PHASES) ||
    !isArrayOf(value.windows, isTemporalWeeklyWindow) ||
    !isOptional(value.baseEffect, isTemporalEffect)
  ) {
    return false;
  }
  const exceptHolidays = value.exceptHolidays;
  if (exceptHolidays === undefined) return true;
  if (
    !Array.isArray(exceptHolidays) ||
    !exceptHolidays.every((holiday) => isOneOf(holiday, TEMPORAL_HOLIDAYS))
  ) {
    return false;
  }
  return new Set(exceptHolidays).size === exceptHolidays.length;
}

function isTemporalModel(value: unknown): value is TemporalModelStatus {
  return (
    isRecord(value) &&
    isText(value.modelId) &&
    isOneOf(value.state, TEMPORAL_MODEL_PHASES) &&
    isArrayOf(value.intervals, isTemporalModelInterval) &&
    isOptional(value.effect, isTemporalEffect) &&
    isOptional(value.weekly, isTemporalWeekly) &&
    isOptional(value.nextChangeAtMs, isFiniteNumber) &&
    isOptional(value.nextState, (state) => isOneOf(state, TEMPORAL_MODEL_PHASES)) &&
    isOptional(value.reason, isText)
  );
}

function isTemporalHoliday(value: unknown): value is TemporalHolidayIntervalValue {
  return (
    isRecord(value) &&
    isOneOf(value.jurisdiction, TEMPORAL_HOLIDAYS) &&
    isText(value.id) &&
    isText(value.localStart) &&
    isText(value.localEnd) &&
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs)
  );
}

type TemporalHolidayIntervalValue = TemporalProviderStatus["holidays"][number];

function isTemporalSource(value: unknown): value is TemporalPolicySource {
  return isRecord(value) && isText(value.label) && isText(value.url) && isText(value.accessedAt);
}

function isTemporalProvider(value: unknown): value is TemporalProviderStatus {
  return (
    isRecord(value) &&
    isText(value.providerId) &&
    isText(value.providerLabel) &&
    isBoolean(value.discovered) &&
    isOneOf(value.phase, TEMPORAL_PHASES) &&
    isArrayOf(value.models, isTemporalModel) &&
    isArrayOf(value.holidays, isTemporalHoliday) &&
    isOptional(value.source, isTemporalSource)
  );
}

function isTemporalStatus(value: unknown): value is TemporalStatusSnapshot {
  if (!isRecord(value) || !isRecord(value.snapshot)) return false;
  return (
    isFiniteNumber(value.generatedAtMs) &&
    isArrayOf(value.providers, isTemporalProvider) &&
    isText(value.snapshot.revision) &&
    isFiniteNumber(value.snapshot.generatedAtMs)
  );
}

export function isDashboardHealth(value: unknown): value is DashboardHealth {
  return (
    isRecord(value) &&
    value.app === "opencode-quota-gui" &&
    isFiniteNumber(value.contractVersion) &&
    isOptional(value.version, isText) &&
    isOptional(value.build, isText)
  );
}

function isServerFact(kind: ServerFactTextKind): (value: unknown) => boolean {
  return (value) => serverFactText(value, kind) !== undefined;
}

function isServerRuntimeFacts(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isOptional(value.platform, isServerFact("platform")) &&
    isOptional(value.release, isServerFact("release")) &&
    isOptional(value.arch, isServerFact("arch")) &&
    isOptional(value.node, isServerFact("node")) &&
    isOptional(value.hostVersion, isServerFact("hostVersion")) &&
    isOptional(value.loadMode, (entry) => isOneOf(entry, PLUGIN_LOAD_MODES))
  );
}

function isServerUsageHistoryFacts(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isOneOf(value.engine, USAGE_STORE_ENGINES) &&
    isOptional(value.schemaVersion, (entry) => isIntegerBetween(entry, 0, 9999)) &&
    isOptional(value.seriesCount, (entry) => isIntegerBetween(entry, 0, 1_000_000)) &&
    isOptional(value.oldestReadingDate, isServerFact("date")) &&
    isOptional(value.newestReadingDate, isServerFact("date"))
  );
}

function isServerImportFacts(value: unknown): boolean {
  return (
    isRecord(value) &&
    isUsageImportHarness(value.harness) &&
    isBoolean(value.enabled) &&
    isOneOf(value.status, USAGE_HISTORY_IMPORT_STATUSES)
  );
}

/**
 * Structural guard for the server-facts payload. It bounds every literal the
 * transport accepts; the copy formatter re-validates each field against its own
 * closed projection, so a forged payload can never reach the clipboard verbatim.
 */
export function isDashboardServerFacts(value: unknown): value is DashboardServerFacts {
  return (
    isRecord(value) &&
    value.app === "opencode-quota-gui" &&
    isFiniteNumber(value.contractVersion) &&
    isOptional(value.version, isServerFact("version")) &&
    isOptional(value.build, isServerFact("build")) &&
    isOptional(value.runtime, isServerRuntimeFacts) &&
    isOptional(value.usageHistory, isServerUsageHistoryFacts) &&
    isOptional(value.imports, (entry) => isArrayOf(entry, isServerImportFacts)) &&
    isOptional(value.analyticsWorker, (entry) => isOneOf(entry, ANALYTICS_WORKER_STATES))
  );
}

export function isQuotaSnapshot(value: unknown): value is QuotaSnapshot {
  return (
    isRecord(value) &&
    isFiniteNumber(value.generatedAtMs) &&
    isBoolean(value.stale) &&
    isText(value.timeZone) &&
    isOptional(value.utcOffsets, isUtcOffsetSpans) &&
    isProviders(value.providers) &&
    isOptional(value.temporal, isTemporalStatus)
  );
}

const USAGE_SOURCES = ["opencode-poll", "codex-import"] as const satisfies readonly UsageSource[];
const USAGE_ACTIVITY_SOURCES = [
  "opencode-poll",
  "codex-import",
  "claude-code-import",
] as const satisfies readonly UsageActivity["source"][];
/** The recorders a card total can count: the local one plus the import harnesses. */
const USAGE_ACTIVITY_SOURCE_IDS = [
  "opencode",
  ...USAGE_IMPORT_HARNESSES,
] as const satisfies readonly UsageActivitySource[];
const USAGE_MEASUREMENT_KINDS = [
  "provider-observed",
  "locally-estimated",
] as const satisfies readonly UsageMeasurementKind[];
const USAGE_LINK_KINDS = [
  "observed",
  "unobserved",
  "boundary",
] as const satisfies readonly UsageLink["kind"][];
const USAGE_BOUNDARY_KINDS = [
  "reset",
  "replenished",
  "identity-change",
  "uncertain",
] as const satisfies readonly UsageBoundaryKind[];
const USAGE_IDENTITY_CHANGES = [
  "plan",
  "capacity",
] as const satisfies readonly UsageIdentityChange[];
const USAGE_UNATTRIBUTED_REASONS = [
  "no-activity",
  "ambiguous-account",
  "unpriced",
  "zero-weight",
  "unobserved-interval",
  "unidentified-activity",
] as const satisfies readonly UsageUnattributedReason[];
const USAGE_IMPORT_STATUSES = ["disabled", "ok", "unavailable", "error"] as const;

function isPercentValue(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 100;
}

function isNonNegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isUsageModelKey(value: unknown): value is UsageModelKey {
  return (
    isRecord(value) &&
    isText(value.providerId) &&
    isText(value.modelId) &&
    isOptional(value.effort, isText)
  );
}

function isUsagePoint(value: unknown): value is UsagePoint {
  return (
    isRecord(value) &&
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs) &&
    value.endMs >= value.startMs &&
    isPercentValue(value.remainingPercent) &&
    isIntegerBetween(value.sampleCount, 1, Number.MAX_SAFE_INTEGER) &&
    isOptional(value.resetAtMs, isFiniteNumber) &&
    isOneOf(value.source, USAGE_SOURCES)
  );
}

function isUsageLink(value: unknown): value is UsageLink {
  if (!isRecord(value)) return false;
  if (value.kind === "observed" || value.kind === "unobserved") return true;
  return (
    value.kind === "boundary" &&
    isOneOf(value.boundary, USAGE_BOUNDARY_KINDS) &&
    isOptional(value.atMs, isFiniteNumber) &&
    isOptional(value.change, (entry) => isOneOf(entry, USAGE_IDENTITY_CHANGES))
  );
}

function isUsageActivity(value: unknown, modelCount: number): value is UsageActivity {
  return (
    isRecord(value) &&
    isIntegerBetween(value.model, 0, Math.max(0, modelCount - 1)) &&
    isCostedTokens(value.tokens) &&
    isIntegerBetween(value.stepCount, 0, Number.MAX_SAFE_INTEGER) &&
    isOptional(value.estimatedBurnPercentPoints, isNonNegative) &&
    isOneOf(value.source, USAGE_ACTIVITY_SOURCES)
  );
}

function isUsageInterval(value: unknown, modelCount: number): value is UsageInterval {
  return (
    isRecord(value) &&
    isIntegerBetween(value.fromPoint, 0, Number.MAX_SAFE_INTEGER) &&
    isIntegerBetween(value.toPoint, 0, Number.MAX_SAFE_INTEGER) &&
    value.toPoint >= value.fromPoint &&
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs) &&
    value.endMs >= value.startMs &&
    isPercentValue(value.previousRemainingPercent) &&
    isPercentValue(value.currentRemainingPercent) &&
    isOneOf(value.link, USAGE_LINK_KINDS) &&
    (value.burnPercentPoints === null || isNonNegative(value.burnPercentPoints)) &&
    isNonNegative(value.attributedBurnPercentPoints) &&
    isNonNegative(value.unattributedBurnPercentPoints) &&
    isOptional(value.unattributedReason, (entry) => isOneOf(entry, USAGE_UNATTRIBUTED_REASONS)) &&
    isOptional(value.conflictAtMs, isFiniteNumber) &&
    isArrayOf(value.activity, (entry) => isUsageActivity(entry, modelCount))
  );
}

function isUsageCoverage(value: unknown): value is UsageCoverage {
  return (
    isRecord(value) &&
    isOptional(value.firstObservedAtMs, isFiniteNumber) &&
    isOptional(value.lastObservedAtMs, isFiniteNumber) &&
    isNonNegative(value.observedMs) &&
    isIntegerBetween(value.sampleCount, 0, Number.MAX_SAFE_INTEGER)
  );
}

function isUsageBreakdownEffort(value: unknown, allowEstimatedBurn = true): boolean {
  return (
    isRecord(value) &&
    isOptional(value.effort, isText) &&
    isCostedTokens(value.tokens) &&
    isIntegerBetween(value.stepCount, 0, Number.MAX_SAFE_INTEGER) &&
    (allowEstimatedBurn || value.estimatedBurnPercentPoints === undefined) &&
    isOptional(value.estimatedBurnPercentPoints, isNonNegative)
  );
}

function isUsageBreakdownRow(
  value: unknown,
  allowEstimatedBurn = true,
): value is UsageBreakdownRow {
  return (
    isRecord(value) &&
    isText(value.providerId) &&
    isText(value.modelId) &&
    isCostedTokens(value.tokens) &&
    isIntegerBetween(value.stepCount, 0, Number.MAX_SAFE_INTEGER) &&
    (allowEstimatedBurn || value.estimatedBurnPercentPoints === undefined) &&
    isOptional(value.estimatedBurnPercentPoints, isNonNegative) &&
    isArrayOf(value.efforts, (entry) => isUsageBreakdownEffort(entry, allowEstimatedBurn))
  );
}

function isUsageWindowConflict(value: unknown): value is { atMs: number } {
  return isRecord(value) && isFiniteNumber(value.atMs);
}

function isUsageWindowSeries(
  value: unknown,
  modelCount: number,
): value is UsageSnapshot["accounts"][number]["windows"][number] {
  if (
    !isRecord(value) ||
    !isText(value.rowId) ||
    !isText(value.label) ||
    !isOptional(value.metric, isAccountingMetric) ||
    !isOneOf(value.measurement, USAGE_MEASUREMENT_KINDS) ||
    !isRecord(value.axis) ||
    !isFiniteNumber(value.axis.startMs) ||
    !isFiniteNumber(value.axis.endMs) ||
    value.axis.endMs < value.axis.startMs ||
    !isUsageCoverage(value.coverage) ||
    !isArrayOf(value.points, isUsagePoint) ||
    !isArrayOf(value.links, isUsageLink) ||
    !isArrayOf(value.intervals, (entry) => isUsageInterval(entry, modelCount)) ||
    !isOptional(value.conflicts, (entry) => isArrayOf(entry, isUsageWindowConflict)) ||
    !isRecord(value.totals) ||
    !isNonNegative(value.totals.observedBurnPercentPoints) ||
    !isNonNegative(value.totals.attributedBurnPercentPoints) ||
    !isNonNegative(value.totals.unattributedBurnPercentPoints) ||
    !isArrayOf(value.breakdown, (entry) => isUsageBreakdownRow(entry, true))
  ) {
    return false;
  }
  const points = value.points as UsagePoint[];
  const links = value.links as UsageLink[];
  const intervals = value.intervals as UsageInterval[];
  // The link array relates consecutive points, so it has exactly one fewer
  // entry; every interval must reference points that exist on this window.
  if (links.length !== Math.max(0, points.length - 1)) return false;
  return intervals.every(
    (interval) =>
      interval.fromPoint < points.length &&
      interval.toPoint < points.length &&
      interval.toPoint <= interval.fromPoint + 1,
  );
}

function isUsageAccount(
  value: unknown,
  modelCount: number,
): value is UsageSnapshot["accounts"][number] {
  return (
    isRecord(value) &&
    isText(value.accountKey) &&
    isText(value.providerId) &&
    isText(value.providerLabel) &&
    isOptional(value.planLabel, isText) &&
    isOptional(value.accountLabel, isText) &&
    isOneOf(value.source, USAGE_SOURCES) &&
    isArrayOf(value.windows, (entry) => isUsageWindowSeries(entry, modelCount))
  );
}

function isUsageImport(value: unknown): boolean {
  return (
    isRecord(value) &&
    isOneOf(value.harness, USAGE_IMPORT_HARNESSES) &&
    isBoolean(value.enabled) &&
    isOptional(value.lastImportedAtMs, isFiniteNumber) &&
    isOneOf(value.status, USAGE_IMPORT_STATUSES)
  );
}

function isUsageImportedActivity(value: unknown): value is UsageImportedActivity {
  return (
    isRecord(value) &&
    isOneOf(value.harness, USAGE_IMPORT_HARNESSES) &&
    isRecord(value.span) &&
    isFiniteNumber(value.span.startMs) &&
    isFiniteNumber(value.span.endMs) &&
    value.span.endMs >= value.span.startMs &&
    isArrayOf(value.models, (entry) => isUsageBreakdownRow(entry, false)) &&
    isCostedTokens(value.totals) &&
    isIntegerBetween(value.stepCount, 0, Number.MAX_SAFE_INTEGER) &&
    isBoolean(value.incomplete)
  );
}

/** The span every Usage payload shares: absent for `current`, ordered otherwise. */
function isUsageSpan(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      isFiniteNumber(value.startMs) &&
      isFiniteNumber(value.endMs) &&
      value.endMs >= value.startMs)
  );
}

/** Strict structural guard for the v1.4.0 usage history payload. */
export function isUsageSnapshot(value: unknown): value is UsageSnapshot {
  if (
    !isRecord(value) ||
    !isFiniteNumber(value.generatedAtMs) ||
    !isUsageRangeKey(value.range) ||
    !isText(value.timeZone) ||
    !isOptional(value.utcOffsets, isUtcOffsetSpans) ||
    !isArrayOf(value.models, isUsageModelKey) ||
    !isArrayOf(value.imports, isUsageImport) ||
    !isOptional(value.historyUnavailable, (entry) => entry === true) ||
    !isOptional(value.importedActivity, (entries) => isArrayOf(entries, isUsageImportedActivity)) ||
    !isOptional(value.activityUnavailable, (entry) => entry === true) ||
    !isUsageSpan(value.span)
  ) {
    return false;
  }
  const modelCount = (value.models as UsageModelKey[]).length;
  return isArrayOf(value.accounts, (entry) => isUsageAccount(entry, modelCount));
}

/** One model's recorded tokens inside an interval. */
function isUsageActivityModelTotals(value: unknown): value is UsageActivityModelTotals {
  return (
    isRecord(value) &&
    isText(value.modelId) &&
    isOptional(value.providerId, isText) &&
    isCostedTokens(value.tokens) &&
    isIntegerBetween(value.stepCount, 0, Number.MAX_SAFE_INTEGER)
  );
}

/** One interval's recorded tokens; `index` addresses the chart's interval list. */
function isUsageActivityIntervalTotals(value: unknown): value is UsageActivityIntervalTotals {
  return (
    isRecord(value) &&
    isIntegerBetween(value.index, 0, Number.MAX_SAFE_INTEGER) &&
    isFiniteNumber(value.startMs) &&
    isFiniteNumber(value.endMs) &&
    isCostedTokens(value.tokens) &&
    isIntegerBetween(value.stepCount, 0, Number.MAX_SAFE_INTEGER) &&
    isBoolean(value.incomplete) &&
    isOptional(value.unidentifiedTokens, (entry) =>
      isIntegerBetween(entry, 0, Number.MAX_SAFE_INTEGER),
    ) &&
    isOptional(value.models, (entries) => isArrayOf(entries, isUsageActivityModelTotals))
  );
}

function isUsageActivityWindowTotals(value: unknown): value is UsageActivityWindowTotals {
  return (
    isRecord(value) &&
    isText(value.rowId) &&
    isOptional(value.pool, (entry) => isIntegerBetween(entry, 0, Number.MAX_SAFE_INTEGER)) &&
    isArrayOf(value.intervals, isUsageActivityIntervalTotals)
  );
}

function isUsageAccountActivity(value: unknown): value is UsageAccountActivity {
  if (!isRecord(value) || !isText(value.accountKey) || !isText(value.providerId)) return false;
  if (value.state === "recorded") {
    return (
      (value.scope === "account" || value.scope === "provider") &&
      isArrayOf(value.sources, (entry) => isOneOf(entry, USAGE_ACTIVITY_SOURCE_IDS)) &&
      isCostedTokens(value.tokens) &&
      isOptional(value.unidentifiedTokens, (entry) =>
        isIntegerBetween(entry, 0, Number.MAX_SAFE_INTEGER),
      ) &&
      isIntegerBetween(value.stepCount, 0, Number.MAX_SAFE_INTEGER) &&
      isBoolean(value.incomplete) &&
      isOptional(value.models, (entries) => isArrayOf(entries, isUsageActivityModelTotals)) &&
      isOptional(value.unavailableHarnesses, (entries) =>
        isArrayOf(entries, (entry) => isOneOf(entry, USAGE_ACTIVITY_SOURCE_IDS)),
      ) &&
      isOptional(value.retainedAtMs, isFiniteNumber) &&
      isOptional(value.syncing, isBoolean) &&
      isArrayOf(value.windows, isUsageActivityWindowTotals)
    );
  }
  return value.state === "not-recorded" || value.state === "unavailable";
}

/** Strict structural guard for the recorded-activity enrichment payload. */
export function isUsageActivitySnapshot(value: unknown): value is UsageActivitySnapshot {
  if (
    !isRecord(value) ||
    !isFiniteNumber(value.generatedAtMs) ||
    !isUsageRangeKey(value.range) ||
    !isText(value.timeZone) ||
    !isArrayOf(value.accounts, isUsageAccountActivity) ||
    !isArrayOf(value.imports, isUsageImport) ||
    !isArrayOf(value.importedActivity, isUsageImportedActivity) ||
    !isUsageSpan(value.span) ||
    (value.stale !== undefined && value.stale !== true)
  ) {
    return false;
  }
  return true;
}

export function isHomeSnapshot(value: unknown): value is HomeSnapshot {
  if (
    !isRecord(value) ||
    !isFiniteNumber(value.generatedAtMs) ||
    !isRangeKey(value.range) ||
    !isBoolean(value.stale) ||
    !isOptional(value.provisional, (provisional) => provisional === true) ||
    !isOptional(value.exactError, isText) ||
    !isProviders(value.providers) ||
    !isUsage(value.usage)
  ) {
    return false;
  }
  const bucketCount = value.usage.buckets.length;
  return isArrayOf(value.projects, (row) => isProjectActivityRow(row, bucketCount));
}

function isAnalyticsIdentity(value: unknown): value is AnalyticsEntityIdentity {
  if (!isRecord(value)) return false;
  if (value.kind === "unknown") return hasExactKeys(value, ["kind"]);
  return value.kind === "known" && hasExactKeys(value, ["kind", "id"]) && isText(value.id);
}

function isAnalyticsGroupFilter(value: unknown): value is AnalyticsGroupFilter {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["dimension", "identity"]) &&
    isDimension(value.dimension) &&
    isAnalyticsIdentity(value.identity)
  );
}

/** Exact-key grouped query validation, including the nested filter identity. */
export function isAnalyticsGroupQuery(value: unknown): value is AnalyticsGroupQuery {
  if (!isRecord(value)) return false;
  if (!isRangeKey(value.range) || !isDimension(value.dimension)) return false;
  if (value.filter === undefined) {
    return hasExactKeys(value, ["range", "dimension"]);
  }
  return (
    hasExactKeys(value, ["range", "dimension", "filter"]) && isAnalyticsGroupFilter(value.filter)
  );
}

function isAnalyticsSeriesChildBucket(value: unknown): value is AnalyticsSeriesChildBucket {
  return isRecord(value) && isAnalyticsIdentity(value.identity) && isCostedTokens(value.tokens);
}

function isAnalyticsSeries(value: unknown): value is AnalyticsSeries {
  if (!isRecord(value)) return false;
  if (!isCostedTokens(value.tokens) || !isArrayOf(value.buckets, isCostedTokens)) return false;
  if (
    !isOptional(value.childBuckets, (buckets): buckets is AnalyticsSeriesChildBucket[][] =>
      isArrayOf(buckets, (row) => isArrayOf(row, isAnalyticsSeriesChildBucket)),
    )
  ) {
    return false;
  }
  if (value.kind === "entity") return isAnalyticsIdentity(value.identity);
  if (value.kind !== "other") return false;
  return isOptional(value.parentBuckets, (buckets): buckets is AnalyticsSeriesChildBucket[][] =>
    isArrayOf(buckets, (row) => isArrayOf(row, isAnalyticsSeriesChildBucket)),
  );
}

function isAnalyticsGroupRow(value: unknown): value is AnalyticsGroupRow {
  return (
    isRecord(value) &&
    isAnalyticsIdentity(value.identity) &&
    isCostedTokens(value.tokens) &&
    isFiniteNumber(value.sessionCount) &&
    isFiniteNumber(value.stepCount) &&
    isArrayOf(value.children, isAnalyticsGroupRow)
  );
}

function isAnalyticsTemporalBreakdown(value: unknown): value is AnalyticsTemporalBreakdown {
  return (
    isRecord(value) &&
    isArrayOf(
      value.rows,
      (row) =>
        isRecord(row) &&
        isAnalyticsIdentity(row.identity) &&
        isCostedTokens(row.peak) &&
        isCostedTokens(row.offpeak),
    )
  );
}

export function isAnalyticsRefreshStatus(value: unknown): value is AnalyticsRefreshStatus {
  return isRecord(value) && ["idle", "running", "done", "failed"].includes(value.state as string);
}

export function isAnalyticsGroupSnapshot(value: unknown): value is AnalyticsGroupSnapshot {
  return (
    isRecord(value) &&
    isDimension(value.dimension) &&
    isRangeKey(value.range) &&
    isRangeWindow(value.window) &&
    isBucketUnit(value.bucketUnit) &&
    isText(value.timeZone) &&
    isOptional(value.utcOffsets, isUtcOffsetSpans) &&
    isOptional(value.filter, isAnalyticsGroupFilter) &&
    isArrayOf(
      value.buckets,
      (bucket) =>
        isRecord(bucket) && isFiniteNumber(bucket.startMs) && isFiniteNumber(bucket.endMs),
    ) &&
    isCostedTokens(value.totals) &&
    isFiniteNumber(value.sessionCount) &&
    isFiniteNumber(value.stepCount) &&
    isArrayOf(value.rows, isAnalyticsGroupRow) &&
    isArrayOf(value.series, isAnalyticsSeries) &&
    isBoolean(value.stale) &&
    isOptional(value.temporalBreakdown, isAnalyticsTemporalBreakdown)
  );
}

function isProjectRootRow(value: unknown): value is ProjectRootRow {
  return (
    isRecord(value) &&
    isText(value.sessionId) &&
    isText(value.title) &&
    isOptional(value.worktreeLabel, isText) &&
    isCostedTokens(value.tokens) &&
    isFiniteNumber(value.latestActivityAtMs)
  );
}

export function isProjectSnapshot(value: unknown): value is ProjectSnapshot {
  if (!isRecord(value) || !isRecord(value.totals)) return false;
  return (
    isText(value.projectId) &&
    isText(value.name) &&
    isRangeKey(value.range) &&
    isRangeWindow(value.window) &&
    isArrayOf(value.roots, isProjectRootRow) &&
    isCostedTokens(value.totals) &&
    isFiniteNumber(value.totals.sessionCount) &&
    isUsage(value.usage) &&
    isBoolean(value.stale)
  );
}

function isSessionBreadcrumb(value: unknown): value is SessionSnapshot["breadcrumbs"][number] {
  return (
    isRecord(value) && isText(value.sessionId) && isText(value.title) && isBoolean(value.isFocus)
  );
}

function isClaudeAgentAliasPricingProvenance(
  value: unknown,
): value is ClaudeAgentAliasPricingProvenance {
  return (
    isRecord(value) &&
    isText(value.alias) &&
    isOneOf(value.state, ["catalog", "last-confirmed", "static-fallback", "unavailable"]) &&
    isOptional(value.targetProviderId, isText) &&
    isOptional(value.targetModelId, isText) &&
    isOptional(value.targetName, isText) &&
    isOptional(value.priced, isBoolean) &&
    isOptional(value.unavailableReason, (reason): reason is "ambiguous" | "missing" =>
      isOneOf(reason, ["ambiguous", "missing"]),
    )
  );
}

function isModelIdentity(value: unknown): value is ModelIdentity {
  return (
    isRecord(value) &&
    isText(value.providerId) &&
    isText(value.modelId) &&
    isOptional(value.effort, isText) &&
    isOptional(value.pricingAlias, isClaudeAgentAliasPricingProvenance)
  );
}

function isSessionNode(value: unknown): value is SessionNode {
  return (
    isRecord(value) &&
    isText(value.sessionId) &&
    isText(value.title) &&
    isOptional(value.parentId, isText) &&
    isOptional(value.agent, isText) &&
    isFiniteNumber(value.depth) &&
    isOptional(value.worktreeLabel, isText) &&
    isArrayOf(value.childIds, isText) &&
    isCostedTokens(value.ownTokens) &&
    isCostedTokens(value.subtreeTokens) &&
    isFiniteNumber(value.stepCount) &&
    isFiniteNumber(value.subtreeNodeCount) &&
    isFiniteNumber(value.latestActivityAtMs) &&
    isArrayOf(value.models, isModelIdentity) &&
    isOptional(value.cacheUnknownSteps, isFiniteNumber)
  );
}

function isStepPoint(value: unknown): value is StepPoint {
  return (
    isRecord(value) &&
    isText(value.sessionId) &&
    isText(value.messageId) &&
    isFiniteNumber(value.atMs) &&
    isOptional(value.createdAtMs, isFiniteNumber) &&
    isFiniteNumber(value.branch) &&
    isTokenStack(value.stack) &&
    isFiniteNumber(value.contextTokens) &&
    isFiniteNumber(value.totalTokens) &&
    isOptional(value.model, isModelIdentity) &&
    isOptional(value.agent, isText) &&
    isOptional(value.cacheReadUnknown, (flag): flag is true => flag === true) &&
    isOptional(value.cacheWriteUnknown, (flag): flag is true => flag === true) &&
    isOptional(value.inputMarker, (flag): flag is true => flag === true)
  );
}

function isCompactionMarker(value: unknown): value is SessionSnapshot["compactionMarkers"][number] {
  return (
    isRecord(value) &&
    isText(value.sessionId) &&
    isFiniteNumber(value.atMs) &&
    isText(value.messageId)
  );
}

export function isSessionSnapshot(value: unknown): value is SessionSnapshot {
  if (!isRecord(value) || !isRecord(value.ownSummary)) return false;
  return (
    isText(value.focusSessionId) &&
    isText(value.timeZone) &&
    isOptional(value.utcOffsets, isUtcOffsetSpans) &&
    isText(value.projectId) &&
    isText(value.projectName) &&
    isArrayOf(value.breadcrumbs, isSessionBreadcrumb) &&
    isArrayOf(value.nodes, isSessionNode) &&
    isArrayOf(value.steps, isStepPoint) &&
    isArrayOf(value.compactionMarkers, isCompactionMarker) &&
    isOptional(value.unobservedAtMs, (list): list is number[] => isArrayOf(list, isFiniteNumber)) &&
    isCostedTokens(value.ownSummary) &&
    isFiniteNumber(value.ownSummary.stepCount) &&
    isCostedTokens(value.treeTotals) &&
    isText(value.stepSemantics)
  );
}

function isKeyMessages(value: unknown): value is { key: string; message: string }[] {
  return isArrayOf(value, (entry) => isRecord(entry) && isText(entry.key) && isText(entry.message));
}

function isSettingsIssue(value: unknown): value is SettingsSnapshot["issues"][number] {
  return isRecord(value) && isText(value.label) && isText(value.key) && isText(value.message);
}

function isProvenance(value: unknown): value is SettingsSnapshot["provenance"] {
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    (entry) => isRecord(entry) && isOneOf(entry.scope, PROVENANCE_SCOPES),
  );
}

function isStringMap(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => isText(entry));
}

function isJsonMap(value: unknown): value is Record<string, JsonValue> {
  return isRecord(value) && Object.values(value).every((entry) => isJsonValue(entry));
}

export function isSettingsSnapshot(value: unknown): value is SettingsSnapshot {
  if (!isRecord(value) || !isRecord(value.dashboard) || !isRecord(value.visibility)) {
    return false;
  }
  if (!isRecord(value.import) || !isArrayOf(value.issues, isSettingsIssue)) return false;
  return (
    isText(value.revision) &&
    isText(value.pathLabel) &&
    isJsonMap(value.values) &&
    isStringMap(value.sources) &&
    isOptional(value.provenance, isProvenance) &&
    isArrayOf(value.writable, isText) &&
    isFiniteNumber(value.dashboard.port) &&
    isText(value.dashboard.url) &&
    isArrayOf(value.visibility.hiddenCards, isText) &&
    isArrayOf(value.visibility.hiddenRows, isText) &&
    isBoolean(value.import.available) &&
    isOptional(value.import.from, isText) &&
    isOptional(value.import.keyCount, isFiniteNumber) &&
    isKeyMessages(value.import.issues)
  );
}

export function isSettingsWriteResult(value: unknown): value is SettingsWriteResult {
  return (
    isRecord(value) &&
    isText(value.revision) &&
    isJsonMap(value.applied) &&
    isKeyMessages(value.warnings)
  );
}

export function isImportPreview(value: unknown): value is ImportPreview {
  return (
    isRecord(value) &&
    isText(value.from) &&
    isArrayOf(
      value.keys,
      (entry) => isRecord(entry) && isText(entry.key) && isJsonValue(entry.value),
    ) &&
    isKeyMessages(value.issues) &&
    isText(value.expectedRevision)
  );
}

/** Counts only: a deleted import is never described by an id, path or row. */
export function isDeleteImportedHistoryResult(
  value: unknown,
): value is DeleteImportedHistoryResult {
  return (
    isRecord(value) &&
    isIntegerBetween(value.invocations, 0, Number.MAX_SAFE_INTEGER) &&
    isIntegerBetween(value.rateLimitSeries, 0, Number.MAX_SAFE_INTEGER) &&
    Object.keys(value).length === 2
  );
}
