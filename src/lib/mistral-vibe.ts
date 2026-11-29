/**
 * Mistral Vibe subscription billing reads.
 *
 * Three documented platform endpoints describe one Mistral credential:
 *
 * - `GET /v1/billing/budget` reports the Vibe budget (the subscription
 *   allowance) and the Studio API budget when the platform reports a limit for
 *   it;
 * - `GET /v1/billing/subscription` reports the plan label and PAYG flags;
 * - `GET /v1/whoami` reports the identity behind the credential: the
 *   organization it bills and, when one is selected, the billing customer.
 *
 * When `/v1/whoami` proves no identity (a Vibe key can be refused there), the
 * console read the official Vibe CLI makes with an API key,
 * `GET https://console.mistral.ai/api/vibe/whoami`, is asked instead. Its
 * `WhoAmIResult` carries `customer_id`, the same billing customer; it carries
 * no organization id, and only `customer_id` is read from it.
 *
 * A budget object carries `usage_percentage`, `initial_budget`, `currency`,
 * `reset_at` and `payg_enabled`. It carries no absolute used value and no period
 * start, so `used` is derived locally from the two reported facts.
 *
 * Neither budget payload carries an account, organization or billing id, so a
 * budget response alone cannot tell two keys of one subscription apart. The
 * identity read exists only for that question and is asked only when the caller
 * has more than one credential to compare. It is read for ids alone: no name,
 * e-mail, principal or plan field is parsed, returned or logged.
 *
 * This module performs no caching and starts no timer; the provider registry
 * collector owns the cadence. It never logs, returns or embeds the credential in
 * an error.
 */
import type { ProviderFailureCategory } from "../contracts/provider-failure.js";
import { providerFailureCategoryForHttpStatus } from "../contracts/provider-failure.js";
import { fetchWithTimeout, RequestTimeoutError } from "./http.js";

export const MISTRAL_VIBE_API_BASE_URL = "https://api.mistral.ai";
export const MISTRAL_VIBE_BUDGET_URL = `${MISTRAL_VIBE_API_BASE_URL}/v1/billing/budget`;
export const MISTRAL_VIBE_SUBSCRIPTION_URL = `${MISTRAL_VIBE_API_BASE_URL}/v1/billing/subscription`;
/** Documented principal-agnostic identity read; ids only, never a profile. */
export const MISTRAL_VIBE_IDENTITY_URL = `${MISTRAL_VIBE_API_BASE_URL}/v1/whoami`;
/**
 * The account read the official Vibe CLI (`vibe/setup/auth/whoami.py`) makes
 * with an API key. Used only as the identity fallback, for `customer_id` alone.
 */
export const MISTRAL_VIBE_CONSOLE_IDENTITY_URL = "https://console.mistral.ai/api/vibe/whoami";

/**
 * The official Vibe CLI allows 3 seconds for these billing reads; a longer
 * default would only delay the quota cycle when the platform is unreachable.
 */
export const MISTRAL_VIBE_REQUEST_TIMEOUT_MS = 3_000;

/** Highest accepted plan label length, so an unexpected body cannot flood a card. */
const PLAN_LABEL_MAX_LENGTH = 32;

/**
 * Longest value that can still be one credential. A real platform key is far
 * shorter; the bound only stops an arbitrary blob from becoming a header.
 */
const API_KEY_MAX_LENGTH = 512;

/** A redirect off the documented endpoint is refused, never followed. */
const REDIRECT_ERROR_RE = /redirect/iu;

const USER_AGENT = "opencode-quota-gui/1.0";

/** Credential kinds for the exact 401 reply. */
export const MISTRAL_VIBE_UNAUTHORIZED_MESSAGE =
  "Mistral rejected this credential (HTTP 401). Update MISTRAL_API_KEY.";

export const MISTRAL_VIBE_INVALID_KEY_MESSAGE =
  "Mistral API key format is invalid: a key is printable ASCII with no spaces or control characters.";

/**
 * Fixed transport messages.
 *
 * An exception message is never forwarded: Node's header validation quotes the
 * rejected header value, and a transport error can quote the request URL or an
 * account detail. Each failure class maps to one stable message instead.
 */
export const MISTRAL_VIBE_TIMEOUT_MESSAGE = "Mistral request timed out.";
export const MISTRAL_VIBE_NETWORK_ERROR_MESSAGE = "Mistral request failed (network error).";
export const MISTRAL_VIBE_INVALID_RESPONSE_MESSAGE = "Mistral returned an invalid response.";
export const MISTRAL_VIBE_REDIRECT_MESSAGE =
  "Mistral billing endpoint redirected; the request was not followed.";

/**
 * The platform's exact authorization error: reading organisation inference
 * usage requires the `see_org_inference_usage` permission, which a personal
 * credential does not have by default.
 */
