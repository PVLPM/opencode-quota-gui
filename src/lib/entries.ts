import { createHash } from "node:crypto";

import type { BankedResetAvailability } from "../contracts/openai-quota.js";
import type {
  ProviderFailureCategory,
  QuotaAttemptOutcome,
} from "../contracts/provider-failure.js";
import type { UsageResetPrecision } from "../contracts/usage.js";
import type { QuotaProviderDefinition } from "./quota-providers.js";
import type { QuotaTelemetryToken } from "./quota-telemetry.js";
import type { ResolvedAuthIdentity } from "./resolved-auth-identity.js";
import type { RuntimeProviderIdResolver } from "./runtime-provider-ids.js";
import type { CursorQuotaPlan, OpenCodeGoWindowKey } from "./types.js";

/**
 * Stable server-only identity key for an account discriminator that is not a
 * unique connection id (for example an email-based source). Deterministic
 * sha256 hex; the raw discriminator never leaves this call and never reaches
 * the browser, logs, exports, or HTTP payloads.
 */
export function deriveStableAccountIdentityKey(discriminator: string): string {
  return createHash("sha256").update(discriminator.trim().toLowerCase()).digest("hex");
}

/**
 * Normalized quota output model.
 *
 * Providers should map their internal quota shapes into these types so that
 * formatting and toast display stays universal across providers.
 */

export type AccountingResultType =
  | "quota"
  | "rate_limit"
  | "usage"
  | "spend"
  | "budget"
  | "balance"
  | "status";

export type AccountingAcquisitionMethod =
  | "remote_api"
  | "dashboard_scrape"
  | "local_cli"
  | "local_runtime_accounting"
  | "local_estimation";

export type AccountingOwnership = "maintained" | "user_configured";

export type AccountingAuthority = "provider_reported" | "locally_derived";

export type AccountingProminence = "primary" | "supplementary";

export type AccountingWindow =
  | "rpm"
  | "hour"
  | "five_hour"
  | "day"
  | "week"
  | "month"
  | "year"
  | "mcp"
  | "code_review";

export type AccountingComponent =
  | "current_balance"
  | "total_balance"
  | "cash_balance"
  | "gift_balance"
  | "granted_balance"
  | "topped_up_balance"
  | "remaining_credits"
  | "auto_reload"
  | "auto_reload_amount"
  | "auto_reload_trigger";

export type AccountingMetric =
  | { kind: "aggregate" }
  | { kind: "window"; window: AccountingWindow }
  | { kind: "component"; component: AccountingComponent }
  | { kind: "named"; name: string };

export interface AccountingSemantic {
  metric: AccountingMetric;
  prominence: AccountingProminence;
}

export type AccountingCountUnit =
  | "request"
  | "token"
  | "credit"
  | "message"
  | "interaction"
  | "unit";

export type AccountingUnit =
  | { kind: "currency"; code: string }
  | { kind: "count"; unit: AccountingCountUnit }
  | { kind: "custom"; symbol: string };

export interface AccountingQuantity {
  decimal: string;
  unit: AccountingUnit;
}

export type AccountingFactAuthority = AccountingAuthority | "user_configured";

export interface AccountingBasisFact {
  quantity: AccountingQuantity;
  authority: AccountingFactAuthority;
}

export interface AccountingPercentageBasis {
  used?: AccountingBasisFact;
  limit?: AccountingBasisFact;
  remaining?: AccountingBasisFact;
}

export interface AccountingMetadata {
  /** What the row represents, independent of its percent/value render shape. */
  resultType: AccountingResultType;
  /** How the accounting value was acquired. */
  acquisitionMethod: AccountingAcquisitionMethod;
  /** Whether opencode-quota-gui or the user owns the source definition. */
  ownership: AccountingOwnership;
  /** Whether the value came from the provider or was derived locally. */
  authority: AccountingAuthority;
  /** Stable configured source identity when one aggregate provider owns multiple sources. */
  sourceId?: string;
  /** Source observation time only; never application fetch or cache time. */
  observedAtIso?: string;
}

export interface FixedWindowProjectionEvidence {
  kind: "fixed_window";
  startedAtIso: string;
  observedAtIso: string;
  endsAtIso: string;
  fullReset: true;
}

