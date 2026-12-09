/**
 * Antigravity official CLI (`agy`) provider wrapper.
 *
 * Antigravity's output carries no account identity, and nothing proves the CLI
 * uses the account named in `~/.gemini/google_accounts.json` "active", so this
 * source is deliberately its own card and is never merged with the existing
 * Google AGY companion provider. Both may appear; neither changes the other.
 */

import {
  AGY_MINIMUM_VERSION,
  AGY_USAGE_TIMEOUT_MS,
  AGY_VERSION_TIMEOUT_MS,
  type AgyUsageBucket,
  readAgyUsage,
  resolveAgyBinaryPath,
  sortAgyBucketsByDisplayOrder,
} from "../lib/antigravity-cli.js";
import type { QuotaProvider, QuotaProviderResult, QuotaToastEntry } from "../lib/entries.js";
import { modelProviderMatchesRuntimeId } from "../lib/provider-model-matching.js";
import {
  attemptedErrorResult,
  attemptedResult,
  notAttemptedResult,
  statusDetailsFromRecord,
  withStatusDetails,
} from "./result-helpers.js";

export const ANTIGRAVITY_CLI_PROVIDER_ID = "antigravity-cli";
export const ANTIGRAVITY_CLI_LABEL = "Antigravity CLI";

/**
 * The CLI reports no account quota in this state (for example API-key mode).
 * Reported as a visible state, not a crash and not a notifiable failure.
 */
const ANTIGRAVITY_CLI_NO_QUOTA_MESSAGE =
  "Antigravity CLI reports no account quota (for example API-key mode). Sign in with an account to read subscription windows.";

/** Row identity is the provider bucket id; never a display name or position. */
export function antigravityCliRowKey(bucket: Pick<AgyUsageBucket, "bucketId">): string {
  return `named:${bucket.bucketId}`;
}

/**
 * Display label for one bucket: its model group and window, e.g. `Gemini
 * Weekly` or `Claude/GPT 5h`.
 *
 * The CLI reports the same window (`weekly`) for two model groups, and the GUI
 * card has no group header, so a window-only label rendered two identical
 * "Weekly" rows. The model group comes from the bucket id's documented prefix,
 * never from the bucket's position in the payload; a bucket id whose prefix is
 * not documented keeps its reported window label alone.
 */
export function antigravityCliRowLabel(
  bucket: Pick<AgyUsageBucket, "modelGroup" | "label">,
): string {
  return bucket.modelGroup ? `${bucket.modelGroup} ${bucket.label}` : bucket.label;
}

/**
 * Rows in one deterministic order: model group, then shorter window, never the
 * CLI's array order (`sortAgyBucketsByDisplayOrder`). Order is presentation
 * only; the row key stays the provider bucket id.
 */
export function buildAntigravityCliEntries(params: {
  buckets: readonly AgyUsageBucket[];
  observedAtIso: string;
}): QuotaToastEntry[] {
  return sortAgyBucketsByDisplayOrder(params.buckets).map((bucket) => {
    const rowLabel = antigravityCliRowLabel(bucket);
    return {
      accounting: {
        resultType: "quota",
        acquisitionMethod: "local_cli",
        ownership: "maintained",
        authority: "provider_reported",
        observedAtIso: params.observedAtIso,
      },
      name: rowLabel,
      group: bucket.groupName,
      label: `${rowLabel}:`,
      rowKey: antigravityCliRowKey(bucket),
      percentRemaining: bucket.percentRemaining,
      // The CLI prints exact UTC reset instants; an unscheduled reset is absent.
      ...(bucket.resetTimeIso
        ? { resetTimeIso: bucket.resetTimeIso, resetPrecision: "exact" as const }
        : {}),
    } satisfies QuotaToastEntry;
  });
}

export const antigravityCliProvider: QuotaProvider = {
  id: ANTIGRAVITY_CLI_PROVIDER_ID,

  async isAvailable(): Promise<boolean> {
    try {
      return (await resolveAgyBinaryPath()) !== null;
    } catch {
      return false;
    }
  },

  /**
   * The routes the registration declares are the routes the installed CLI
   * serves: `opencode-agy-bridge` registers `agy` and
   * `opencode-antigravity-cli-provider` registers `agy-cli`, both spawning this
   * binary. Claiming the route says only which quota source is relevant to it;
   * it proves no account identity and grants no auto-resume eligibility.
   */
  matchesCurrentModel(model: string): boolean {
    return modelProviderMatchesRuntimeId(model, ANTIGRAVITY_CLI_PROVIDER_ID);
  },

  async fetch(): Promise<QuotaProviderResult> {
    const result = await readAgyUsage({
      usageTimeoutMs: AGY_USAGE_TIMEOUT_MS,
      versionTimeoutMs: AGY_VERSION_TIMEOUT_MS,
    });
    const statusDetails = statusDetailsFromRecord({
      cli_state: result.state,
      cli_bucket_count: result.state === "ok" ? String(result.buckets.length) : undefined,
      cli_exit_code:
        result.state === "error" && result.exitCode !== undefined
          ? String(result.exitCode)
          : undefined,
      cli_reported_version: result.state === "unsupported-version" ? result.version : undefined,
      cli_required_version: AGY_MINIMUM_VERSION,
    });

    switch (result.state) {
      case "not-installed":
        return withStatusDetails(notAttemptedResult(), statusDetails);
      case "unsupported-version":
        return withStatusDetails(
          attemptedErrorResult(
            ANTIGRAVITY_CLI_LABEL,
            `Antigravity CLI ${result.version} is older than the required ${AGY_MINIMUM_VERSION}. Update agy to read quota.`,
            { failureCategory: "local" },
          ),
          statusDetails,
        );
      case "no-quota":
        // No failure category: this is a known state, not a provider failure.
        return withStatusDetails(
          attemptedErrorResult(ANTIGRAVITY_CLI_LABEL, ANTIGRAVITY_CLI_NO_QUOTA_MESSAGE),
          statusDetails,
        );
      case "error":
        // `result.message` comes from the reader's fixed message table: the CLI's
        // own stdout, stderr and JSON error text never reach this result.
        return withStatusDetails(
          attemptedErrorResult(ANTIGRAVITY_CLI_LABEL, result.message, {
            ...(result.failureCategory !== undefined
              ? { failureCategory: result.failureCategory }
              : {}),
          }),
          statusDetails,
        );
      default:
        return withStatusDetails(
          attemptedResult(
            buildAntigravityCliEntries({
              buckets: result.buckets,
              observedAtIso: result.observedAtIso,
            }),
            [],
          ),
          statusDetails,
        );
    }
  },
};
