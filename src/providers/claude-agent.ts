/**
 * Claude Agent provider: OpenCode's native Claude Agent integration, backed by the installed Claude
 * CLI login. It is independent of OpenCode's Anthropic logins (see `./anthropic.ts`); it is the
 * only provider that launches the Claude CLI.
 */

import type { BankedResetAvailability } from "../contracts/openai-quota.js";
import { CLAUDE_AGENT_RESETS_ROW_KEY } from "../contracts/openai-quota.js";
import type { AnthropicDiagnostics } from "../lib/anthropic.js";
import { getAnthropicDiagnostics, hasAnthropicCredentialsConfigured } from "../lib/anthropic.js";
import type {
  QuotaProvider,
  QuotaProviderContext,
  QuotaProviderResult,
  QuotaToastEntry,
  QuotaToastError,
} from "../lib/entries.js";
import { QUOTA_FORCE_REFRESH } from "../lib/entries.js";
import { isAnyProviderIdAvailable } from "../lib/provider-availability.js";
import { resolveQuotaProviderSessionModelIdentity } from "../lib/quota-providers.js";
import { markClaudeAgentSavedResetsRead } from "../lib/quota-state.js";
import { anthropicQuotaEntries } from "./anthropic.js";
import {
  attemptedErrorResult,
  attemptedResult,
  statusDetailsFromRecord,
  withStatusDetails,
} from "./result-helpers.js";

/** `claude-agent` is OpenCode's native integration; `claude-code` is its legacy runtime alias. */
export const CLAUDE_AGENT_RUNTIME_IDS = ["claude-agent", "claude-code"] as const;

const CLAUDE_AGENT_GROUP = "Claude Agent";

/** Always the OAuth-reported value: even beside CLI-local windows, resets come from the usage API. */
function claudeAgentResetsEntry(
  resets: BankedResetAvailability,
  observedAtMs?: number,
): QuotaToastEntry {
  return {
    kind: "value",
    accounting: {
      resultType: "status",
      acquisitionMethod: "remote_api",
      ownership: "maintained",
      authority: "provider_reported",
      ...(observedAtMs !== undefined
        ? { observedAtIso: new Date(observedAtMs).toISOString() }
        : {}),
    },
    name: `${CLAUDE_AGENT_GROUP} Resets`,
    group: CLAUDE_AGENT_GROUP,
    label: "Resets:",
    rowKey: CLAUDE_AGENT_RESETS_ROW_KEY,
    value: `${resets.availableCount} available`,
    bankedResets: {
      availableCount: resets.availableCount,
      credits: resets.credits.map((credit) => ({
        ...(credit.expiresAtIso !== undefined ? { expiresAtIso: credit.expiresAtIso } : {}),
      })),
    },
  };
}

/** Saved resets that still have a live credit, as the provider's one value row (or none). */
function claudeAgentSavedResetsEntries(
  savedResets: BankedResetAvailability | undefined,
  observedAtMs: number | undefined,
): QuotaToastEntry[] {
  const credits = savedResets?.credits.filter(
    (credit) => credit.expiresAtIso == null || Date.parse(credit.expiresAtIso) > Date.now(),
  );
  if (!credits?.length) return [];
  return [claudeAgentResetsEntry({ availableCount: credits.length, credits }, observedAtMs)];
}

export function getClaudeAgentNoDataMessage(): string {
  return "Quota unavailable via local Claude CLI";
}

function safeDiagnosticMessage(diagnostics: AnthropicDiagnostics): string {
  // A probe that timed out says nothing about the login; keep the token and the card, show the error.
  if (diagnostics.probeFailure === true && diagnostics.quotaSource === "none")
    return "Claude CLI did not respond. Retry.";
  if (diagnostics.failureCategory === "provider_api")
    return claudeAgentProviderApiMessage(diagnostics);
  if (diagnostics.storedAccessTokenExpired)
    return "Claude's stored access token has expired. Run any `claude` command to refresh it, then Retry.";
  // "credentials" is only assigned after the CLI reported a verified login, so this is the usage
  // endpoint rejecting the stored token, not proof that the login is invalid.
  if (diagnostics.failureCategory === "credentials")
    return "Claude CLI reports you are signed in, but the usage request was rejected. Retry; if it persists, run `claude auth login`.";
  if (!diagnostics.installed) return "Claude CLI is unavailable.";
  if (diagnostics.authStatus === "unauthenticated")
    return "Claude is not authenticated. Run `claude auth login` and try again.";
  if (diagnostics.authStatus === "unknown")
    return "Claude authentication could not be verified. Retry; if it persists, run `claude auth login`.";
  return "Claude Agent usage is unavailable.";
}

