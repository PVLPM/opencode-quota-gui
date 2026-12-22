/**
 * Mistral Vibe subscription provider wrapper.
 *
 * Reads the Vibe subscription budget (and the Studio API budget when the
 * platform reports a limit for it) for every resolved Mistral credential, using
 * only credentials the user already has: `MISTRAL_API_KEY`, `<VIBE_HOME>/.env`,
 * or the `mistral` logins saved in OpenCode. Nothing is installed, logged into
 * or browsed.
 *
 * One credential is one card. The platform bills an organization, though, not a
 * key, so two credentials of one organization report one set of budgets. When
 * more than one credential is read, the documented `GET /v1/whoami` identity
 * read decides which of them is shown: one card per proven billing group, and
 * the others keep their own card, rows, id and history but are marked with
 * `duplicateOfSourceId` so every list hides them. A credential with no proven
 * identity stays its own account; two credentials are never merged on matching
 * balances, plans or reset times. A proven relation is remembered as an opaque
 * link between card hashes (`billing-account-links.ts`), so it survives a
 * restart and a cycle that could not prove it again; only the platform's
 * identities can end it.
 */

import {
  MISTRAL_VIBE_API_BUDGET_LABEL,
  MISTRAL_VIBE_API_BUDGET_METRIC_NAME,
  MISTRAL_VIBE_BUDGET_LABEL,
  MISTRAL_VIBE_BUDGET_METRIC_NAME,
} from "../contracts/mistral-vibe-quota.js";
import { updateBillingAccountLinks } from "../lib/billing-account-links.js";
import type {
  AccountingMetadata,
  AccountingPercentageBasis,
  AccountingUnit,
  QuotaPercentEntry,
  QuotaProvider,
  QuotaProviderAccount,
  QuotaProviderContext,
  QuotaProviderResult,
  QuotaProviderStatusDetail,
  QuotaToastEntry,
} from "../lib/entries.js";
import { mistralBillingConsolidation } from "../lib/mistral-billing-consolidation.js";
import {
  type MistralVibeAccountIdentity,
  type MistralVibeBudget,
  type MistralVibeQuotaResult,
  queryMistralVibeQuota,
} from "../lib/mistral-vibe.js";
import {
  hasMistralVibeCredential,
  MISTRAL_VIBE_PROVIDER_ID,
  type MistralVibeCredential,
  type MistralVibeCredentialSource,
  resolveMistralVibeCredentials,
} from "../lib/mistral-vibe-auth.js";
import { isCanonicalProviderAvailable } from "../lib/provider-availability.js";
import { modelProviderMatchesRuntimeId } from "../lib/provider-model-matching.js";
import { buildCardId } from "../lib/quota-identity.js";
import { accountingDecimalFromNumber } from "./accounting-decimal.js";
import {
  attemptedResult,
  notAttemptedResult,
  statusDetailsFromRecord,
  withStatusDetails,
} from "./result-helpers.js";

/** The Vibe allowance is spend against a budget, reported by the platform. */
const MISTRAL_VIBE_ACCOUNTING: AccountingMetadata = {
  resultType: "budget",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
};

/** Shown when the platform answers successfully but reports no budget at all. */
const MISTRAL_VIBE_NO_BUDGET_MESSAGE = "Mistral reported no Vibe or API budget for this account.";

function magnitude(value: number): string {
  return accountingDecimalFromNumber(value);
}

/**
 * Structured percentage basis for one budget row.
 *
 * `limit` is the reported allowance; `used` and `remaining` are derived from the
 * reported percentage because the platform reports no absolute used value. The
 * basis is omitted when the platform reports no currency, since an amount with
 * no unit would be invented.
 */
function budgetBasis(budget: MistralVibeBudget): AccountingPercentageBasis | undefined {
  if (!budget.currency) return undefined;
  const unit: AccountingUnit = { kind: "currency", code: budget.currency };
  const used = Math.max(0, (budget.usagePercentage / 100) * budget.initialBudget);
  const remaining = Math.max(0, budget.initialBudget - used);
  return {
    used: { quantity: { decimal: magnitude(used), unit }, authority: "locally_derived" },
    limit: {
      quantity: { decimal: magnitude(budget.initialBudget), unit },
      authority: "provider_reported",
    },
    remaining: { quantity: { decimal: magnitude(remaining), unit }, authority: "locally_derived" },
  };
}

