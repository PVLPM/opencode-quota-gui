import type { ProviderFailureCategory } from "../contracts/provider-failure.js";
import { createApiKeyRetryGuard, retryAfterDeadline } from "./api-key-retry-after.js";
import { sanitizeDisplayText } from "./display-sanitize.js";
import type { FixedWindowProjectionEvidence } from "./entries.js";
import { fetchWithTimeout } from "./http.js";
import {
  consoleBaseUrl,
  consoleHeaders,
  type OpenCodeConsoleCredential,
} from "./opencode-console-auth.js";
import { buildFixedWindowEvidence } from "./quota-exhaustion-projection.js";
import type { OpenCodeGoResult, OpenCodeGoWindow, OpenCodeGoWindowKey } from "./types.js";

const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
const OPENCODE_GO_WINDOW_ORDER: OpenCodeGoWindowKey[] = ["rolling", "weekly", "monthly"];
/** Windows that reset on a fixed cycle, so an unstated start is `reset - length`. */
const OPENCODE_GO_WINDOW_LENGTH_MS: Partial<Record<OpenCodeGoWindowKey, number>> = {
  rolling: 5 * 60 * 60_000,
  weekly: 7 * 24 * 60 * 60_000,
};
const OFFSET_ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function redactToken(text: string, accessToken: string): string {
  return accessToken ? text.replaceAll(accessToken, "[redacted]") : text;
}

function sanitizeMessage(text: string, accessToken: string, maxLength = 120): string {
  const redacted = redactToken(text, accessToken);
  const sanitized = sanitizeDisplayText(redacted).replace(/\s+/g, " ").trim();
  return (sanitized || "unknown").slice(0, maxLength);
}

function errorMessage(error: unknown, accessToken: string): string {
  return sanitizeMessage(error instanceof Error ? error.message : String(error), accessToken);
}

function contractError(message: string): OpenCodeGoResult {
  return {
    success: false,
    error: `Invalid OpenCode Go API response: ${message}`,
    failureCategory: "provider_api",
  };
}

