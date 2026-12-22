/**
 * The one place the dashboard reads a host RPC answer.
 *
 * `Server.RpcAsync` does not answer with a DTO: the route wraps the handler's
 * output in an envelope, `output === undefined ? {} : { output }`
 * (`packages/server/src/handlers/rpc.ts:10-18` at v2.6.4), and Desktop copies
 * that JSON body unchanged into `ServerResponse.json`
 * (`packages/desktop/apps/desktop/src/plugin_host/services/net/response.rs:320-342`).
 * So `json` is the envelope and only its `output` is the DTO the dashboard's own
 * decoders take. Treating `json` as the DTO made every value on the page an
 * `{output: …}` object, which no decoder accepts.
 *
 * One shape means one thing:
 *
 * - `{ output: X }` — the method returned `X`.
 * - `{}` — the method returned nothing (`output === undefined`). It is a
 *   recognised answer, and both callers turn it into a failure because a
 *   dashboard read always has a DTO.
 * - anything else — not this route's answer at all. That is a failure, never
 *   data.
 *
 * The failure half of the same seam lives here too: the RPC route's errors are
 * `RpcError` (HTTP 400) and `RpcInternalError` (500) carrying `{ type, message,
 * data? }` (`packages/protocol/src/errors.ts:21-39`), while the dashboard's own
 * vocabulary names codes with their own statuses (`./dashboard-errors.ts`). The
 * embedded page must not learn the host's wording, so the translation keeps only
 * the code it recognises and the dashboard's fixed message.
 */

import {
  DASHBOARD_ERROR_MESSAGES,
  DASHBOARD_ERROR_STATUS,
  type DashboardErrorCode,
  type DashboardErrorDetails,
  isDashboardErrorCode,
  sanitizeDashboardErrorDetails,
} from "./dashboard-errors.js";

/** What an RPC answer's JSON body turned out to be. */
export type RpcOutputDecoding =
  | { readonly kind: "output"; readonly output: unknown }
  | { readonly kind: "empty" }
  | { readonly kind: "unknown" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decodes the `{ output }` envelope the RPC route answers with. */
export function decodeRpcOutput(json: unknown): RpcOutputDecoding {
  if (!isRecord(json)) return { kind: "unknown" };
  const keys = Object.keys(json);
  if (keys.length === 0) return { kind: "empty" };
  if (keys.length !== 1 || keys[0] !== "output") return { kind: "unknown" };
  const output = json.output;
  // `{ output: undefined }` is `{}` after JSON, and means the same thing: no output.
  return output === undefined ? { kind: "empty" } : { kind: "output", output };
}

/**
 * The RPC service's own failure types (`packages/core/src/rpc.ts:114-118` at
 * v2.6.4), which are not part of the dashboard's vocabulary.
 *
 * They arrive as either `RpcError` or `RpcInternalError`, and their HTTP status
 * alone does not decide the dashboard's class: `rpc.unavailable` travels as a
 * declared 400, but the RPC service was closed (a server shutdown or a switch),
 * which is exactly what `internal` means to the dashboard's retry rule — status
 * 500, retryable (`src/ui/view-model.ts:141-144`). The remaining two are
 * requests the page got wrong and a retry cannot fix.
 */
const BAD_REQUEST_TYPES: ReadonlySet<string> = new Set([
  "rpc.invalid_input",
  "rpc.method_not_found",
]);
const INTERNAL_TYPES: ReadonlySet<string> = new Set([
  "rpc.internal",
  "rpc.invalid_output",
  "rpc.unavailable",
]);

/** A dashboard failure, ready to be written as `{ error: { code, message, details? } }`. */
export interface DashboardFailure {
  readonly code: DashboardErrorCode;
  /** The dashboard's own status for the code, never the RPC route's 400/500. */
  readonly status: number;
  readonly message: string;
  readonly details?: DashboardErrorDetails;
}

/** The `type` an RPC failure body carries, when it carries one as text. */
function failureType(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  return typeof body.type === "string" && body.type.length > 0 ? body.type : undefined;
}

/**
 * Translates one RPC failure into the dashboard's vocabulary.
 *
 * `status` is the HTTP status the host answered with; it is consulted only when
 * the body carries no type this module recognises, so a declared dashboard code
 * keeps the status the loopback surface would have used (`config-changed` is
 * 409 there, not the RPC route's 400).
 */
export function dashboardFailureFromRpc(status: number, body: unknown): DashboardFailure {
  const type = failureType(body);
  let code: DashboardErrorCode;
  if (type !== undefined && isDashboardErrorCode(type)) {
    code = type;
  } else if (type !== undefined && INTERNAL_TYPES.has(type)) {
    code = "internal";
  } else if (type !== undefined && BAD_REQUEST_TYPES.has(type)) {
    code = "bad-request";
  } else if (status >= 500) {
    code = "internal";
  } else if (status >= 400) {
    code = "bad-request";
  } else {
    // An error envelope on a 2xx answer describes no request the page made.
    code = "internal";
  }
  const details = sanitizeDashboardErrorDetails(
    code,
    isRecord(body) && isRecord(body.data) ? body.data : undefined,
  );
  return {
    code,
    status: DASHBOARD_ERROR_STATUS[code],
    message: DASHBOARD_ERROR_MESSAGES[code],
    ...(details === undefined ? {} : { details }),
  };
}