function budgetRow(params: {
  budget: MistralVibeBudget;
  metricName: string;
  label: string;
  prominence: "primary" | "supplementary";
  group: string;
  sourceId: string;
  observedAtIso: string;
}): QuotaPercentEntry {
  const basis = budgetBasis(params.budget);
  return {
    accounting: {
      ...MISTRAL_VIBE_ACCOUNTING,
      sourceId: params.sourceId,
      observedAtIso: params.observedAtIso,
    },
    name: `${params.group} ${params.label}`,
    group: params.group,
    label: `${params.label}:`,
    percentRemaining: Math.min(100, Math.max(0, 100 - params.budget.usagePercentage)),
    // The used/limit/remaining amounts belong to the badge tooltip: a budget row
    // stays one line on the card, and the amounts sit one hover away.
    ...(basis ? { basis, basisInBadge: true as const } : {}),
    // `reset_at` is an exact provider timestamp; nothing here is derived.
    ...(params.budget.resetTimeIso
      ? { resetTimeIso: params.budget.resetTimeIso, resetPrecision: "exact" as const }
      : {}),
    semantic: { metric: { kind: "named", name: params.metricName }, prominence: params.prominence },
  };
}

type MistralVibeSuccess = Extract<MistralVibeQuotaResult, { success: true }>;

/**
 * Rows for one successfully read account. The Vibe budget is the primary row;
 * the API budget is supplementary and only present when the platform reports it
 * as a limit (see `queryMistralVibeQuota`).
 *
 * `complements` are budget kinds this account does not report itself, read by
 * another credential of the same proven billing organization. Each keeps that
 * read's own observation time; a kind this account reports is never replaced.
 */
export function buildMistralVibeEntries(params: {
  result: MistralVibeSuccess;
  group: string;
  sourceId: string;
  complements?: { vibeBudget?: MistralVibeSuccess; apiBudget?: MistralVibeSuccess };
}): QuotaToastEntry[] {
  const entries: QuotaToastEntry[] = [];
  const vibeSource = params.result.vibeBudget ? params.result : params.complements?.vibeBudget;
  if (vibeSource?.vibeBudget) {
    entries.push(
      budgetRow({
        budget: vibeSource.vibeBudget,
        metricName: MISTRAL_VIBE_BUDGET_METRIC_NAME,
        label: MISTRAL_VIBE_BUDGET_LABEL,
        prominence: "primary",
        group: params.group,
        sourceId: params.sourceId,
        observedAtIso: vibeSource.observedAtIso,
      }),
    );
  }
  const apiSource = params.result.apiBudget ? params.result : params.complements?.apiBudget;
  if (apiSource?.apiBudget) {
    entries.push(
      budgetRow({
        budget: apiSource.apiBudget,
        metricName: MISTRAL_VIBE_API_BUDGET_METRIC_NAME,
        label: MISTRAL_VIBE_API_BUDGET_LABEL,
        prominence: "supplementary",
        group: params.group,
        sourceId: params.sourceId,
        observedAtIso: apiSource.observedAtIso,
      }),
    );
  }
  return entries;
}

function accountDescriptor(
  credential: MistralVibeCredential,
  duplicateOfSourceId?: string,
): QuotaProviderAccount {
  return {
    sourceId: credential.sourceId,
    identityKey: credential.identityKey,
    label: credential.label,
    sourceLabel: credential.sourceLabel,
    ...(credential.active === undefined ? {} : { active: credential.active }),
    ...(duplicateOfSourceId === undefined ? {} : { duplicateOfSourceId }),
  };
}

/** Every credential source this provider reads, in stable report order. */
const CREDENTIAL_SOURCE_KINDS: readonly MistralVibeCredentialSource[] = [
  "env",
  "vibe_dotenv",
  "opencode.db",
];

/**
 * Diagnostics for the credential set: source kinds and counts only.
 *
 * The resolved `.env` and OpenCode database paths are absolute and user-specific,
 * and status details are persisted in the quota cache and the JSON export, so no
 * path is ever reported here. A source that supplied no key still reports
 * `0`, which keeps "we looked there and found nothing" distinguishable from
 * "that source is not read".
 */
