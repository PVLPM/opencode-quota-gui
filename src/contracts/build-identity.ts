import { DASHBOARD_CONTRACT_VERSION } from "./dashboard.js";

/** Public metadata only. No runtime filesystem, environment, or backend dependency. */
export interface BuildIdentity {
  readonly version: string;
  readonly build: string;
}

declare const __OPENCODE_QUOTA_BUILD_IDENTITY__: BuildIdentity;

/** Vite injects this literal; the build runner replaces the backend compiler output. */
export const BUILD_IDENTITY: BuildIdentity = Object.freeze(
  typeof __OPENCODE_QUOTA_BUILD_IDENTITY__ === "undefined"
    ? { version: "unknown", build: "unknown" }
    : __OPENCODE_QUOTA_BUILD_IDENTITY__,
);

/**
 * The restart hint for a page and a server built from different sources
 * (`74e8fcfd:src/ui/view-model.ts:20-29`).
 *
 * It lives beside the identity it compares rather than in the browser view
 * model: the web shell and the Psychoscript window both draw it, and only this
 * module is reachable from the window's VM. Diagnostic only — never pass this
 * warning to the contract/load-state gate.
 */
export function buildMismatchMessage(
  server: { contractVersion: number; version?: string; build?: string } | undefined,
  browser: BuildIdentity = BUILD_IDENTITY,
): string | undefined {
  if (!server || server.contractVersion !== DASHBOARD_CONTRACT_VERSION) return undefined;
  if (!browser.build || browser.build === "unknown") return undefined;
  if (server.build === browser.build && server.version === browser.version) return undefined;
  return "Build mismatch · restart OpenCode";
}