export const MISTRAL_VIBE_FORBIDDEN_MESSAGE =
  "Mistral denied access to this account usage (HTTP 403): the credential is missing the see_org_inference_usage permission.";

export const MISTRAL_VIBE_BILLING_UNAVAILABLE_MESSAGE =
  "Mistral has no billing API for this platform or account (HTTP 404).";

/** Plan names the platform reports, mapped to the label users see. */
const PLAN_LABELS: Readonly<Record<string, string>> = {
  FREE: "Free",
  INDIVIDUAL: "Pro",
  EDU: "Edu",
  TEAM: "Team",
};

/** One parsed budget object: the reported facts only. */
export interface MistralVibeBudget {
  /** Reported usage as a percentage of the budget. */
  usagePercentage: number;
  /** Reported allowance for the period. */
  initialBudget: number;
  /** Reported ISO 4217 code, or null when the platform reports none. */
  currency: string | null;
  /** Reported period reset (`reset_at`), when it is a valid timestamp. */
  resetTimeIso?: string;
  paygEnabled: boolean;
}

export interface MistralVibeSubscription {
  /** Display plan label ("Pro" for INDIVIDUAL); never an identity input. */
  planLabel?: string;
  /** Raw plan name as reported, kept only for safe diagnostics. */
  planName?: string;
  paygEnabled: boolean;
  vibePaygEnabled: boolean;
  enterprise: boolean;
}

/**
 * The billing identity behind one credential, as documented by
 * `GET /v1/whoami`.
 *
 * `organizationId` is the organization that owns the plan and the budgets;
 * `customerId` is the documented billing customer, which is explicitly *not*
 * the organization id. Both are opaque platform ids, so they are compared for
 * equality and never displayed, formatted or used as a label. A credential that
 * reports neither has no proven billing identity and is never grouped.
 */
export interface MistralVibeAccountIdentity {
  organizationId?: string;
  customerId?: string;
}

export type MistralVibeQuotaResult =
  | {
      success: true;
      /** Source observation time; every row of this account uses it. */
      observedAtIso: string;
      /** The subscription allowance. Absent when the platform reports none. */
      vibeBudget?: MistralVibeBudget;
      /**
       * The Studio API budget. Absent when the platform reports no limit and the
       * account has no pay-as-you-go billing.
       */
      apiBudget?: MistralVibeBudget;
      subscription?: MistralVibeSubscription;
      /**
       * Billing identity from this cycle's identity read. Absent when the read
       * was not requested, failed or reported no id.
       */
      identity?: MistralVibeAccountIdentity;
    }
  | {
      success: false;
      error: string;
      failureCategory?: ProviderFailureCategory;
      httpStatus?: number;
    };