function credentialSourceStatusDetails(params: {
  credentials: readonly MistralVibeCredential[];
  /**
   * How many credentials this cycle's identity read resolved, out of how many it
   * was asked for, plus how many cards ended up standing behind another. Counts
   * only: an organization id, a billing customer id or a card id is never a
   * diagnostic.
   */
  billingIdentity?: { resolved: number; read: number };
  presentationDuplicates?: number;
}): QuotaProviderStatusDetail[] {
  const credentials = params.credentials;
  const counts = CREDENTIAL_SOURCE_KINDS.map(
    (kind) =>
      [kind, credentials.filter((credential) => credential.source === kind).length] as const,
  );
  const present = counts.filter(([, count]) => count > 0).map(([kind]) => kind);
  return statusDetailsFromRecord({
    credential_count: String(credentials.length),
    credential_sources: present.join(" | ") || "(none)",
    credential_source_counts: counts.map(([kind, count]) => `${kind}=${count}`).join(" | "),
    // A deep link into the two facts the owner needs when one subscription shows
    // one card or two: whether the identity read answered at all, and how many
    // cards were hidden as duplicates of another billing account.
    billing_identity: params.billingIdentity
      ? `${params.billingIdentity.resolved}/${params.billingIdentity.read}`
      : "not-requested",
    presentation_duplicates: String(params.presentationDuplicates ?? 0),
  });
}

/**
 * Billing identities already proven for a credential, keyed by its fingerprint.
 *
 * An API key belongs to one workspace of one organization for its whole life,
 * so a proven identity stays true while the key exists; it is not re-read every
 * poll and has no expiry. It is forgotten when the key leaves the credential
 * set or when the platform rejects the key, and replaced when a fresh read
 * reports another identity. A failed or empty read is never remembered, so it
 * is asked again next cycle. Process memory only: an id is never persisted or
 * reported. The grouping itself is remembered separately, as an opaque link
 * between card hashes (`billing-account-links.ts`), never as an id.
 */
const confirmedIdentities = new Map<string, MistralVibeAccountIdentity>();

/** Test seam: forget every remembered identity. */
export function resetMistralVibeIdentityCache(): void {
  confirmedIdentities.clear();
}

function rememberIdentity(credential: MistralVibeCredential, result: MistralVibeQuotaResult): void {
  if (result.success) {
    if (result.identity) confirmedIdentities.set(credential.identityKey, result.identity);
    return;
  }
  // A rejected key proves nothing any more about the account behind it.
  if (result.failureCategory === "credentials") confirmedIdentities.delete(credential.identityKey);
}

