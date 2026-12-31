import { type CredentialRow, credentialRowAuthEntry, readCredentialRows } from "./opencode-auth.js";
import {
  composeResolvedAuthIdentities,
  deriveResolvedAuthIdentity,
  type ResolvedAuthIdentity,
} from "./resolved-auth-identity.js";
import type { AuthData } from "./types.js";

/**
 * One stored credential row's contribution to a provider's cache identity.
 *
 * Callers pass the rows their fetch returns rows for, plus how the row resolved
 * and any per-row qualifiers (endpoint, API host, ...) that change the result.
 */
export type CredentialRowIdentityMember = {
  row: CredentialRow;
  /** Credential used as the HMAC principal. Omit when the row has none. */
  credential?: string;
  /** How fetch shows this row: `usable`, `failed`, `invalid`, `status`, ... */
  state: string;
  /** Displayed failure text, when the row failed. */
  error?: string;
  /** Display label when it differs from the raw row label. */
  label?: string;
  /** Extra per-row qualifiers such as endpoint or API host. */
  qualifiers?: readonly string[];
};

function rowDescriptor(member: CredentialRowIdentityMember): string {
  const row = member.row;
  const value = row.value as Record<string, unknown> | undefined;
  return JSON.stringify({
    sourceId: row.id,
    integrationId: row.integrationId,
    label: member.label ?? row.label,
    sourceLabel: row.label,
    active: row.active,
    valueType: typeof value?.type === "string" ? value.type : null,
    methodID: typeof value?.methodID === "string" ? value.methodID : null,
    state: member.state,
    error: member.error ?? row.resolveError ?? null,
    qualifiers: member.qualifiers ?? [],
  });
}

function compareMembers(
  left: CredentialRowIdentityMember,
  right: CredentialRowIdentityMember,
): number {
  if (left.row.id !== right.row.id) return left.row.id < right.row.id ? -1 : 1;
  if (left.row.integrationId !== right.row.integrationId) {
    return left.row.integrationId < right.row.integrationId ? -1 : 1;
  }
  const leftDescriptor = rowDescriptor(left);
  const rightDescriptor = rowDescriptor(right);
  return leftDescriptor < rightDescriptor ? -1 : leftDescriptor > rightDescriptor ? 1 : 0;
}

async function resolveMemberIdentity(
  providerId: string,
  member: CredentialRowIdentityMember,
): Promise<ResolvedAuthIdentity | null> {
  const credential = member.credential?.trim();
  const sourceId = member.row.id.trim();
  if (!credential && !sourceId) return null;

  return deriveResolvedAuthIdentity({
    providerId,
    principal: credential
      ? { kind: "credential", value: member.credential as string }
      : { kind: "stable-id", value: `account:${sourceId}` },
    qualifiers: [...(member.qualifiers ?? []), rowDescriptor(member)],
  });
}

/**
 * Per-row identities in stable source-id order. Returns null when any member
 * has no trustworthy principal or cannot be derived, so the caller never
 * composes (or caches) a set smaller than the rows it reports.
 */
export async function resolveCredentialRowIdentities(
  providerId: string,
  members: readonly CredentialRowIdentityMember[],
): Promise<ResolvedAuthIdentity[] | null> {
  const ordered = [...members].sort(compareMembers);
  const identities: ResolvedAuthIdentity[] = [];
  for (const member of ordered) {
    const identity = await resolveMemberIdentity(providerId, member);
    if (!identity) return null;
    identities.push(identity);
  }
  return identities;
}

/**
 * Cache identity covering every supplied credential row, sorted by connection
 * id. A lone member keeps the single-identity shape; several compose. Any null
 * member identity makes the whole result null (uncached) instead of dropping it.
 */
export async function resolveCredentialRowsAuthIdentity(params: {
  providerId: string;
  members: readonly CredentialRowIdentityMember[];
}): Promise<ResolvedAuthIdentity | null> {
  const identities = await resolveCredentialRowIdentities(params.providerId, params.members);
  if (!identities || identities.length === 0) return null;
  const onlyIdentity = identities[0];
  if (identities.length === 1) return onlyIdentity ?? null;
  return await composeResolvedAuthIdentities({
    providerId: params.providerId,
    identities,
  });
}

/** Minimal auth shape shared by the invalid-aware API-key row resolvers. */
type KeyRowAuth =
  | { state: "configured"; apiKey: string; endpoint?: string }
  | { state: "invalid"; error: string }
  | { state: "none" };

/**
 * Plain API-key rows as fetch reports them: invalid rows stay as their own
 * error identity, configured rows contribute their key, and unresolved rows
 * are kept only by providers whose account list includes them.
 */
