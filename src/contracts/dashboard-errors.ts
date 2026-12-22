/**
 * The dashboard's controlled error vocabulary, shared by every transport.
 *
 * Three halves need it and none may own it: the loopback server answers with it
 * (`src/gui/server.ts`), the plugin's RPC route is translated into it
 * (`src/gui/rpc.ts` on the way in, `src/psychoscript/embed/relay.ts` on the way
 * back to the embedded page), and the browser client reads it
 * (`src/ui/dashboard-client.ts`). The status map lives here rather than in the
 * server module because the relay has to decide which HTTP status a failure
 * carries, and the window half may not reach `src/gui` at all
 * (`tests/psychoscript.data-boundary.test.ts:168-182`).
 *
 * Messages are fixed generics: raw exception text, absolute paths and provider
 * payloads never cross a transport boundary.
 */

export type DashboardErrorCode =
  | "bad-request"
  | "bad-host"
  | "bad-origin"
  | "unsupported-media-type"
  | "body-too-large"
  | "method-not-allowed"
  | "not-found"
  | "config-read-error"
  | "config-changed"
  | "config-target-error"
  | "config-write-error"
  | "unknown-setting"
  | "invalid-setting"
  | "project-not-found"
  | "session-not-found"
  | "internal";

export interface DashboardErrorDetails {
  reason?: string;
  key?: string;
}

/** Status mapping from spec §5.3. */
export const DASHBOARD_ERROR_STATUS: Readonly<Record<DashboardErrorCode, number>> = {
  "bad-request": 400,
  "bad-host": 403,
  "bad-origin": 403,
  "unsupported-media-type": 415,
  "body-too-large": 413,
  "method-not-allowed": 405,
  "not-found": 404,
  "config-read-error": 409,
  "config-changed": 409,
  "config-target-error": 409,
  "config-write-error": 500,
  "unknown-setting": 422,
  "invalid-setting": 422,
  "project-not-found": 404,
  "session-not-found": 404,
  internal: 500,
};

export const DASHBOARD_ERROR_MESSAGES: Readonly<Record<DashboardErrorCode, string>> = {
  "bad-request": "Malformed request",
  "bad-host": "Requests must target the dashboard loopback address",
  "bad-origin": "Writes must originate from the dashboard page",
  "unsupported-media-type": "Writes require application/json",
  "body-too-large": "Request body exceeds the 64 KiB limit",
  "method-not-allowed": "Method not allowed",
  "not-found": "Not found",
  "config-read-error": "The dashboard config file is not valid JSONC",
  "config-changed": "Config changed since the last revision",
  "config-target-error": "The dashboard config path is not writable",
  "config-write-error": "Config write failed",
  "unknown-setting": "Unknown setting",
  "invalid-setting": "Invalid setting",
  "project-not-found": "Project not found",
  "session-not-found": "Session not found",
  internal: "Internal dashboard error",
};

const SOURCE_ERROR_CODES: ReadonlySet<string> = new Set([
  "bad-request",
  "project-not-found",
  "session-not-found",
]);

/** The set above is the vocabulary; trust it as the membership proof. */
export function isDashboardSourceErrorCode(value: string): value is DashboardErrorCode {
  return SOURCE_ERROR_CODES.has(value);
}

/** Whether a string is one of the dashboard's controlled codes. */
export function isDashboardErrorCode(value: string): value is DashboardErrorCode {
  return Object.hasOwn(DASHBOARD_ERROR_STATUS, value);
}

const TARGET_REASONS: ReadonlySet<string> = new Set([
  "dangling",
  "loop",
  "depth",
  "non-regular",
  "permission",
]);

const SETTING_KEY_RE = /^[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/;

/**
 * `details.reason` is forwarded for `config-target-error` only, and only from
 * the allowlisted target-reason vocabulary; `details.key` must be a setting key
 * shape. Other payload data never crosses the boundary.
 *
 * `input` is typed as unknown fields rather than declared ones because the RPC
 * failure body's `data` is `Schema.Unknown`
 * (`packages/protocol/src/errors.ts:21-29` at v2.6.4): anything it carries is
 * read here, never passed on.
 */
export function sanitizeDashboardErrorDetails(
  code: DashboardErrorCode,
  input:
    | {
        reason?: unknown;
        key?: unknown;
      }
    | undefined,
): DashboardErrorDetails | undefined {
  if (!input) return undefined;
  const details: DashboardErrorDetails = {};
  if (
    code === "config-target-error" &&
    typeof input.reason === "string" &&
    TARGET_REASONS.has(input.reason)
  ) {
    details.reason = input.reason;
  }
  if (typeof input.key === "string" && input.key.length <= 64 && SETTING_KEY_RE.test(input.key)) {
    details.key = input.key;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}