export const mistralVibeProvider: QuotaProvider = {
  id: "mistral",

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    // A configured `mistral` or `vibe-agent` (Vibe through ACP) runtime counts
    // before a readable key exists; discovery, not a quota read.
    if (
      await isCanonicalProviderAvailable({ ctx, providerId: "mistral", fallbackOnError: false })
    ) {
      return true;
    }
    return await hasMistralVibeCredential();
  },

  matchesCurrentModel(model: string): boolean {
    return modelProviderMatchesRuntimeId(model, "mistral");
  },

  async fetch(ctx: QuotaProviderContext): Promise<QuotaProviderResult> {
    const resolution = await resolveMistralVibeCredentials({});
    // A key that left the credential set forgets its identity, even when no key
    // is left at all.
    const present = new Set(resolution.credentials.map((credential) => credential.identityKey));
    for (const identityKey of [...confirmedIdentities.keys()]) {
      if (!present.has(identityKey)) confirmedIdentities.delete(identityKey);
    }

    if (resolution.credentials.length === 0) {
      // No key is left: a remembered presentation relation would name accounts
      // that no longer exist.
      await updateBillingAccountLinks(() => ({ links: new Map(), value: undefined }));
      return withStatusDetails(
        notAttemptedResult(),
        credentialSourceStatusDetails({ credentials: resolution.credentials }),
      );
    }

    const requestTimeoutMs = ctx.config?.requestTimeoutMsConfigured
      ? ctx.config.requestTimeoutMs
      : undefined;
    // The identity read exists only to compare two credentials. With a single
    // credential there is nothing to consolidate, so the extra request is not
    // made; a credential whose identity is already proven is not asked again.
    const readAccountIdentity = resolution.credentials.length > 1;
    const results = await Promise.all(
      resolution.credentials.map(async (credential) => {
        const known = readAccountIdentity
          ? confirmedIdentities.get(credential.identityKey)
          : undefined;
        const result = await queryMistralVibeQuota({
          apiKey: credential.key,
          readAccountIdentity: readAccountIdentity && known === undefined,
          ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
        });
        rememberIdentity(credential, result);
        return {
          credential,
          result:
            result.success && result.identity === undefined && known !== undefined
              ? { ...result, identity: known }
              : result,
        };
      }),
    );
    const identityKeyByCardId = new Map(
      resolution.credentials.map(
        (credential) =>
          [
            buildCardId(MISTRAL_VIBE_PROVIDER_ID, credential.identityKey),
            credential.identityKey,
          ] as const,
      ),
    );
    // The file stores only the relation between card hashes; a link is read
    // back into the identity keys this credential set still has, and every
    // other one is dropped (its account is gone).
    const { duplicates, complements } = await updateBillingAccountLinks((stored) => {
      const knownLinks = new Map<string, string>();
      for (const [duplicateCardId, shownCardId] of stored) {
        const duplicate = identityKeyByCardId.get(duplicateCardId);
        const shown = identityKeyByCardId.get(shownCardId);
        if (duplicate !== undefined && shown !== undefined) knownLinks.set(duplicate, shown);
      }
      const consolidation = mistralBillingConsolidation(results, knownLinks);
      return {
        value: consolidation,
        links: new Map(
          [...consolidation.links].map(([duplicate, shown]) => [
            buildCardId(MISTRAL_VIBE_PROVIDER_ID, duplicate),
            buildCardId(MISTRAL_VIBE_PROVIDER_ID, shown),
          ]),
        ),
      };
    });

    const entries: QuotaToastEntry[] = [];
    const errors: QuotaProviderResult["errors"] = [];
    const accounts: QuotaProviderAccount[] = [];

    for (const { credential, result } of results) {
      const duplicateOfSourceId = duplicates.get(credential.sourceId);
      const borrowed = complements.get(credential.sourceId);
      const vibeDonor = borrowed?.vibeBudget?.result;
      const apiDonor = borrowed?.apiBudget?.result;
      // The plan belongs to the organization too: a Studio-only key shows the
      // plan its Vibe sibling read.
      const planLabel = result.success
        ? (result.subscription?.planLabel ??
          (vibeDonor?.success ? vibeDonor.subscription?.planLabel : undefined))
        : undefined;
      accounts.push({
        ...accountDescriptor(credential, duplicateOfSourceId),
        ...(planLabel ? { planLabel } : {}),
      });

      if (!result.success) {
        errors.push({
          label: credential.label,
          message: result.error,
          sourceId: credential.sourceId,
          ...(result.failureCategory !== undefined
            ? { failureCategory: result.failureCategory }
            : {}),
        });
        continue;
      }

      const accountEntries = buildMistralVibeEntries({
        result,
        group: credential.label,
        sourceId: credential.sourceId,
        complements: {
          ...(vibeDonor?.success ? { vibeBudget: vibeDonor } : {}),
          ...(apiDonor?.success ? { apiBudget: apiDonor } : {}),
        },
      });
      if (accountEntries.length === 0) {
        // A successful read that reports no budget is a visible state, not a
        // failure: an unclassified row so it can never raise an error alert.
        errors.push({
          label: credential.label,
          message: MISTRAL_VIBE_NO_BUDGET_MESSAGE,
          sourceId: credential.sourceId,
        });
        continue;
      }
      entries.push(...accountEntries);
    }

    return withStatusDetails(
      {
        ...attemptedResult(entries, errors, { singleWindowShowRight: true }),
        accounts,
      },
      credentialSourceStatusDetails({
        credentials: resolution.credentials,
        ...(readAccountIdentity
          ? {
              billingIdentity: {
                resolved: results.filter(
                  (entry) => entry.result.success && entry.result.identity !== undefined,
                ).length,
                read: results.length,
              },
            }
          : {}),
        presentationDuplicates: duplicates.size,
      }),
    );
  },
};