export function credentialRowKeyIdentityMembers(params: {
  rows: readonly CredentialRow[];
  integrationIds: readonly string[];
  parseAuth: (auth: AuthData) => KeyRowAuth;
  withEndpoint?: boolean;
  keepUnresolved?: boolean;
}): CredentialRowIdentityMember[] {
  return params.rows.flatMap((row): CredentialRowIdentityMember[] => {
    if (!params.integrationIds.includes(row.integrationId)) return [];
    const auth = params.parseAuth({
      [row.integrationId]: credentialRowAuthEntry(row),
    } as AuthData);
    if (auth.state === "invalid") return [{ row, state: "invalid", error: auth.error }];
    if (auth.state === "configured") {
      return [
        {
          row,
          state: "usable",
          credential: auth.apiKey,
          ...(params.withEndpoint && auth.endpoint ? { qualifiers: [auth.endpoint] } : {}),
        },
      ];
    }
    return params.keepUnresolved ? [{ row, state: "unresolved" }] : [];
  });
}

export async function resolveSingleKeyAuthIdentity(params: {
  providerId: string;
  resolved: { state: string; apiKey?: string };
  qualifiers?: readonly string[];
}): Promise<ResolvedAuthIdentity | null> {
  const { resolved } = params;
  if (resolved.state !== "configured" || typeof resolved.apiKey !== "string") return null;
  return deriveResolvedAuthIdentity({
    providerId: params.providerId,
    principal: { kind: "credential", value: resolved.apiKey },
    ...(params.qualifiers && params.qualifiers.length > 0 ? { qualifiers: params.qualifiers } : {}),
  });
}

export async function resolveStoredKeyRowsAuthIdentity(params: {
  providerId: string;
  integrationIds: readonly string[];
  parseAuth: (auth: AuthData) => KeyRowAuth;
  withEndpoint?: boolean;
  keepUnresolved?: boolean;
}): Promise<ResolvedAuthIdentity | null> {
  const rows = await readCredentialRows(params.integrationIds, { methods: ["key"] });
  return resolveCredentialRowsAuthIdentity({
    providerId: params.providerId,
    members: credentialRowKeyIdentityMembers({
      rows,
      integrationIds: params.integrationIds,
      parseAuth: params.parseAuth,
      ...(params.withEndpoint === undefined ? {} : { withEndpoint: params.withEndpoint }),
      ...(params.keepUnresolved === undefined ? {} : { keepUnresolved: params.keepUnresolved }),
    }),
  });
}

/**
 * OAuth rows whose fetch maps each row to at most one account. Failed rows keep
 * their own error identity; rows with no recoverable account stay unresolved.
 */
export function credentialRowOAuthIdentityMembers(params: {
  rows: readonly CredentialRow[];
  resolveAccount: (row: CredentialRow) => {
    credential: string;
    qualifiers: readonly string[];
  } | null;
}): CredentialRowIdentityMember[] {
  return params.rows.flatMap((row): CredentialRowIdentityMember[] => {
    if (row.resolveError !== undefined) {
      return [{ row, state: "failed", error: row.resolveError }];
    }
    const account = params.resolveAccount(row);
    if (!account) return [{ row, state: "unresolved" }];
    return [
      {
        row,
        state: "usable",
        credential: account.credential,
        qualifiers: account.qualifiers,
      },
    ];
  });
}

/**
 * OAuth account rows plus the client credentials needed to refresh them, which
 * also qualify the result. Any missing account companion or row identity makes
 * the composed identity null.
 */
export async function resolveOAuthRowsWithCompanionIdentity(params: {
  providerId: string;
  integrationIds: readonly string[];
  configuredProjectId?: string;
  companion: { state: string; clientId?: string; clientSecret?: string };
  resolveAccounts: (
    auth: AuthData,
    configuredProjectId?: string,
  ) => readonly { refreshToken: string; projectId: string }[];
}): Promise<ResolvedAuthIdentity | null> {
  const rows = (await readCredentialRows(params.integrationIds, { methods: ["oauth"] })).filter(
    (row) => params.integrationIds.includes(row.integrationId),
  );
  if (
    rows.length === 0 ||
    params.companion.state !== "configured" ||
    !params.companion.clientId ||
    !params.companion.clientSecret
  ) {
    return null;
  }

  const members = credentialRowOAuthIdentityMembers({
    rows,
    resolveAccount: (row) => {
      const [account] = params.resolveAccounts(
        { [row.integrationId]: row.value } as AuthData,
        params.configuredProjectId,
      );
      return account ? { credential: account.refreshToken, qualifiers: [account.projectId] } : null;
    },
  });
  const rowIdentities = await resolveCredentialRowIdentities(params.providerId, members);
  if (!rowIdentities) return null;

  const companionIdentity = await deriveResolvedAuthIdentity({
    providerId: `${params.providerId}:companion`,
    principal: { kind: "credential", value: params.companion.clientSecret },
    qualifiers: [params.companion.clientId],
  });
  if (!companionIdentity) return null;

  return composeResolvedAuthIdentities({
    providerId: params.providerId,
    identities: [...rowIdentities, companionIdentity],
  });
}
