/**
 * Which Mistral credential represents one billing organization.
 *
 * Mistral bills an organization, not a key: keys are scoped to a Workspace
 * inside it and every key "automatically uses your Organization's Mistral plan
 * and pay-as-you-go settings", so the documented `/v1/billing/budget` payload is
 * the organization's, not the key's. Two keys of one organization therefore
 * report one subscription, and showing both would duplicate a single budget.
 *
 * The platform documents one read-only, key-authenticated identity source for
 * this question: `GET /v1/whoami`, whose `organization.id` is the organization
 * that owns the plan and the budgets and whose `customer_id` is the billing
 * customer (a different documented identifier, never interchangeable with the
 * organization id). When it proves nothing, the console read the official Vibe
 * CLI makes with an API key supplies `customer_id` alone. Neither budget
 * payload carries such an id.
 *
 * Rules, applied per poll cycle:
 *
 * - Grouping uses only ids the platform reported for that very key, in this
 *   cycle or in an earlier read the provider still remembers for it. A
 *   credential with no such id has no proven identity and stays its own
 *   account; nothing is inferred from balances, plan names, reset times or
 *   labels.
 * - An organization id and a billing customer id never match each other: the
 *   group key is kind-prefixed, so the two namespaces cannot collide.
 * - The organization id wins when both are reported; the billing customer is the
 *   documented fallback for a credential whose organization is not exposed.
 * - A credential that reports only a billing customer joins an organization when
 *   that organization's own read reported the same customer id in this cycle,
 *   and no other organization claims it. The link is the platform's own
 *   statement that this customer sits inside that organization; it is never a
 *   guess from a shared plan, a shared budget or a matching label. When two
 *   known organizations claim one customer, or the customer belongs to none,
 *   the credential keeps its own `billing:` group.
 * - Grouping never chains: a group key is always an id a credential itself
 *   reported as its organization, or the single organization the platform
 *   associated with that customer. Two known organizations therefore never
 *   merge, directly or through a customer-only credential.
 * - One group shows exactly one card, chosen deterministically by
 *   `mistralBillingPreference`: the most complete and reliable measurement first
 *   (a read that succeeded, then one that reports the Studio API budget),
 *   then the active OpenCode connection, then the Vibe environment key, the Vibe
 *   dotenv key and the remaining sources, and finally the stable source id.
 *   Labels and array order never decide it.
 * - Every credential of a group keeps its own account, card id and history; the
 *   only effect is a presentation marker on the cards that are not shown.
 * - A proven relation is remembered as an opaque link between the two card
 *   hashes, so it survives a restart and a cycle whose identity or budget read
 *   failed. It ends only when both credentials answer with different
 *   organizations, or when one of them is no longer in the credential set.
 * - Keys of one organization can each see a different budget: a Vibe key the
 *   Vibe budget and a Studio key only the Studio API budget. The shown card
 *   therefore carries each budget kind it does not report itself from the
 *   best-ranked sibling that does. A kind the shown card reports is never
 *   replaced, and two reports of one kind are never added together: they are
 *   one organization budget seen twice.
 */

import type { MistralVibeAccountIdentity, MistralVibeQuotaResult } from "./mistral-vibe.js";
import type { MistralVibeCredential, MistralVibeCredentialSource } from "./mistral-vibe-auth.js";

/** One credential together with this cycle's measurement. */
export interface MistralBillingCandidate {
  credential: MistralVibeCredential;
  result: MistralVibeQuotaResult;
}

/**
 * The kind-prefixed key a credential's *own* identity states, or `undefined`
 * when the platform proved none.
 *
 * This is the credential's own claim, not necessarily the group it is shown in:
 * a credential that reports only a billing customer can join the single
 * organization the platform associated with that customer (see
 * `mistralBillingResolvedGroupKey`). Prefixing is what keeps the organization
 * and billing-customer namespaces apart: two platform ids that happen to be
 * equal strings in different roles can never be read as one group.
 */
export function mistralBillingGroupKey(
  identity: MistralVibeAccountIdentity | undefined,
): string | undefined {
  if (!identity) return undefined;
  if (identity.organizationId) return `org:${identity.organizationId}`;
  if (identity.customerId) return `billing:${identity.customerId}`;
  return undefined;
}

/** Stable rank of a credential source after the measurement and activity rules. */
const CREDENTIAL_SOURCE_RANK: Readonly<Record<MistralVibeCredentialSource, number>> = {
  env: 0,
  vibe_dotenv: 1,
  "opencode.db": 2,
};