/** Local clock of a known retry deadline, e.g. `14:05`; null when unknown. */
function formatRetryClock(retryAtMs: number | undefined): string | null {
  if (retryAtMs === undefined || !Number.isFinite(retryAtMs)) return null;
  const retry = new Date(retryAtMs);
  const hours = String(retry.getHours()).padStart(2, "0");
  const minutes = String(retry.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/**
 * Specific wording for a `provider_api` refusal. Each branch is chosen from a
 * field the request path itself assigned (`attemptOutcome`, `httpStatus`,
 * `failureKind`, `retryAtMs`), and renders only fixed text, a numeric HTTP
 * status and a clock time — never a response body or any account detail.
 */
function claudeAgentProviderApiMessage(diagnostics: AnthropicDiagnostics): string {
  // A cooldown, spacing or busy skip sent no request, so nothing failed.
  if (diagnostics.attemptOutcome === "cooldown") {
    return "Waiting for the next allowed Claude usage request";
  }
  if (diagnostics.httpStatus === 429) {
    const retryClock = formatRetryClock(diagnostics.retryAtMs);
    return retryClock === null
      ? "Claude rate limited the usage request (HTTP 429)"
      : `Claude rate limited the usage request (HTTP 429) · retrying after ${retryClock}`;
  }
  // An error status the service itself returned outranks the timeout or body
  // failure that followed it: the 5xx/4xx explains the refusal, and the
  // deadline only says how we stopped waiting. A 2xx keeps the body wording,
  // because "failed (HTTP 200)" would say nothing.
  if (diagnostics.httpStatus !== undefined && diagnostics.httpStatus >= 500) {
    return `Claude usage service error (HTTP ${diagnostics.httpStatus})`;
  }
  if (diagnostics.httpStatus !== undefined && diagnostics.httpStatus >= 400) {
    return `Claude usage request failed (HTTP ${diagnostics.httpStatus})`;
  }
  if (diagnostics.failureKind === "timeout") return "Claude usage request timed out";
  if (diagnostics.failureKind === "response-body") {
    return "Claude returned an unreadable usage response";
  }
  if (diagnostics.httpStatus !== undefined) {
    return `Claude usage request failed (HTTP ${diagnostics.httpStatus})`;
  }
  // No status and no sub-classification: no response arrived at all.
  return "Claude usage request failed before a response";
}

/**
 * The one failure record a refused attempt produces. It is the current outcome whether or not the
 * login's last measurement can be shown beside it.
 */
function claudeAgentFailure(diagnostics: AnthropicDiagnostics): QuotaToastError {
  return {
    label: CLAUDE_AGENT_GROUP,
    message: safeDiagnosticMessage(diagnostics),
    ...(diagnostics.failureCategory !== undefined
      ? { failureCategory: diagnostics.failureCategory }
      : {}),
    ...(diagnostics.attemptOutcome !== undefined
      ? { attemptOutcome: diagnostics.attemptOutcome }
      : {}),
    ...(diagnostics.retryAtMs !== undefined
      ? { retryable: true, retryAtMs: diagnostics.retryAtMs }
      : {}),
    ...(diagnostics.httpStatus !== undefined ? { httpStatus: diagnostics.httpStatus } : {}),
  };
}

/** The Claude Agent route selected by `onlyCurrentModel`, if any. */
export function getClaudeAgentRuntimeProviderId(
  ctx: QuotaProviderContext,
): (typeof CLAUDE_AGENT_RUNTIME_IDS)[number] | undefined {
  if (ctx.config?.onlyCurrentModel !== true) return undefined;

  const currentProviderId = (
    ctx.config?.currentProviderID ??
    resolveQuotaProviderSessionModelIdentity({ currentModel: ctx.config?.currentModel ?? "" })
      ?.providerId
  )
    ?.trim()
    .toLowerCase();
  return currentProviderId &&
    CLAUDE_AGENT_RUNTIME_IDS.includes(
      currentProviderId as (typeof CLAUDE_AGENT_RUNTIME_IDS)[number],
    )
    ? (currentProviderId as (typeof CLAUDE_AGENT_RUNTIME_IDS)[number])
    : undefined;
}

/**
 * OpenCode registers Claude Agent independently of the external login; provider presence alone
 * cannot report its auth or quota. The independent CLI probe supplies what it can; it does not
 * establish account equivalence from a matching email or plan.
 */
export async function isClaudeAgentRuntimeDetected(ctx: QuotaProviderContext): Promise<boolean> {
  if (ctx.client?.integration) {
    try {
      const { data } = await ctx.client.integration.list();
      if (Array.isArray(data)) {
        const agent = data.find((integration) => integration.id === "claude-agent");
        if (agent && Array.isArray(agent.connections)) {
          if (
            agent.connections.some(
              (connection) => connection.type === "credential" && connection.method === "external",
            )
          ) {
            return true;
          }
          return await isAnyProviderIdAvailable({
            ctx,
            candidateIds: ["claude-code"],
            fallbackOnError: false,
          });
        }
      }
    } catch {
      // Older hosts or an unavailable integration service use legacy provider detection.
    }
  }
  return await isAnyProviderIdAvailable({
    ctx,
    candidateIds: CLAUDE_AGENT_RUNTIME_IDS,
    fallbackOnError: false,
  });
}

export const claudeAgentProvider: QuotaProvider = {
  id: "claude-agent",

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    if (ctx.config?.onlyCurrentModel === true) {
      // A selected Claude Agent route stays visible; its CLI probe runs in fetch, so a missing or
      // signed-out CLI shows as an error instead of disappearing.
      return getClaudeAgentRuntimeProviderId(ctx) !== undefined;
    }
    const runtimeAvailable = await isAnyProviderIdAvailable({
      ctx,
      candidateIds: CLAUDE_AGENT_RUNTIME_IDS,
      fallbackOnError: false,
    });
    if (!runtimeAvailable) return false;
    // A probe that cannot report a status must not hide a detected runtime: fetch then shows the
    // error row (and a genuine sign-out still hides it). Only a confirmed sign-out is unavailable.
    return await hasAnthropicCredentialsConfigured(
      {
        binaryPath: ctx.config?.anthropicBinaryPath,
        operationCache: ctx.operationCache,
      },
      { treatUnverifiedAsConfigured: true },
    );
  },

  async isDiscovered(ctx: QuotaProviderContext): Promise<boolean> {
    // Dashboard-only: a detected Claude Agent runtime stays visible while its CLI is not ready, and
    // fetch says why.
    if (ctx.config?.onlyCurrentModel === true) return false;
    return await isClaudeAgentRuntimeDetected(ctx);
  },

  matchesCurrentModel(model: string): boolean {
    const normalized = model.toLowerCase();
    return CLAUDE_AGENT_RUNTIME_IDS.some((id) => normalized.startsWith(`${id}/`));
  },

  async fetch(ctx: QuotaProviderContext): Promise<QuotaProviderResult> {
    const forceRefresh = ctx.operationCache?.get(QUOTA_FORCE_REFRESH) === true;
    let diagnostics: AnthropicDiagnostics;
    try {
      diagnostics = await getAnthropicDiagnostics({
        binaryPath: ctx.config?.anthropicBinaryPath,
        ...(ctx.operationCache ? { operationCache: ctx.operationCache } : {}),
        requestTimeoutMs: ctx.config?.requestTimeoutMs,
        pollIntervalMs: ctx.config?.claudeAgentPollIntervalMs,
        ...(forceRefresh ? { forceRefresh: true } : {}),
      });
    } catch {
      return withStatusDetails(
        attemptedErrorResult(CLAUDE_AGENT_GROUP, "Claude CLI probe failed.", {
          failureCategory: "local",
        }),
        statusDetailsFromRecord({ cli_installed: "false", message: "Failed to probe Claude CLI." }),
      );
    }

    const statusDetails = statusDetailsFromRecord({
      cli_installed: diagnostics.installed ? "true" : "false",
      cli_version:
        diagnostics.version && /^\d+\.\d+\.\d+$/.test(diagnostics.version)
          ? diagnostics.version
          : "(none)",
      binary_path: diagnostics.binaryPath ? "(detected)" : "(none)",
      auth_status: diagnostics.authStatus,
      quota_supported: diagnostics.quotaSupported ? "true" : "false",
      quota_source: diagnostics.quotaSource === "none" ? "(none)" : diagnostics.quotaSource,
      oauth_credential_source: diagnostics.oauthCredentialSource ?? "(none)",
      checked_commands: diagnostics.checkedCommands.length ? "(checked)" : "(none)",
      http_status:
        diagnostics.httpStatus === undefined ? undefined : String(diagnostics.httpStatus),
      message: diagnostics.message === undefined ? undefined : safeDiagnosticMessage(diagnostics),
      five_hour_remaining: diagnostics.quota?.five_hour
        ? `${diagnostics.quota.five_hour.percentRemaining}% reset_at=${diagnostics.quota.five_hour.resetTimeIso ?? "(none)"}`
        : undefined,
      seven_day_remaining: diagnostics.quota?.seven_day
        ? `${diagnostics.quota.seven_day.percentRemaining}% reset_at=${diagnostics.quota.seven_day.resetTimeIso ?? "(none)"}`
        : undefined,
      fable_weekly_remaining: diagnostics.quota?.fable_weekly
        ? `${diagnostics.quota.fable_weekly.percentRemaining}% reset_at=${diagnostics.quota.fable_weekly.resetTimeIso ?? "(none)"}`
        : undefined,
    });

    if (diagnostics.quotaSupported && diagnostics.quota) {
      const acquisitionMethod: QuotaToastEntry["accounting"]["acquisitionMethod"] =
        diagnostics.quotaSource === "claude-auth-status-json" ? "local_cli" : "remote_api";
      // A skipped or failed read reports the login's earlier measurement, so the row keeps the
      // time it was observed instead of claiming an observation this cycle did not make.
      const resetsObservedAtMs =
        diagnostics.savedResetsMeasuredAtMs ?? diagnostics.quotaMeasuredAtMs;
      const result = attemptedResult([
        ...anthropicQuotaEntries(diagnostics.quota, {
          group: CLAUDE_AGENT_GROUP,
          acquisitionMethod,
          ...(diagnostics.quotaMeasuredAtMs !== undefined
            ? { observedAtMs: diagnostics.quotaMeasuredAtMs }
            : {}),
        }),
        ...claudeAgentSavedResetsEntries(diagnostics.quota.saved_resets, resetsObservedAtMs),
      ]);
      const completed = withStatusDetails(
        diagnostics.planLabel === undefined
          ? result
          : { ...result, planLabel: diagnostics.planLabel },
        statusDetails,
      );
      // The row's absence only speaks for the account when a request measured it, so the read's
      // outcome travels with the result: the cache decides whether an earlier row may be carried.
      return diagnostics.savedResetsRead === undefined
        ? completed
        : markClaudeAgentSavedResetsRead(completed, diagnostics.savedResetsRead);
    }

    // A refused attempt still carries this login's last measurement. It is reported beside the
    // failure, keeping its own observation time, so the card shows it as retained and stale: the
    // failure is the current outcome, the rows are an older measurement, never a new one.
    const retained = diagnostics.retainedQuota;
    if (retained !== undefined) {
      const result = attemptedResult(
        [
          ...anthropicQuotaEntries(retained.quota, {
            group: CLAUDE_AGENT_GROUP,
            acquisitionMethod: "remote_api",
            observedAtMs: retained.measuredAtMs,
          }),
          ...claudeAgentSavedResetsEntries(retained.quota.saved_resets, retained.measuredAtMs),
        ],
        [claudeAgentFailure(diagnostics)],
      );
      return withStatusDetails(
        diagnostics.planLabel === undefined
          ? result
          : { ...result, planLabel: diagnostics.planLabel },
        statusDetails,
      );
    }

    return withStatusDetails(attemptedResult([], [claudeAgentFailure(diagnostics)]), statusDetails);
  },
};