export type QuotaRunwayProjection =
  | { kind: "before_reset"; projectedAtIso: string }
  | {
      kind: "lasts_past_reset";
      /**
       * Projected remaining percent at the reset, 0..100: the same average burn
       * that would have exhausted the window, carried to the end of it.
       */
      projectedRemainingPercent: number;
    };

export interface GroupedQuotaEntryMeta {
  /** Required provider-neutral accounting semantics for this row. */
  accounting: AccountingMetadata;
  /** Optional provider/account group header for grouped toast and /quota output. */
  group?: string;
  /** Optional row label inside the group, e.g. "5h:" or "Usage:". */
  label?: string;
  /** Optional GUI help text for the row label; not a label and never rendered as one. */
  info?: string;
  /** Optional legacy label for verbose command output when it differs from resultType. */
  metricLabel?: string;
  /** Complete provider-neutral row semantics. Rich providers require this on every row. */
  semantic?: AccountingSemantic;
  /**
   * Optional stable row key for rows without a typed `semantic`. Never a
   * display label or an ordinal, so a label rename cannot change a row id.
   */
  rowKey?: string;
  /** Optional compact right-hand summary for legacy and configured providers only. */
  right?: string;
  /** Optional stable row priority within a group; lower values render first. */
  sortPriority?: number;
}

type SemanticGroupedQuotaEntryMeta = Omit<GroupedQuotaEntryMeta, "semantic"> & {
  semantic: AccountingSemantic;
};

export type QuotaPercentEntry = GroupedQuotaEntryMeta & {
  /** The optional discriminant preserves the existing percent-entry shape. */
  kind?: "percent";
  name: string;
  /** Remaining quota as a percentage (may be below 0 when over quota). */
  percentRemaining: number;
  /** Optional typed operands. Renderers never derive a percentage from these facts. */
  basis?: AccountingPercentageBasis;
  /**
   * Presentation opt-in: the row's `basis` renders as detail lines inside the
   * row's value-badge tooltip instead of standalone rows under it, so a budget
   * card keeps its used/limit/remaining amounts one hover away without growing.
   * Providers that omit it keep the standalone detail-row rendering.
   */
  basisInBadge?: true;
  resetTimeIso?: string;
  /**
   * Internal provider evidence, never rendered: whether `resetTimeIso` is a
   * provider timestamp (`exact`) or a local now+offset derivation (`estimated`).
   * Absent means unknown and is treated as exact for backward compatibility.
   */
  resetPrecision?: UsageResetPrecision;
  /** Internal provider evidence for fixed-window exhaustion projection. */
  fixedWindow?: FixedWindowProjectionEvidence;
  /** Presentation-only projection. Provider caches must never persist this field. */
  runway?: QuotaRunwayProjection;
};

export type QuotaValueEntry = GroupedQuotaEntryMeta & {
  /** Legacy formatted text value. */
  kind: "value";
  name: string;
  value: string;
  resetTimeIso?: string;
  /** Additive OpenAI banked-reset availability; never provider ids/secrets. */
  bankedResets?: BankedResetAvailability;
};

export type QuotaQuantityEntry = SemanticGroupedQuotaEntryMeta & {
  kind: "quantity";
  name: string;
  quantity: AccountingQuantity;
  resetTimeIso?: string;
};

export type QuotaBooleanEntry = SemanticGroupedQuotaEntryMeta & {
  kind: "boolean";
  name: string;
  value: boolean;
  resetTimeIso?: string;
};

export type QuotaToastEntry =
  | QuotaPercentEntry
  | QuotaValueEntry
  | QuotaQuantityEntry
  | QuotaBooleanEntry;

export function isValueEntry(e: QuotaToastEntry): e is QuotaValueEntry {
  return e.kind === "value";
}

export function isQuantityEntry(e: QuotaToastEntry): e is QuotaQuantityEntry {
  return e.kind === "quantity";
}

export function isBooleanEntry(e: QuotaToastEntry): e is QuotaBooleanEntry {
  return e.kind === "boolean";
}

export function isPercentEntry(e: QuotaToastEntry): e is QuotaPercentEntry {
  return e.kind === undefined || e.kind === "percent";
}