/** Whether this measurement reports a budget the card can show at all. */
function reportsAnyBudget(result: MistralVibeQuotaResult): boolean {
  return result.success && (result.vibeBudget !== undefined || result.apiBudget !== undefined);
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Deterministic preference: negative when `left` represents the billing group
 * better than `right`.
 *
 * Reliability and completeness come first, because the shown card is the one the
 * user reads: a successful read outranks a failed one, a credential that reports
 * a budget outranks one that reports none (an organization whose budget is
 * momentarily absent must not hide the sibling that has one), and a credential
 * carrying the Studio API budget outranks one that reports only the Vibe
 * budget. The remaining keys are stable slots, never labels or arrival order.
 */
function compareCandidates(left: MistralBillingCandidate, right: MistralBillingCandidate): number {
  const leftSuccess = left.result.success ? 0 : 1;
  const rightSuccess = right.result.success ? 0 : 1;
  if (leftSuccess !== rightSuccess) return leftSuccess - rightSuccess;

  const leftAnyBudget = reportsAnyBudget(left.result) ? 0 : 1;
  const rightAnyBudget = reportsAnyBudget(right.result) ? 0 : 1;
  if (leftAnyBudget !== rightAnyBudget) return leftAnyBudget - rightAnyBudget;

  const leftApi = left.result.success && left.result.apiBudget ? 0 : 1;
  const rightApi = right.result.success && right.result.apiBudget ? 0 : 1;
  if (leftApi !== rightApi) return leftApi - rightApi;

  const leftActive = left.credential.active === true ? 0 : 1;
  const rightActive = right.credential.active === true ? 0 : 1;
  if (leftActive !== rightActive) return leftActive - rightActive;

  const leftSource = CREDENTIAL_SOURCE_RANK[left.credential.source];
  const rightSource = CREDENTIAL_SOURCE_RANK[right.credential.source];
  if (leftSource !== rightSource) return leftSource - rightSource;

  return compareText(left.credential.sourceId, right.credential.sourceId);
}

/** One budget kind of the shown card, taken from a sibling of the same group. */
export interface MistralBillingComplements {
  vibeBudget?: MistralBillingCandidate;
  apiBudget?: MistralBillingCandidate;
}

export interface MistralBillingConsolidation {
  /** `duplicateSourceId -> shownSourceId`. */
  duplicates: Map<string, string>;
  /** `shownSourceId -> budget kinds it lacks, with the sibling that reports each`. */
  complements: Map<string, MistralBillingComplements>;
  /**
   * The relation proven for this credential set, `duplicate identity key ->
   * shown identity key`, for the caller to remember for the next cycle.
   * Identity keys are already opaque key hashes: no organization id, customer
   * id or label is ever part of it.
   */
  links: Map<string, string>;
}

/**
 * The account source ids hidden behind another account of the same billing
 * group: `duplicateSourceId -> shownSourceId`.
 *
 * Empty when no credential proves an identity, when every group holds one
 * credential, or when the only shared identity belongs to failed reads.
 */
export function mistralBillingDuplicates(
  candidates: readonly MistralBillingCandidate[],
): Map<string, string> {
  return mistralBillingConsolidation(candidates).duplicates;
}

/** The first sibling, in preference order, that reports this budget kind. */
function siblingReporting(
  ordered: readonly MistralBillingCandidate[],
  kind: "vibeBudget" | "apiBudget",
): MistralBillingCandidate | undefined {
  return ordered.find((candidate) => candidate.result.success && candidate.result[kind]);
}

/**
 * The organizations each billing customer was proven to belong to, taken only
 * from credentials whose own read reported both ids: the platform said that
 * customer sits inside that organization, in that same response.
 */
function provenCustomerOrganizations(
  candidates: readonly MistralBillingCandidate[],
): Map<string, Set<string>> {
  const proven = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (!candidate.result.success) continue;
    const organizationId = candidate.result.identity?.organizationId;
    const customerId = candidate.result.identity?.customerId;
    if (!organizationId || !customerId) continue;
    const organizations = proven.get(customerId);
    if (organizations === undefined) proven.set(customerId, new Set([organizationId]));
    else organizations.add(organizationId);
  }
  return proven;
}

/**
 * The group one proven identity resolves to.
 *
 * A credential that reports an organization is always its own organization's
 * group. A credential that reports only a billing customer joins the single
 * organization the platform associated with that customer; when no known
 * organization claims it, or more than one does, it keeps its own `billing:`
 * group. Because an organization group key only ever comes from an
 * organization id a credential itself reported, this can never merge two known
 * organizations, directly or through a customer-only credential.
 */
export function mistralBillingResolvedGroupKey(
  identity: MistralVibeAccountIdentity | undefined,
  proven: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  if (identity?.organizationId) return mistralBillingGroupKey(identity);
  const customerId = identity?.customerId;
  if (!customerId) return undefined;
  const organizations = proven.get(customerId);
  if (organizations?.size === 1) {
    const [organizationId] = organizations;
    if (organizationId !== undefined) return `org:${organizationId}`;
  }
  return `billing:${customerId}`;
}

