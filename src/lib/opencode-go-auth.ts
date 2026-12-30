import type { InvalidAwareAuthDiagnostics, InvalidAwareAuthResult } from "./api-key-resolver.js";
import {
  createProviderApiKeyResolver,
  getGlobalOpencodeConfigCandidatePaths,
} from "./api-key-resolver.js";
import {
  credentialRowKeyIdentityMembers,
  resolveCredentialRowsAuthIdentity,
  resolveSingleKeyAuthIdentity,
} from "./credential-row-identity.js";
import {
  type CredentialRow,
  getCredentialDatabasePaths,
  readAuthFileCached,
  readCredentialRows,
  selectLegacyApiKeyCredentialRows,
} from "./opencode-auth.js";
import type { ResolvedAuthIdentity } from "./resolved-auth-identity.js";

export const DEFAULT_OPENCODE_GO_AUTH_CACHE_MAX_AGE_MS = 5_000;
// `opencode-go` is the provider id the OpenCode CLI writes via
// `opencode auth login opencode-go` (shown as "OpenCode Go api" in `opencode auth list`).
// `opencode` stays as a fallback alias for existing manual setups.
const OPENCODE_GO_AUTH_KEYS = ["opencode-go", "opencode"] as const;
const OPENCODE_GO_PROVIDER_KEYS = ["opencode-go", "opencode"] as const;
/** Integration IDs whose credential rows can hold OpenCode Go auth, in resolver precedence order. */
export const OPENCODE_GO_CREDENTIAL_INTEGRATION_IDS: readonly string[] = OPENCODE_GO_AUTH_KEYS;
const ALLOWED_OPENCODE_GO_ENV_VARS = ["OPENCODE_API_KEY"] as const;

export type OpenCodeGoKeySource =
  | "env:OPENCODE_API_KEY"
  | "opencode.json"
  | "opencode.jsonc"
  | "opencode.db";

export type ResolvedOpenCodeGoAuth = InvalidAwareAuthResult;
export type OpenCodeGoAuthDiagnostics = InvalidAwareAuthDiagnostics<
  OpenCodeGoKeySource,
  "opencode.db"
>;

export { getGlobalOpencodeConfigCandidatePaths as getOpencodeConfigCandidatePaths } from "./api-key-resolver.js";

const openCodeGoAuthResolver = createProviderApiKeyResolver<OpenCodeGoKeySource, "opencode.db">({
  envVars: [{ name: "OPENCODE_API_KEY", source: "env:OPENCODE_API_KEY" }],
  providerKeys: OPENCODE_GO_PROVIDER_KEYS,
  allowedEnvVars: ALLOWED_OPENCODE_GO_ENV_VARS,
  configJsonSource: "opencode.json",
  configJsoncSource: "opencode.jsonc",
  getConfigCandidates: getGlobalOpencodeConfigCandidatePaths,
  auth: {
    policy: "invalid-aware-api-key",
    authKeys: OPENCODE_GO_AUTH_KEYS,
    authSource: "opencode.db",
    displayName: "OpenCode Go",
    defaultMaxAgeMs: DEFAULT_OPENCODE_GO_AUTH_CACHE_MAX_AGE_MS,
    unsupportedTypeError: "OpenCode Go auth entry has unsupported type",
    // Key logins only: the active `opencode` login is usually the OpenCode Console
    // sign-in, and resolving it here could refresh its token for nothing.
    readAuth: (maxAgeMs) =>
      readAuthFileCached({ maxAgeMs, integrationIds: OPENCODE_GO_AUTH_KEYS, methods: ["key"] }),
    getCredentialDatabasePaths,
  },
});

export function resolveOpenCodeGoAuth(auth: unknown): ResolvedOpenCodeGoAuth {
  return openCodeGoAuthResolver.parseAuth(auth);
}

export async function resolveOpenCodeGoAuthCached(params?: {
  maxAgeMs?: number;
}): Promise<ResolvedOpenCodeGoAuth> {
  return openCodeGoAuthResolver.resolve(params);
}

export async function getOpenCodeGoAuthDiagnostics(params?: {
  maxAgeMs?: number;
}): Promise<OpenCodeGoAuthDiagnostics> {
  return openCodeGoAuthResolver.diagnostics(params);
}

/**
 * Legacy OpenCode Go key rows as fetch reports them: native `opencode-go` rows
 * win over the `opencode` alias, same-key duplicates collapse, and OAuth rows
 * are excluded.
 */
export async function readOpenCodeGoLegacyCredentialRows(): Promise<CredentialRow[]> {
  return selectLegacyApiKeyCredentialRows(
    await readCredentialRows(OPENCODE_GO_CREDENTIAL_INTEGRATION_IDS, { methods: ["key"] }),
    {
      integrationIds: OPENCODE_GO_CREDENTIAL_INTEGRATION_IDS,
      primaryIntegrationId: "opencode-go",
    },
  );
}

/** Cache identity covering every legacy key row fetch reports, or the env/config key alone. */
export async function resolveOpenCodeGoAuthIdentity(params?: {
  maxAgeMs?: number;
}): Promise<ResolvedAuthIdentity | null> {
  const diagnostics = await getOpenCodeGoAuthDiagnostics(params);
  if (diagnostics.state === "none") return null;

  if (diagnostics.source === "opencode.db") {
    const rows = await readOpenCodeGoLegacyCredentialRows();
    return resolveCredentialRowsAuthIdentity({
      providerId: "opencode-go",
      members: credentialRowKeyIdentityMembers({
        rows,
        integrationIds: OPENCODE_GO_CREDENTIAL_INTEGRATION_IDS,
        parseAuth: resolveOpenCodeGoAuth,
      }),
    });
  }

  return resolveSingleKeyAuthIdentity({
    providerId: "opencode-go",
    resolved: await resolveOpenCodeGoAuthCached(params),
  });
}