/** 401/403 resolve credentials before the endpoint contract can be read. */
function httpFailureCategory(status: number): ProviderFailureCategory {
  return status === 401 || status === 403 ? "credentials" : "provider_api";
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isValidOffsetIsoTimestamp(value: string): boolean {
  const match = OFFSET_ISO_TIMESTAMP.exec(value);
  if (!match) return false;

  const [
    ,
    yearText,
    monthText,
    dayText,
    hourText,
    minuteText,
    secondText,
    offsetHour,
    offsetMinute,
  ] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [0, 31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (daysInMonth[month] ?? 0) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    (offsetHour === undefined || Number(offsetHour) <= 23) &&
    (offsetMinute === undefined || Number(offsetMinute) <= 59)
  );
}

/** Optional provider timestamp; an unusable value is ignored, never repaired. */
function parseOptionalTimestamp(value: unknown): number | null {
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Runway evidence for one Go window. A window whose own start the provider
 * reports uses that start; otherwise only a window with a fixed length (5h,
 * 7d) can infer one from its reset. A start that does not straddle the
 * observation is rejected rather than adjusted. Monthly has no fixed length,
 * so it stays without evidence until the provider reports a start: no
 * calendar-month start is assumed.
 */
function fixedWindowEvidence(
  windowKey: OpenCodeGoWindowKey,
  resetTimeIso: string | undefined,
  startTimeMs: number | null,
  observedAtMs: number,
): FixedWindowProjectionEvidence | undefined {
  const endsAt = resetTimeIso === undefined ? Number.NaN : Date.parse(resetTimeIso);
  if (!Number.isFinite(endsAt)) return undefined;

  const durationMs =
    startTimeMs === null ? OPENCODE_GO_WINDOW_LENGTH_MS[windowKey] : endsAt - startTimeMs;
  if (durationMs === undefined) return undefined;
  return buildFixedWindowEvidence({ durationMs, resetTimeIso, observedAtMs });
}

function normalizeWindow(
  windowKey: OpenCodeGoWindowKey,
  value: unknown,
  accessToken: string,
  observedAtMs: number,
): OpenCodeGoWindow | OpenCodeGoResult {
  const window = asRecord(value);
  if (!window) {
    return contractError(`${windowKey} window is missing or malformed`);
  }

  if (window.status !== "ok" && window.status !== "rate-limited") {
    return contractError(
      `${windowKey} status is not ok: ${sanitizeMessage(String(window.status), accessToken)}`,
    );
  }

  const percent = window.percent;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    return contractError(`${windowKey} percent must be a finite number from 0 to 100`);
  }

  const resetsAt = window.resetsAt;
  if (typeof resetsAt !== "string" || !isValidOffsetIsoTimestamp(resetsAt)) {
    return contractError(`${windowKey} resetsAt must be an offset-qualified ISO timestamp`);
  }

  const resetTime = Date.parse(resetsAt);
  if (!Number.isFinite(resetTime)) {
    return contractError(`${windowKey} resetsAt must be a valid timestamp`);
  }

  const exhausted = window.status === "rate-limited";
  const resetTimeIso = new Date(resetTime).toISOString();
  // This API reports no window start, so only a fixed length can prove one.
  const fixedWindow = fixedWindowEvidence(windowKey, resetTimeIso, null, observedAtMs);
  return {
    status: window.status as "ok" | "rate-limited",
    usagePercent: exhausted ? 100 : percent,
    percentRemaining: exhausted ? 0 : 100 - percent,
    resetTimeIso,
    ...(fixedWindow ? { fixedWindow } : {}),
  };
}

function normalizeResponse(
  payload: unknown,
  accessToken: string,
  observedAtMs: number,
): OpenCodeGoResult {
  const root = asRecord(payload);
  if (!root) return contractError("root must be an object");

  const usage = asRecord(root.usage);
  if (!usage) return contractError("usage must be an object");

  const normalized = {} as Record<OpenCodeGoWindowKey, OpenCodeGoWindow>;
  for (const windowKey of OPENCODE_GO_WINDOW_ORDER) {
    const window = normalizeWindow(windowKey, usage[windowKey], accessToken, observedAtMs);
    if ("success" in window) return window;
    normalized[windowKey] = window;
  }

  return {
    success: true,
    rolling: normalized.rolling,
    weekly: normalized.weekly,
    monthly: normalized.monthly,
  };
}

function isNotSubscribedResponse(status: number, text: string): boolean {
  if (status !== 403) return false;
  try {
    const payload = asRecord(JSON.parse(text));
    const error = asRecord(payload?.error);
    return payload?.type === "error" && error?.type === "EntitlementError";
  } catch {
    return false;
  }
}

const rateLimited = (retryAtMs: number): OpenCodeGoResult => ({
  success: false,
  error: "OpenCode Go API error 429",
  retryable: true,
  failureCategory: "provider_api",
  retryAtMs,
});
const apiKeyGuard = createApiKeyRetryGuard<OpenCodeGoResult>(rateLimited);
const consoleGuard = createApiKeyRetryGuard<OpenCodeGoResult>(rateLimited);

export function queryOpenCodeGoQuota(
  accessToken: string,
  options: { requestTimeoutMs?: number } = {},
): Promise<OpenCodeGoResult> {
  return apiKeyGuard(
    accessToken,
    () => fetchOpenCodeGoQuota(accessToken, options),
    options.requestTimeoutMs,
  );
}

async function fetchOpenCodeGoQuota(
  accessToken: string,
  options: { requestTimeoutMs?: number },
): Promise<OpenCodeGoResult> {
  try {
    return await fetchWithTimeout(OPENCODE_GO_USAGE_URL, {
      request: {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      },
      timeoutMs: options.requestTimeoutMs,
      consume: async (response) => {
        if (!response.ok) {
          const retryAtMs = retryAfterDeadline(response);
          let text: string;
          try {
            text = await response.text();
          } catch (error) {
            return {
              success: false,
              error: `OpenCode Go API error ${response.status}: ${errorMessage(error, accessToken)}`,
              retryable: isRetryableHttpStatus(response.status),
              failureCategory: httpFailureCategory(response.status),
              ...(retryAtMs !== undefined ? { retryAtMs } : {}),
            };
          }
          if (isNotSubscribedResponse(response.status, text)) {
            return {
              success: false,
              error: "OpenCode Go not subscribed (403 EntitlementError)",
              notSubscribed: true,
              retryable: false,
            };
          }
          return {
            success: false,
            error: `OpenCode Go API error ${response.status}: ${sanitizeMessage(text, accessToken)}`,
            retryable: isRetryableHttpStatus(response.status),
            failureCategory: httpFailureCategory(response.status),
            ...(retryAtMs !== undefined ? { retryAtMs } : {}),
          };
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch (error) {
          return contractError(`body is not valid JSON: ${errorMessage(error, accessToken)}`);
        }
        return normalizeResponse(payload, accessToken, Date.now());
      },
    });
  } catch (error) {
    return {
      success: false,
      error: errorMessage(error, accessToken),
      retryable: true,
      failureCategory: "provider_api",
    };
  }
}

function asMicroCents(value: unknown): number | null {
  const parsed =
    typeof value === "string" ? Number(value) : typeof value === "number" ? value : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeConsoleMeter(
  windowKey: OpenCodeGoWindowKey,
  meter: Record<string, unknown>,
  observedAtMs: number,
): OpenCodeGoWindow | OpenCodeGoResult {
  const limit = asMicroCents(meter.limitMicroCents);
  const used = asMicroCents(meter.usedMicroCents);
  if (limit === null || used === null || limit < 0 || used < 0) {
    return contractError(`console ${windowKey} meter microcents are invalid`);
  }

  const percent =
    limit === 0
      ? used > 0
        ? 100
        : 0
      : Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
  // Each meter owns its reset time. `access.endsAt` is the subscription end,
  // not a window reset, so it is never used as a fallback. A meter may have no
  // own reset at all; an explicit value must still be a valid timestamp.
  const resetsAt = meter.resetsAt;
  let resetTimeIso: string | undefined;
  if (resetsAt !== undefined && resetsAt !== null) {
    if (typeof resetsAt !== "string" || !resetsAt || !Number.isFinite(Date.parse(resetsAt))) {
      return contractError(`console ${windowKey} resetsAt is missing or invalid`);
    }
    resetTimeIso = new Date(Date.parse(resetsAt)).toISOString();
  }
  // A meter's own start proves its window; a fixed length covers the rest.
  // `access.startsAt` is subscription scope, not this window's, so it is never
  // substituted here.
  const fixedWindow = fixedWindowEvidence(
    windowKey,
    resetTimeIso,
    parseOptionalTimestamp(meter.startsAt),
    observedAtMs,
  );

  return {
    status: percent >= 100 ? "rate-limited" : "ok",
    usagePercent: percent,
    percentRemaining: 100 - percent,
    ...(resetTimeIso ? { resetTimeIso } : {}),
    ...(fixedWindow ? { fixedWindow } : {}),
  };
}

/**
 * Read OpenCode Go subscription windows from the Console API.
 *
 * The Console tracks Go plan access (five-hour, weekly, and monthly meters)
 * for the member that owns the OAuth credential, so this works for fresh
 * accounts without any pre-2.0 workspace API key. The request goes to the
 * login's Console server, scoped to the login's org when it has one.
 */
export function queryOpenCodeGoConsoleStatus(
  credential: OpenCodeConsoleCredential,
  options: { requestTimeoutMs?: number } = {},
): Promise<OpenCodeGoResult> {
  // Same token under another org or server is a different account.
  const identity = JSON.stringify([
    credential.accessToken,
    credential.orgId ?? null,
    consoleBaseUrl(credential),
  ]);
  return consoleGuard(
    identity,
    () => fetchOpenCodeGoConsoleStatus(credential, options),
    options.requestTimeoutMs,
  );
}

async function fetchOpenCodeGoConsoleStatus(
  credential: OpenCodeConsoleCredential,
  options: { requestTimeoutMs?: number },
): Promise<OpenCodeGoResult> {
  try {
    return await fetchWithTimeout(`${consoleBaseUrl(credential)}/api/go/status`, {
      request: {
        method: "GET",
        headers: consoleHeaders(credential),
      },
      timeoutMs: options.requestTimeoutMs,
      consume: async (response) => {
        if (!response.ok) {
          // 404 on this member-scoped route is read as "no Go subscription".
          // 403 is kept ambiguous (it could be an access/permission issue on
          // the console side rather than a subscription state), so callers
          // fall back instead of showing a not-subscribed state.
          if (response.status === 404) {
            return {
              success: false,
              error: "OpenCode Go subscription not found for this console account (404)",
              notSubscribed: true,
            };
          }
          const retryAtMs = retryAfterDeadline(response);
          return {
            success: false,
            error: `OpenCode Console API error ${response.status} (/api/go/status)`,
            retryable: isRetryableHttpStatus(response.status),
            failureCategory: httpFailureCategory(response.status),
            ...(retryAtMs !== undefined ? { retryAtMs } : {}),
          };
        }

        let payload: unknown;
        try {
          payload = JSON.parse(await response.text());
        } catch {
          return contractError("console response is not valid JSON");
        }
        const observedAtMs = Date.now();
        const root = asRecord(payload);
        if (!root) return contractError("console root must be an object");

        const access = asRecord(root.access);
        if (!access) {
          return {
            success: false,
            error: "OpenCode Go subscription is not active",
            notSubscribed: true,
          };
        }

        const meters = asRecord(access.meters);
        if (!meters) return contractError("console access meters are missing");

        const normalized = {} as Record<OpenCodeGoWindowKey, OpenCodeGoWindow>;
        const meterByKey: Array<[OpenCodeGoWindowKey, string]> = [
          ["rolling", "fiveHour"],
          ["weekly", "week"],
          ["monthly", "month"],
        ];
        for (const [windowKey, meterKey] of meterByKey) {
          const meter = meters[meterKey];
          const meterRecord = asRecord(meter);
          if (!meterRecord) return contractError(`console ${meterKey} meter is missing`);
          const window = normalizeConsoleMeter(windowKey, meterRecord, observedAtMs);
          if ("success" in window) return window;
          normalized[windowKey] = window;
        }

        return {
          success: true,
          rolling: normalized.rolling,
          weekly: normalized.weekly,
          monthly: normalized.monthly,
        };
      },
    });
  } catch (error) {
    return {
      success: false,
      error: errorMessage(error, credential.accessToken),
      retryable: true,
      failureCategory: "provider_api",
    };
  }
}
