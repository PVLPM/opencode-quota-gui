import type { InvalidAwareAuthDiagnostics, InvalidAwareAuthResult } from "./api-key-resolver.js";
import {
  resolveSingleKeyAuthIdentity,
  resolveStoredKeyRowsAuthIdentity,
} from "./credential-row-identity.js";
import type { ResolvedAuthIdentity } from "./resolved-auth-identity.js";
import type { AuthData } from "./types.js";
import {
  getZaiAuthDiagnostics,
  resolveZaiAuth,
  resolveZaiAuthCached,
  ZAI_CREDENTIAL_INTEGRATION_IDS,
} from "./zai-auth.js";
import {
  getZhipuAuthDiagnostics,
  resolveZhipuAuth,
  resolveZhipuAuthCached,
  ZHIPU_CREDENTIAL_INTEGRATION_IDS,
} from "./zhipu-auth.js";

async function resolveKeyProviderIdentity(params: {
  providerId: string;
  integrationIds: readonly string[];
  diagnostics: InvalidAwareAuthDiagnostics<string, string>;
  resolveCached: () => Promise<InvalidAwareAuthResult>;
  parseAuth: (auth: AuthData) => InvalidAwareAuthResult;
}): Promise<ResolvedAuthIdentity | null> {
  if (params.diagnostics.state === "none") return null;
  if (params.diagnostics.source === "opencode.db") {
    return resolveStoredKeyRowsAuthIdentity({
      providerId: params.providerId,
      integrationIds: params.integrationIds,
      parseAuth: params.parseAuth,
    });
  }
  return resolveSingleKeyAuthIdentity({
    providerId: params.providerId,
    resolved: await params.resolveCached(),
  });
}

/** Cache identity covering every stored key row fetch reports, or the env/config key alone. */
export async function resolveZaiAuthIdentity(params?: {
  maxAgeMs?: number;
}): Promise<ResolvedAuthIdentity | null> {
  return resolveKeyProviderIdentity({
    providerId: "zai",
    integrationIds: ZAI_CREDENTIAL_INTEGRATION_IDS,
    diagnostics: await getZaiAuthDiagnostics(params),
    resolveCached: () => resolveZaiAuthCached(params),
    parseAuth: resolveZaiAuth,
  });
}

export async function resolveZhipuAuthIdentity(params?: {
  maxAgeMs?: number;
}): Promise<ResolvedAuthIdentity | null> {
  return resolveKeyProviderIdentity({
    providerId: "zhipu",
    integrationIds: ZHIPU_CREDENTIAL_INTEGRATION_IDS,
    diagnostics: await getZhipuAuthDiagnostics(params),
    resolveCached: () => resolveZhipuAuthCached(params),
    parseAuth: resolveZhipuAuth,
  });
}