export function cloneAccountingUnit(unit: AccountingUnit): AccountingUnit {
  return { ...unit };
}

export function cloneAccountingQuantity(quantity: AccountingQuantity): AccountingQuantity {
  return { decimal: quantity.decimal, unit: cloneAccountingUnit(quantity.unit) };
}

export function cloneAccountingSemantic(semantic: AccountingSemantic): AccountingSemantic {
  return { metric: { ...semantic.metric }, prominence: semantic.prominence };
}

/** The one typed-window semantic builder every provider window mapping must use. */
export function windowSemantic(
  window: AccountingWindow,
  prominence: AccountingProminence = "primary",
): AccountingSemantic {
  return { metric: { kind: "window", window }, prominence };
}

export function cloneAccountingBasisFact(fact: AccountingBasisFact): AccountingBasisFact {
  return { quantity: cloneAccountingQuantity(fact.quantity), authority: fact.authority };
}

export function cloneAccountingPercentageBasis(
  basis: AccountingPercentageBasis,
): AccountingPercentageBasis {
  return {
    ...(basis.used ? { used: cloneAccountingBasisFact(basis.used) } : {}),
    ...(basis.limit ? { limit: cloneAccountingBasisFact(basis.limit) } : {}),
    ...(basis.remaining ? { remaining: cloneAccountingBasisFact(basis.remaining) } : {}),
  };
}

export function cloneBankedResetAvailability(
  bankedResets: BankedResetAvailability,
): BankedResetAvailability {
  return {
    availableCount: bankedResets.availableCount,
    credits: bankedResets.credits.map((credit) => ({
      ...(credit.title !== undefined ? { title: credit.title } : {}),
      ...(credit.expiresAtIso !== undefined ? { expiresAtIso: credit.expiresAtIso } : {}),
    })),
  };
}

export function cloneQuotaToastEntry(entry: QuotaToastEntry): QuotaToastEntry {
  return {
    ...entry,
    accounting: { ...entry.accounting },
    ...(entry.semantic ? { semantic: cloneAccountingSemantic(entry.semantic) } : {}),
    ...(isPercentEntry(entry) && entry.basis
      ? { basis: cloneAccountingPercentageBasis(entry.basis) }
      : {}),
    ...(isPercentEntry(entry) && entry.fixedWindow
      ? { fixedWindow: { ...entry.fixedWindow } }
      : {}),
    ...(isPercentEntry(entry) && entry.runway ? { runway: { ...entry.runway } } : {}),
    ...(isQuantityEntry(entry) ? { quantity: cloneAccountingQuantity(entry.quantity) } : {}),
    ...(isValueEntry(entry) && entry.bankedResets
      ? { bankedResets: cloneBankedResetAvailability(entry.bankedResets) }
      : {}),
  };
}

export interface QuotaToastError {
  /** Deadline observed in an upstream Retry-After response. */
  retryAtMs?: number;
  /**
   * HTTP status of the failed provider response, as a bare number, when a
   * response was received. Absent when none did (timeout, network error,
   * cooldown skip). Never carries response text.
   */
  httpStatus?: number;
  /**
   * Outcome of the attempt that produced this error. A `cooldown` skip made no
   * request, so it is not a failure observation. Absence means unknown.
   */
  attemptOutcome?: QuotaAttemptOutcome;
  /** Short label that will be rendered as "label: message". */
  label: string;
  message: string;
  /** Whether a later refresh may succeed without user action. */
  retryable?: boolean;
  /** Source-assigned safe category; absence means unknown and consumers fail closed. */
  failureCategory?: ProviderFailureCategory;
  /** Intentional diagnostics remain verbose but do not count as compact-status issues. */
  kind?: "intentional-filter";
  /**
   * Stable account source id when the failure is known to belong to one
   * discovered account (`CredentialRow.id` for multi-account loops). Absent
   * means a provider-level error; no account association is invented.
   */
  sourceId?: string;
}

/** Per-model token summary for current session (toast display). */
export interface SessionTokenModel {
  modelID: string;
  input: number;
  cachedInput?: number;
  totalInput?: number;
  output: number;
}

