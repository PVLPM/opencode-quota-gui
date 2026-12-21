/**
 * The dashboard error vocabulary for the server half.
 *
 * The codes, their statuses, their fixed messages and the details allowlist
 * live in the contract layer (`src/contracts/dashboard-errors.ts`), because the
 * embedded page's relay needs the same table and may not reach `src/gui`. This
 * module re-exports them so every server-side importer keeps one path, and adds
 * the one thing that is server-only: the error class the HTTP surface throws.
 */

import {
  DASHBOARD_ERROR_MESSAGES,
  type DashboardErrorCode,
  isDashboardSourceErrorCode,
} from "../contracts/dashboard-errors.js";

export {
  DASHBOARD_ERROR_MESSAGES,
  DASHBOARD_ERROR_STATUS,
  type DashboardErrorCode,
  type DashboardErrorDetails,
  isDashboardErrorCode,
  isDashboardSourceErrorCode,
  sanitizeDashboardErrorDetails,
} from "../contracts/dashboard-errors.js";

/** The stable source `code` field, across independently loaded module graphs. */
export function structuralDashboardSourceCode(error: unknown): DashboardErrorCode | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  const code = error.code;
  if (typeof code !== "string" || !isDashboardSourceErrorCode(code)) return undefined;
  return code;
}

/** A controlled condition the source or a store wants surfaced verbatim-ish. */
export class DashboardHttpError extends Error {
  readonly code: DashboardErrorCode;

  constructor(code: DashboardErrorCode) {
    super(DASHBOARD_ERROR_MESSAGES[code]);
    this.name = "DashboardHttpError";
    this.code = code;
  }
}