/**
 * Which card each billing group shows, which cards stand behind it, which
 * budget kinds the shown card takes from a sibling, and the links to remember.
 *
 * `knownLinks` are relations proven in an earlier cycle (`duplicate identity key
 * -> shown identity key`). They stand in only where this cycle cannot speak: a
 * credential whose identity read failed, or whose budget read failed, still
 * belongs to the account it was proven to share. A link ends as soon as both of
 * its credentials answer with organizations that differ - never from a plan, a
 * balance or a label - and the caller drops links whose credential is gone.
 */
export function mistralBillingConsolidation(
  candidates: readonly MistralBillingCandidate[],
  knownLinks: ReadonlyMap<string, string> = new Map(),
): MistralBillingConsolidation {
  // Resolve every association before assigning any credential, so neither the
  // input order nor a lone later candidate can decide a conflict.
  const proven = provenCustomerOrganizations(candidates);
  const groupKeyByIdentity = new Map<string, string>();
  for (const candidate of candidates) {
    if (!candidate.result.success) continue;
    const key = mistralBillingResolvedGroupKey(candidate.result.identity, proven);
    if (key) groupKeyByIdentity.set(candidate.credential.identityKey, key);
  }

  const byIdentity = new Map(
    candidates.map((candidate) => [candidate.credential.identityKey, candidate] as const),
  );

  // Union-find over identity keys: a resolved group and a remembered link are
  // both statements that two credentials are one account.
  const parent = new Map<string, string>();
  for (const identity of byIdentity.keys()) parent.set(identity, identity);
  const find = (identity: string): string => {
    const current = parent.get(identity);
    if (current === undefined || current === identity) return identity;
    const root = find(current);
    parent.set(identity, root);
    return root;
  };
  const union = (left: string, right: string): void => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(leftRoot, rightRoot);
  };

  const identitiesByGroup = new Map<string, string[]>();
  for (const [identity, key] of groupKeyByIdentity) {
    const members = identitiesByGroup.get(key);
    if (members === undefined) identitiesByGroup.set(key, [identity]);
    else members.push(identity);
  }
  for (const members of identitiesByGroup.values()) {
    const [head, ...rest] = members;
    if (head === undefined) continue;
    for (const member of rest) union(head, member);
  }

  // The one organization each component is known to be, so a remembered link
  // can never chain two known organizations together.
  const organizationOfRoot = new Map<string, string>();
  for (const [identity, key] of groupKeyByIdentity) {
    if (!key.startsWith("org:")) continue;
    const root = find(identity);
    if (organizationOfRoot.get(root) === undefined) organizationOfRoot.set(root, key);
  }

  const orderedLinks = [...knownLinks].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const [duplicate, shown] of orderedLinks) {
    if (duplicate === shown || !byIdentity.has(duplicate) || !byIdentity.has(shown)) continue;
    const duplicateRoot = find(duplicate);
    const shownRoot = find(shown);
    if (duplicateRoot === shownRoot) continue;
    const duplicateOrganization = organizationOfRoot.get(duplicateRoot);
    const shownOrganization = organizationOfRoot.get(shownRoot);
    // Both answered this cycle and each proved its own organization: the
    // remembered relation is over. A customer-only answer proves no
    // organization, so it never ends a link.
    if (
      duplicateOrganization !== undefined &&
      shownOrganization !== undefined &&
      duplicateOrganization !== shownOrganization
    ) {
      continue;
    }
    union(duplicate, shown);
    const organization = duplicateOrganization ?? shownOrganization;
    if (organization !== undefined) organizationOfRoot.set(find(duplicate), organization);
  }

  const components = new Map<string, MistralBillingCandidate[]>();
  for (const candidate of candidates) {
    const root = find(candidate.credential.identityKey);
    const members = components.get(root);
    if (members === undefined) components.set(root, [candidate]);
    else members.push(candidate);
  }

  const duplicates = new Map<string, string>();
  const complements = new Map<string, MistralBillingComplements>();
  const links = new Map<string, string>();
  for (const component of components.values()) {
    if (component.length < 2) continue;
    const ordered = [...component].sort(compareCandidates);
    const [shown, ...siblings] = ordered;
    if (shown === undefined) continue;
    for (const sibling of siblings) {
      duplicates.set(sibling.credential.sourceId, shown.credential.sourceId);
      links.set(sibling.credential.identityKey, shown.credential.identityKey);
    }
    if (!shown.result.success) continue;
    const vibeBudget = shown.result.vibeBudget
      ? undefined
      : siblingReporting(siblings, "vibeBudget");
    const apiBudget = shown.result.apiBudget ? undefined : siblingReporting(siblings, "apiBudget");
    if (vibeBudget !== undefined || apiBudget !== undefined) {
      complements.set(shown.credential.sourceId, {
        ...(vibeBudget ? { vibeBudget } : {}),
        ...(apiBudget ? { apiBudget } : {}),
      });
    }
  }
  return { duplicates, complements, links };
}