/** Session tokens data for toast display. */
export interface SessionTokensData {
  models: SessionTokenModel[];
  totalInput: number;
  totalCachedInput?: number;
  totalCombinedInput?: number;
  totalOutput: number;
}

export interface QuotaProviderStatusDetail {
  readonly key: string;
  readonly value: string;
}

export interface QuotaProviderPresentation {
  singleWindowDisplayName?: string;
  singleWindowShowRight?: boolean;
  /**
   * A family label that display projections should replace with a generic
   * quota label. Raw provider entries remain unchanged.
   */
  redundantQuotaFamily?: string;
  /**
   * When set to "preserve", the provider's entries are kept individually
   * (one per window) even in single-window format styles.
   */
  classicStrategy?: "preserve";
}

export interface QuotaProviderDiagnostic {
  sourceId: string;
  providerId: string;
  mode: QuotaProviderDefinition["mode"];
  format?: Extract<QuotaProviderDefinition, { mode: "remote-api" }>["format"];
  /** Null means the source covers every model for providerId. */
  modelIds: string[] | null;
  /** Explicit environment-variable name only; never its value. */
  apiKeyEnv: string | null;
  selected: true;
  attempted: boolean;
  credentialSource:
    | "explicit_env"
    | "global_opencode_json"
    | "global_opencode_jsonc"
    | "opencode_db"
    | null;
  outcome:
    | "missing_credential"
    | "success"
    | "http_error"
    | "redirect_error"
    | "timeout"
    | "body_too_large"
    | "invalid_content_type"
    | "invalid_json"
    | "invalid_response"
    | "network_error"
    | "local_state_error";
  httpStatus?: number;
  entryCount: number;
  checkedPaths: string[];
  credentialDatabasePaths: string[];
  statePath?: string;
  stateHealth?: "missing" | "healthy" | "malformed" | "version_mismatch";
  stateVersion?: number | null;
  stateLastUpdatedAt?: number | null;
}

/**
 * One discovered provider account (additive, optional). Multi-account loops
 * emit one descriptor per stored login, including zero-entry and failed
 * accounts, so the dashboard can keep them visible. `sourceId` is the stable
 * OpenCode connection id (`CredentialRow.id`) for those loops; `identityKey`
 * defaults to `sourceId` and is supplied only where the source id is not
 * unique/stable (never a raw address).
 */
export interface QuotaProviderAccount {
  sourceId: string;
  identityKey?: string;
  /** Existing display label (e.g. `formatCredentialDisplayNames`); never an identity. */
  label?: string;
  /** Optional display-only plan; kept separate from the account label and identity. */
  planLabel?: string;
  /**
   * Display-only origin of the credential (the saved connection's own alias,
   * else its source name). Settings uses it to tell two of the user's own
   * connections apart; it is never a card title and never an identity.
   */
  sourceLabel?: string;
  /** Whether OpenCode marks this login as the active one. */
  active?: boolean;
  /**
   * Additive presentation hint: the `sourceId` of the account whose card
   * represents this one on every list, when the provider proves both credentials
   * bill one account (Mistral: one organization, one set of budgets). The card,
   * its rows, its id and its history stay this account's own; only display
   * surfaces hide it while the hint stands, and a later cycle that reports a
   * different identity drops it.
   */
  duplicateOfSourceId?: string;
}

export interface QuotaProviderResult {
  /** True when provider had enough configuration to attempt a query. */
  attempted: boolean;
  entries: QuotaToastEntry[];
  errors: QuotaToastError[];
  /** Additive discovered-account descriptors; absent when no account identity exists. */
  accounts?: readonly QuotaProviderAccount[];
  /**
   * Optional display-only plan for a provider-scope result with no discovered accounts (the Claude CLI
   * login shown alone). Never an identity input and never set beside OpenCode account descriptors.
   */
  planLabel?: string;
  /** Internal provider diagnostics; not projected into normal presentation/export surfaces. */
  diagnostics?: QuotaProviderDiagnostic[];
  /**
   * Safe, single-line provider details from this fetch attempt. Diagnostic consumers
   * may reuse them, but must not refetch when details are absent.
   */
  statusDetails?: readonly QuotaProviderStatusDetail[];
  /** Safe provider-owned facts preserved in cache and JSON exports, never human presentation. */
  rawDetails?: readonly QuotaProviderStatusDetail[];
  presentation?: QuotaProviderPresentation;
}