type JsonResponse =
  | { ok: true; body: unknown }
  | { ok: false; status: number }
  | { ok: false; invalidJson: true; status: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Whether this value can be sent as the bearer credential.
 *
 * Only printable, non-whitespace ASCII of a sane length is accepted. A value with
 * a newline or control character is rejected by Node's header validation, whose
 * error quotes the rejected value, so an unusable key is refused before the
 * `Authorization` header is built and before any request exists.
 */
export function isWellFormedMistralVibeApiKey(apiKey: string): boolean {
  return apiKey.length <= API_KEY_MAX_LENGTH && /^[\x21-\x7e]+$/u.test(apiKey);
}

/** Normalize a reported timestamp to ISO-8601, or drop it when it is unparsable. */
function isoOrUndefined(value: unknown): string | undefined {
  const raw = nonEmptyString(value);
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/**
 * Read one budget object. `currency` may legitimately be null; `null` is kept as
 * a fact instead of defaulting to a currency the platform did not report.
 */
export function parseMistralVibeBudget(payload: unknown): MistralVibeBudget | undefined {
  if (!isRecord(payload)) return undefined;
  const usagePercentage = finiteNumber(payload.usage_percentage);
  const initialBudget = finiteNumber(payload.initial_budget);
  if (usagePercentage === undefined || initialBudget === undefined) return undefined;

  const currency = nonEmptyString(payload.currency);
  const resetTimeIso = isoOrUndefined(payload.reset_at);
  return {
    usagePercentage,
    initialBudget,
    currency: currency ?? null,
    ...(resetTimeIso ? { resetTimeIso } : {}),
    paygEnabled: payload.payg_enabled === true,
  };
}

export function parseMistralVibeSubscription(
  payload: unknown,
): MistralVibeSubscription | undefined {
  if (!isRecord(payload)) return undefined;
  const planName = nonEmptyString(payload.plan_name);
  const planLabel = planName ? PLAN_LABELS[planName] : undefined;
  return {
    ...(planLabel ? { planLabel } : {}),
    ...(planName ? { planName: planName.slice(0, PLAN_LABEL_MAX_LENGTH) } : {}),
    paygEnabled: payload.payg_enabled === true,
    vibePaygEnabled: payload.vibe_payg_enabled === true,
    enterprise: payload.enterprise === true,
  };
}

/**
 * One opaque platform id, or nothing.
 *
 * The documented ids are UUIDs; the bound only stops an unexpected body from
 * becoming an unbounded comparison key. A value with whitespace or a control
 * character is refused rather than trimmed, because a malformed id would
 * otherwise be compared as if it were a proven one.
 */
function identityIdOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && /^[\x21-\x7e]{1,64}$/u.test(value) ? value : undefined;
}

/**
 * Read the billing customer out of the console `GET /api/vibe/whoami`.
 *
 * Only `customer_id` is read. The payload also reports plan and tenant fields,
 * but no organization id, so this can only ever prove a billing customer.
 */
export function parseMistralVibeConsoleIdentity(
  payload: unknown,
): MistralVibeAccountIdentity | undefined {
  if (!isRecord(payload)) return undefined;
  const customerId = identityIdOrUndefined(payload.customer_id);
  return customerId ? { customerId } : undefined;
}

/**
 * Read the billing identity out of `GET /v1/whoami`.
 *
 * Only the two documented id fields are read: `organization.id` (the
 * organization that owns the plan and the budgets) and `customer_id` (the
 * billing customer, which the platform documents as a different identifier).
 * Names, e-mails, principals, tiers and workspaces are deliberately not parsed,
 * so no profile field can reach a card, an error, a status detail or a log.
 *
 * `undefined` means "no proven identity": the caller must then treat the
 * credential as its own account rather than guess.
 */
export function parseMistralVibeAccountIdentity(
  payload: unknown,
): MistralVibeAccountIdentity | undefined {
  if (!isRecord(payload)) return undefined;
  const organization = isRecord(payload.organization) ? payload.organization : undefined;
  const organizationId = identityIdOrUndefined(organization?.id);
  const customerId = identityIdOrUndefined(payload.customer_id);
  if (!organizationId && !customerId) return undefined;
  return {
    ...(organizationId ? { organizationId } : {}),
    ...(customerId ? { customerId } : {}),
  };
}

async function getJson(params: {
  url: string;
  apiKey: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<JsonResponse> {
  return await fetchWithTimeout(params.url, {
    request: {
      method: "GET",
      // The billing read has one documented destination; a redirect would send
      // the credential somewhere else, so it is an error rather than a follow.
      redirect: "error",
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
    },
    timeoutMs: params.timeoutMs,
    ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
    consume: async (response) => {
      if (!response.ok) return { ok: false as const, status: response.status };
      try {
        return { ok: true as const, body: await response.json() };
      } catch {
        return { invalidJson: true as const, ok: false as const, status: response.status };
      }
    },
  });
}

/**
 * This cycle's identity read: `/v1/whoami` first, then the console read only
 * when the first proved nothing. A failure of either is "no proven identity",
 * never an error of the account.
 */
async function readIdentity(params: {
  apiKey: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
}): Promise<MistralVibeAccountIdentity | undefined> {
  const platform = await getJson({ ...params, url: MISTRAL_VIBE_IDENTITY_URL }).catch(
    () => undefined,
  );
  const fromPlatform =
    platform?.ok === true ? parseMistralVibeAccountIdentity(platform.body) : undefined;
  if (fromPlatform) return fromPlatform;
  const consoleRead = await getJson({ ...params, url: MISTRAL_VIBE_CONSOLE_IDENTITY_URL }).catch(
    () => undefined,
  );
  return consoleRead?.ok === true ? parseMistralVibeConsoleIdentity(consoleRead.body) : undefined;
}

/** The exact user-facing failure for one rejected budget read. */
function budgetFailure(response: Exclude<JsonResponse, { ok: true }>): MistralVibeQuotaResult {
  if ("invalidJson" in response) {
    return {
      success: false,
      error: "Mistral budget response was not valid JSON.",
      failureCategory: "provider_api",
      httpStatus: response.status,
    };
  }
  if (response.status === 401) {
    return {
      success: false,
      error: MISTRAL_VIBE_UNAUTHORIZED_MESSAGE,
      failureCategory: "credentials",
      httpStatus: 401,
    };
  }
  if (response.status === 403) {
    return {
      success: false,
      error: MISTRAL_VIBE_FORBIDDEN_MESSAGE,
      failureCategory: "credentials",
      httpStatus: 403,
    };
  }
  if (response.status === 404) {
    return {
      success: false,
      error: MISTRAL_VIBE_BILLING_UNAVAILABLE_MESSAGE,
      failureCategory: "provider_api",
      httpStatus: 404,
    };
  }
  return {
    success: false,
    error: `Mistral API error ${response.status}`,
    failureCategory: providerFailureCategoryForHttpStatus(response.status),
    httpStatus: response.status,
  };
}

/**
 * The exact failure for one unusable credential value.
 *
 * `failureCategory: "credentials"` keeps it a credential problem rather than a
 * transient transport problem, so the account is not retried unchanged.
 */
function invalidKeyFailure(): MistralVibeQuotaResult {
  return {
    success: false,
    error: MISTRAL_VIBE_INVALID_KEY_MESSAGE,
    failureCategory: "credentials",
  };
}

/**
 * Classify one thrown request into a fixed transport failure.
 *
 * Nothing from the exception is forwarded: only its class selects the message.
 */
function transportFailure(error: unknown): MistralVibeQuotaResult {
  if (
    error instanceof RequestTimeoutError ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return { success: false, error: MISTRAL_VIBE_TIMEOUT_MESSAGE, failureCategory: "provider_api" };
  }
  if (error instanceof Error && REDIRECT_ERROR_RE.test(error.message)) {
    return {
      success: false,
      error: MISTRAL_VIBE_REDIRECT_MESSAGE,
      failureCategory: "provider_api",
    };
  }
  if (error instanceof SyntaxError) {
    return {
      success: false,
      error: MISTRAL_VIBE_INVALID_RESPONSE_MESSAGE,
      failureCategory: "provider_api",
    };
  }
  return {
    success: false,
    error: MISTRAL_VIBE_NETWORK_ERROR_MESSAGE,
    failureCategory: "provider_api",
  };
}

/**
 * Read the Vibe budget and plan for one credential.
 *
 * The budget read is the quota source: when it fails the account reports that
 * failure. The subscription read only adds a plan label, so its own failure
 * never hides a budget that was read successfully. The identity read exists only
 * to tell two credentials of one billing organization apart, so it is requested
 * explicitly by a caller that holds more than one credential; its failure, too,
 * never hides a successful budget.
 */
export async function queryMistralVibeQuota(params: {
  apiKey: string;
  requestTimeoutMs?: number;
  /** Ask the documented identity read; one extra request in this same cycle. */
  readAccountIdentity?: boolean;
  fetchFn?: typeof fetch;
}): Promise<MistralVibeQuotaResult> {
  if (!isWellFormedMistralVibeApiKey(params.apiKey)) return invalidKeyFailure();

  const observedAtMs = Date.now();
  const timeoutMs = params.requestTimeoutMs ?? MISTRAL_VIBE_REQUEST_TIMEOUT_MS;

  let budget: JsonResponse;
  let subscription: JsonResponse | { thrown: true };
  let accountIdentity: MistralVibeAccountIdentity | undefined;
  try {
    [budget, subscription, accountIdentity] = await Promise.all([
      getJson({ ...params, url: MISTRAL_VIBE_BUDGET_URL, timeoutMs }),
      getJson({ ...params, url: MISTRAL_VIBE_SUBSCRIPTION_URL, timeoutMs }).catch(
        () => ({ thrown: true }) as const,
      ),
      params.readAccountIdentity === true
        ? readIdentity({
            apiKey: params.apiKey,
            timeoutMs,
            ...(params.fetchFn ? { fetchFn: params.fetchFn } : {}),
          })
        : Promise.resolve(undefined),
    ]);
  } catch (error) {
    return transportFailure(error);
  }

  if (!budget.ok) return budgetFailure(budget);

  const root = isRecord(budget.body) ? budget.body : {};
  const vibeBudget = parseMistralVibeBudget(root.vibe_budget);
  const rawApiBudget = parseMistralVibeBudget(root.api_budget);
  const plan =
    subscription && "ok" in subscription && subscription.ok
      ? parseMistralVibeSubscription(subscription.body)
      : undefined;
  // The Studio API budget is a limit the account is measured against when the
  // platform reports one, and a pay-as-you-go account is measured against it even
  // at a zero limit; with neither, no empty Studio row is invented.
  const apiBudget =
    rawApiBudget !== undefined &&
    (rawApiBudget.initialBudget > 0 || rawApiBudget.paygEnabled || plan?.paygEnabled === true)
      ? rawApiBudget
      : undefined;
  return {
    success: true,
    observedAtIso: new Date(observedAtMs).toISOString(),
    ...(vibeBudget ? { vibeBudget } : {}),
    ...(apiBudget ? { apiBudget } : {}),
    ...(plan ? { subscription: plan } : {}),
    ...(accountIdentity ? { identity: accountIdentity } : {}),
  };
}