export interface QuotaProviderMatchContext {
  enabledProviders: string[] | "auto";
  quotaProviders?: QuotaProviderDefinition[];
  currentProviderID?: string;
}

/** Marks a single provider operation as an explicit freshness request. */
export const QUOTA_FORCE_REFRESH = Symbol("quota-force-refresh");

export interface QuotaProviderContext {
  /** Ephemeral memoization shared only within one quota refresh operation. */
  operationCache?: Map<symbol, unknown>;
  client: {
    integration?: {
      list: () => Promise<{
        data: Array<{ id: string; connections: Array<{ type: string; method?: string }> }>;
      }>;
    };
    config: {
      providers: () => Promise<{ data?: { providers: Array<{ id: string }> } }>;
      get: () => Promise<{ data?: { model?: string } }>;
    };
  };
  resolveRuntimeProviderIds: RuntimeProviderIdResolver;
  /**
   * Dashboard-only optional expansion: whether OpenAI reset-detail rows are
   * visible for one account. CLI/TUI callers omit it, so no detail request is
   * made by default.
   */
  openaiResetDetailsVisible?: (sourceId?: string) => boolean;
  /**
   * The project folder quota is computed for: the git root of the OpenCode location, or the
   * location itself. The terminal command computes quota for the home folder.
   */
  workspaceRoot: string;
  config: {
    anthropicBinaryPath?: string;
    /** Minimum spacing between Claude Agent usage requests, shared by processes. */
    claudeAgentPollIntervalMs?: number;
    cursorPlan: CursorQuotaPlan;
    cursorIncludedApiUsd?: number;
    cursorBillingCycleStartDay?: number;
    opencodeGoWindows?: OpenCodeGoWindowKey[];
    opencodeMonthlyLimit?: number;
    requestTimeoutMs?: number;
    /** Provider-result cache TTL used by aggregate remote definitions. */
    providerCacheTtlMs?: number;
    /** True when requestTimeoutMs came from user config rather than DEFAULT_CONFIG. */
    requestTimeoutMsConfigured?: boolean;
    onlyCurrentModel?: boolean;
    currentModel?: string;
    currentProviderID?: string;
    enabledProviders: string[] | "auto";
    quotaProviders?: QuotaProviderDefinition[];
    telemetryToken?: QuotaTelemetryToken;
  };
}

export interface QuotaProviderCacheContext {
  runtimeEligibleQuotaProviders?: readonly QuotaProviderDefinition[];
}

export type QuotaProviderCachePolicy =
  | { kind: "account-neutral" }
  | { kind: "uncached" }
  | {
      kind: "resolved-auth";
      revalidateWithCycleCache?: true;
      resolveIdentity: (
        ctx: QuotaProviderContext,
        cacheContext: QuotaProviderCacheContext,
      ) => Promise<ResolvedAuthIdentity | null>;
    };

export interface QuotaProvider {
  /** Stable id used by config.enabledProviders */
  id: string;

  /** Best-effort availability check (no network if possible) */
  isAvailable: (ctx: QuotaProviderContext) => Promise<boolean>;

  /**
   * Optional dashboard-only discovery probe (no network/OAuth refresh): true
   * when at least one stored login exists for this provider even if none can
   * currently resolve. `collectQuotaDashboardProviderResults` consults it only
   * after `isAvailable` returned false, so known-failed logins stay visible as
   * cards; legacy TUI availability and collections never call it.
   */
  isDiscovered?: (ctx: QuotaProviderContext) => Promise<boolean>;

  /** Fetch and normalize quota for this provider. */
  fetch: (
    ctx: QuotaProviderContext,
    cacheContext?: QuotaProviderCacheContext,
  ) => Promise<QuotaProviderResult>;

  /**
   * Shared-cache safety policy. Canonical runtime providers are classified in
   * the registry. Missing policy fails closed as uncached; account-neutral
   * caching must be explicit.
   */
  cachePolicy?: QuotaProviderCachePolicy;

  /** Optional provider match for onlyCurrentModel filtering */
  matchesCurrentModel?: (model: string, context?: QuotaProviderMatchContext) => boolean;
}
