/**
 * OpenCode login reader
 *
 * Reads OpenCode 2 logins through the bound credential source. The server
 * plugin binds its integration API (`ctx.integration`) in `setup`; the terminal
 * command binds the read-only database reader in `opencode-auth-sqlite.ts`
 * while one report runs; the TUI binds nothing, so a read there finds no login.
 * Every read names the integration ids it needs, so OpenCode resolves (and may
 * refresh) only those logins.
 */

import type { Plugin } from "@opencode/plugin";

import { redactAbsolutePaths, sanitizeSingleLineDisplayText } from "./display-sanitize.js";
import { getOpenCodeDbPath } from "./opencode-db-path.js";

import type { AuthData } from "./types.js";

type AuthCacheEntry = {
  timestamp: number;
  value: AuthData | null;
  inFlight?: Promise<AuthData | null>;
};

export type CredentialRow = {
  id: string;
  integrationId: string;
  label: string;
  /**
   * Whether OpenCode uses this login. The integration source marks, per
   * integration id, the connection `connection.active(integrationId)` reports;
   * the database reader marks the database's active row.
   */
  active: boolean;
  value: Record<string, unknown>;
  /**
   * Why OpenCode could not return this login (for example a failed token
   * refresh), as `<category>: <scrubbed detail>`. A failed row keeps its id,
   * label and position, but its `value` is only `{ type: "api" | "oauth" }`.
   * A failed `external` connection uses the same fallback because the failed-row
   * shape only names api/oauth; consumers show `resolveError` as a per-account error.
   */
  resolveError?: string;
};

/** OpenCode 2 connection methods: a stored API key or an OAuth sign-in. */
export type CredentialMethod = "key" | "oauth";

export type ReadCredentialRowsOptions = {
  /** Keep only connections using one of these methods; checked before OpenCode resolves them. */
  methods?: readonly CredentialMethod[];
  /** Read only the active connection of each integration id. */
  firstOnly?: boolean;
};

export type CredentialReadRequest = ReadCredentialRowsOptions & {
  integrationIds: readonly string[];
};

export type CredentialSourceKind = "opencode-integration-api" | "sqlite";

/**
 * Where logins come from. The two production sources: `ctx.integration` in the
 * server plugin, and the terminal command's read-only reader of OpenCode's database.
 */
export type CredentialSource = {
  kind: CredentialSourceKind;
  readRows(request: CredentialReadRequest): Promise<CredentialRow[]>;
};

/** The parts of the server plugin's `ctx.integration` the reader uses. */
export type CredentialIntegration = Pick<Plugin.Context["integration"], "list" | "connection">;

type Connection = NonNullable<Awaited<ReturnType<CredentialIntegration["connection"]["active"]>>>;
type CredentialConnection = Extract<Connection, { type: "credential" }>;
type CredentialValue = NonNullable<
  Awaited<ReturnType<CredentialIntegration["connection"]["resolve"]>>
>;

type CredentialFailureCategory = "refresh_failed" | "resolve_empty" | "active_failed";

type CredentialFailure = {
  at: number;
  category: CredentialFailureCategory;
  detail: string;
  integrationId: string;
  label: string;
};

export type CredentialSourceDiagnostics = (
  | { state: "bound"; kind: CredentialSourceKind }
  | { state: "unbound" }
) & {
  lastListError?: { at: number; detail: string };
  failures: Array<{
    integrationId: string;
    connectionId: string;
    label: string;
    category: CredentialFailureCategory;
    detail: string;
    at: number;
  }>;
};

/** A failed login is resolved again at most this often. */
const FAILED_LOGIN_RETRY_MS = 60_000;

/** Bound sources; reads use the last one. */
const credentialSources: Array<{ source: CredentialSource }> = [];
let unboundWarningShown = false;
/**
 * Failed logins, keyed by connection id (by integration id for a failed
 * `active()`, which has no connection). An entry lives until that login reads
 * again, a credential event arrives, or `notifyCredentialsChanged` runs.
 */
const credentialFailures = new Map<string, CredentialFailure>();
/** One `resolve()` at a time per connection id. */
const pendingResolves = new Map<string, Promise<ResolveOutcome>>();
/**
 * Bumped by each credential change. A read captures it when it starts and may
 * change shared state (`credentialFailures`, `pendingResolves`, `lastListError`)
 * only while it still matches: a login change makes every read already in
 * flight obsolete, and its late outcome must neither impose that login's retry
 * delay on the new one nor delete the new login's shared resolve.
 */
let credentialEpoch = 0;
let lastListError: { at: number; detail: string } | undefined;

/**
 * Connection labels OpenCode assigns when the user never named the connection:
 * `default` for a new connection, and `OAuth` / `API key` for credentials
 * imported from the legacy auth.json. They say nothing about the account, so
 * they must not appear in headers like `[OpenAI OAuth]`.
 */
const GENERIC_CREDENTIAL_LABELS: ReadonlySet<string> = new Set(["default", "oauth", "api key"]);

export function formatCredentialDisplayNames(
  providerName: string,
  credentials: ReadonlyArray<{
    row: CredentialRow;
    fallbackName: string;
    numberUnnamed?: boolean;
  }>,
): string[] {
  const aliases = credentials.map(({ row }) => {
    const alias = row.label.trim();
    return !alias ||
      GENERIC_CREDENTIAL_LABELS.has(alias.toLowerCase()) ||
      alias.toLowerCase() === providerName.toLowerCase()
      ? ""
      : alias;
  });
  // Only opted-in providers reserve explicit aliases before generating numbers.
  // A user-named "2" must not collide with the second unnamed account.
  const occupiedAliases = credentials.some(({ numberUnnamed }) => numberUnnamed)
    ? new Set(aliases.filter(Boolean))
    : undefined;
  const counts = new Map<string, number>();
  return credentials.map(({ row, fallbackName, numberUnnamed = false }, index) => {
    const fallbackCategory = fallbackName
      .trim()
      .replace(new RegExp(`^${providerName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*`, "iu"), "")
      .trim()
      .replace(/^\((.*)\)$/u, "$1")
      .trim();
    const aliasKey = aliases[index]!;
    const shouldNumber = Boolean(aliasKey) || numberUnnamed;
    let duplicate = shouldNumber ? (counts.get(aliasKey) ?? 0) + 1 : 1;
    let numberedAlias = duplicate === 1 ? aliasKey : `${aliasKey} ${duplicate}`.trim();
    while (duplicate > 1 && occupiedAliases?.has(numberedAlias)) {
      duplicate += 1;
      numberedAlias = `${aliasKey} ${duplicate}`.trim();
    }
    if (shouldNumber) {
      counts.set(aliasKey, duplicate);
      occupiedAliases?.add(numberedAlias);
    }
    const base = `[${providerName}${numberedAlias ? ` ${numberedAlias}` : ""}]`;
    const category = fallbackCategory ? ` (${fallbackCategory})` : "";
    // Only a provider with several logins marks the one OpenCode uses.
    const active = credentials.length > 1 && row.active;
    return `${base}${category}${active ? " (active)" : ""}`;
  });
}

/** Cached auth maps keyed by the sorted integration id list and the method filter. */
const authCache = new Map<string, AuthCacheEntry>();
/** Changes when the cache is dropped, so a read started before that does not refill it. */
let authCacheGeneration = 0;

/**
 * The database OpenCode keeps its logins in: the one resolved path, or none
 * when `OPENCODE_DB` is `:memory:`. Inside OpenCode it is for diagnostics only
 * (logins are read through OpenCode); the terminal command reads its logins
 * from this file.
 */
export function getCredentialDatabasePaths(): string[] {
  const path = getOpenCodeDbPath();
  return path === ":memory:" ? [] : [path];
}

/**
 * Makes `source` the one reads use until the returned function unbinds it.
 * Unbinding removes only this binding; the last binding still bound wins.
 *
 * Another source brings another set of logins, so changing the one in effect
 * drops what the previous source cached and fences the reads it still has
 * running, exactly as a credential change does.
 */
export function bindCredentialSource(source: CredentialSource): () => void {
  const binding = { source };
  credentialSources.push(binding);
  notifyCredentialsChanged();
  return () => {
    const index = credentialSources.indexOf(binding);
    if (index === -1) return;
    // Removing a binding another one already shadowed changes nothing.
    const wasInEffect = index === credentialSources.length - 1;
    credentialSources.splice(index, 1);
    if (wasInEffect) notifyCredentialsChanged();
  };
}

/**
 * A login changed: drops the cached reads and also disowns the resolves still
 * running, which belong to the previous login.
 */
export function notifyCredentialsChanged(): void {
  credentialEpoch += 1;
  pendingResolves.clear();
  dropCredentialReadCaches();
}

/**
 * Drops cached logins, failed-login entries and the last `list()` error, for a
 * user-forced re-read of the same logins. In-flight resolves stay shared: a
 * second one for the same connection could spend a rotating refresh token twice.
 */
export function dropCredentialReadCaches(): void {
  credentialFailures.clear();
  authCache.clear();
  authCacheGeneration += 1;
  lastListError = undefined;
}

export function getCredentialSourceDiagnostics(): CredentialSourceDiagnostics {
  const source = credentialSources.at(-1)?.source;
  return {
    ...(source ? { state: "bound" as const, kind: source.kind } : { state: "unbound" as const }),
    ...(lastListError ? { lastListError: { ...lastListError } } : {}),
    failures: Array.from(credentialFailures, ([connectionId, failure]) => ({
      integrationId: failure.integrationId,
      connectionId,
      label: failure.label,
      category: failure.category,
      detail: failure.detail,
      at: failure.at,
    })),
  };
}

/**
 * Error text that is safe to show and to store: one sanitized line with
 * JWT-shaped and long opaque strings (tokens) replaced, at most 120 characters.
 */
export function scrubCredentialErrorText(message: string): string {
  // Redact before cutting to length, so a token cut at the limit cannot leave a readable part.
  return sanitizeSingleLineDisplayText(message)
    .replace(/eyJ[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]+)*/gu, "[redacted]")
    .replace(/[A-Za-z0-9_-]{32,}/gu, "[redacted]")
    .slice(0, 120);
}

function credentialErrorDetail(error: unknown): string {
  // The detail reaches quota status, so a path from an OpenCode error is scrubbed here,
  // where every stored failure and list error passes.
  return redactAbsolutePaths(
    scrubCredentialErrorText(error instanceof Error ? error.message : String(error)),
  );
}

type ConnectionSlot =
  | { integrationId: string; connection: CredentialConnection }
  | { integrationId: string; activeFailure: CredentialFailure };

type ResolveOutcome = { value: CredentialValue } | { failure: CredentialFailure };

/** The active connection of one integration id; works for ids OpenCode has not registered. */
async function activeConnectionSlots(
  integration: CredentialIntegration,
  integrationId: string,
  epoch: number,
): Promise<ConnectionSlot[]> {
  try {
    const connection = await integration.connection.active(integrationId);
    // A late lookup for a login that is no longer current proves nothing about
    // the new one, so it neither clears nor records a failure.
    if (epoch === credentialEpoch) credentialFailures.delete(integrationId);
    // An env connection means no stored login; providers apply their own env rules.
    return connection?.type === "credential" ? [{ integrationId, connection }] : [];
  } catch (error) {
    const activeFailure: CredentialFailure = {
      at: Date.now(),
      category: "active_failed",
      detail: credentialErrorDetail(error),
      integrationId,
      label: "",
    };
    if (epoch === credentialEpoch) credentialFailures.set(integrationId, activeFailure);
    return [{ integrationId, activeFailure }];
  }
}

/** The listed rows of the requested ids, plus per id the connection `active()` reports. */
type ListedConnectionSlots = {
  slots: ConnectionSlot[];
  /**
   * Per id: the stored connection `active()` reports, when it read one. For an
   * id `list()` does not show this is its fallback row itself; for a listed id
   * it is looked up separately, and a failed lookup or an active env connection
   * marks none of that id's listed rows.
   */
  activeConnections: Map<string, CredentialConnection>;
};

/**
 * The stored connection `active()` reports for a listed id, without recording
 * anything: a failed lookup or an active env connection only leaves every
 * listed row inactive, instead of marking another row or failing the read.
 */
async function activeListedConnection(
  integration: CredentialIntegration,
  integrationId: string,
): Promise<CredentialConnection | undefined> {
  try {
    const connection = await integration.connection.active(integrationId);
    return connection?.type === "credential" ? connection : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every connection of the requested ids: all of them for ids `list()` shows
 * (registered integrations), the active one for any other id. For listed ids,
 * `active()` also says which of them OpenCode uses.
 */
async function listedConnectionSlots(
  integration: CredentialIntegration,
  integrationIds: readonly string[],
  epoch: number,
): Promise<ListedConnectionSlots> {
  let listed: Map<string, readonly Connection[]> | undefined;
  try {
    const { data } = await integration.list();
    listed = new Map(data.map((info) => [info.id, info.connections]));
    if (epoch === credentialEpoch) lastListError = undefined;
  } catch (error) {
    // One malformed login anywhere makes list() fail; each id's active login still reads.
    if (epoch === credentialEpoch) {
      lastListError = { at: Date.now(), detail: credentialErrorDetail(error) };
    }
  }

  const slots: ConnectionSlot[] = [];
  const activeConnections = new Map<string, CredentialConnection>();
  for (const integrationId of integrationIds) {
    const connections = listed?.get(integrationId);
    if (connections === undefined) {
      for (const slot of await activeConnectionSlots(integration, integrationId, epoch)) {
        slots.push(slot);
        if ("connection" in slot) activeConnections.set(integrationId, slot.connection);
      }
      continue;
    }
    let listedCredentials = 0;
    for (const connection of connections) {
      if (connection.type === "credential") {
        slots.push({ integrationId, connection });
        listedCredentials += 1;
      }
    }
    if (listedCredentials > 0) {
      const active = await activeListedConnection(integration, integrationId);
      if (active) activeConnections.set(integrationId, active);
    }
  }
  return { slots, activeConnections };
}

function recordResolveFailure(
  connection: CredentialConnection,
  failure: Omit<CredentialFailure, "at" | "label">,
): ResolveOutcome {
  // The caller commits this only while its credential epoch is still current.
  return { failure: { ...failure, at: Date.now(), label: connection.label } };
}

/**
 * Resolves one connection (OpenCode may refresh its token). A login that failed
 * less than a minute ago is not resolved again; concurrent reads share one call.
 *
 * Both the remembered failure and the shared promise belong to one credential
 * epoch: an obsolete read neither inherits them nor writes its own outcome into
 * them, so a late failure for the previous login cannot delay the new one.
 */
function resolveCredentialConnection(
  integration: CredentialIntegration,
  integrationId: string,
  connection: CredentialConnection,
  epoch: number,
): Promise<ResolveOutcome> {
  const current = epoch === credentialEpoch;
  const failure = current ? credentialFailures.get(connection.id) : undefined;
  if (failure && Date.now() - failure.at < FAILED_LOGIN_RETRY_MS) {
    return Promise.resolve({ failure });
  }
  const pending = current ? pendingResolves.get(connection.id) : undefined;
  if (pending) return pending;

  const outcome = (async (): Promise<ResolveOutcome> => {
    try {
      const value = await integration.connection.resolve(connection);
      if (value === undefined) {
        return recordResolveFailure(connection, {
          category: "resolve_empty",
          detail: "OpenCode returned no login",
          integrationId,
        });
      }
      return { value };
    } catch (error) {
      return recordResolveFailure(connection, {
        category: "refresh_failed",
        detail: credentialErrorDetail(error),
        integrationId,
      });
    }
  })()
    .then((result) => {
      // The original caller still receives its own outcome; only the epoch that
      // is current now may change what the next read sees.
      if (epoch === credentialEpoch) {
        if ("failure" in result) credentialFailures.set(connection.id, result.failure);
        else credentialFailures.delete(connection.id);
      }
      return result;
    })
    .finally(() => {
      if (epoch === credentialEpoch && pendingResolves.get(connection.id) === outcome) {
        pendingResolves.delete(connection.id);
      }
    });
  if (current) pendingResolves.set(connection.id, outcome);
  return outcome;
}

/** The value resolvers read: metadata fields on top (kept under `metadata` too), `key` as `api`. */
function credentialRowValue(value: CredentialValue): Record<string, unknown> {
  const flattened: Record<string, unknown> = { ...value.metadata, ...value };
  if (flattened.type === "key") flattened.type = "api";
  return flattened;
}

async function credentialRowForSlot(
  integration: CredentialIntegration,
  slot: ConnectionSlot,
  methods: readonly CredentialMethod[] | undefined,
  epoch: number,
): Promise<CredentialRow> {
  if ("activeFailure" in slot) {
    const failure = slot.activeFailure;
    return {
      id: slot.integrationId,
      integrationId: slot.integrationId,
      label: "",
      active: false,
      // A failed active() has no connection, so its method is unknown: a key-only read
      // gets a key-shaped failure, every other read an OAuth-shaped one.
      value: { type: methods && !methods.includes("oauth") ? "api" : "oauth" },
      resolveError: `${failure.category}: ${failure.detail}`,
    };
  }

  const { connection } = slot;
  const outcome = await resolveCredentialConnection(
    integration,
    slot.integrationId,
    connection,
    epoch,
  );
  if ("value" in outcome) {
    return {
      id: connection.id,
      integrationId: slot.integrationId,
      label: connection.label,
      active: false,
      value: credentialRowValue(outcome.value),
    };
  }
  return {
    id: connection.id,
    integrationId: slot.integrationId,
    label: connection.label,
    active: false,
    value: { type: connection.method === "key" ? "api" : "oauth" },
    resolveError: `${outcome.failure.category}: ${outcome.failure.detail}`,
  };
}

/**
 * Resolves the wanted slots into rows and marks the active login: with
 * `activeConnections`, the row holding the connection `active()` reported for
 * its integration id (a failed lookup or an active env connection marks none
 * of that id's rows); without it, the first row of the first requested id that
 * has rows, since a firstOnly read returns one active connection per id.
 */
async function credentialRowsForSlots(
  integration: CredentialIntegration,
  slots: readonly ConnectionSlot[],
  methods: readonly CredentialMethod[] | undefined,
  epoch: number,
  activeConnections?: ReadonlyMap<string, CredentialConnection>,
): Promise<CredentialRow[]> {
  const wanted = slots.filter((slot) => {
    if (!methods || !("connection" in slot)) return true;
    // SDK 2.2 added the host-provided `external` connection method. It is never
    // one of the readable key/OAuth slots, so compare values instead of asking
    // a narrower array whether it includes a wider union.
    return methods.some((method) => method === slot.connection.method);
  });
  const pairs = await Promise.all(
    wanted.map(async (slot) => ({
      slot,
      row: await credentialRowForSlot(integration, slot, methods, epoch),
    })),
  );
  return pairs.map(({ slot, row }, index) => {
    if (!activeConnections) return { ...row, active: index === 0 };
    const activeConnection = activeConnections.get(slot.integrationId);
    return { ...row, active: "connection" in slot && slot.connection.id === activeConnection?.id };
  });
}

/** The credential source backed by the server plugin's `ctx.integration`. */
export function createIntegrationCredentialSource(
  integration: CredentialIntegration,
): CredentialSource {
  return {
    kind: "opencode-integration-api",
    async readRows(request) {
      // Captured before discovery: a login change resets the shared state while
      // this read is still collecting slots, and everything it learns afterwards
      // is already obsolete.
      const epoch = credentialEpoch;
      if (request.firstOnly) {
        const slots: ConnectionSlot[] = [];
        for (const integrationId of request.integrationIds) {
          slots.push(...(await activeConnectionSlots(integration, integrationId, epoch)));
        }
        return credentialRowsForSlots(integration, slots, request.methods, epoch);
      }

      const { slots, activeConnections } = await listedConnectionSlots(
        integration,
        request.integrationIds,
        epoch,
      );
      return credentialRowsForSlots(integration, slots, request.methods, epoch, activeConnections);
    },
  };
}

/**
 * The auth entry resolvers read for a row: its value, plus `resolveError`
 * when OpenCode could not return the login.
 */
export function credentialRowAuthEntry(row: CredentialRow): Record<string, unknown> {
  return row.resolveError === undefined
    ? row.value
    : { ...row.value, resolveError: row.resolveError };
}

/**
 * Map of the first (active) login per requested integration id. With `methods`,
 * an active login using another method is left out without OpenCode resolving it.
 */
export async function readAuthFile(params: {
  integrationIds: readonly string[];
  methods?: readonly CredentialMethod[];
}): Promise<AuthData | null> {
  const rows = await readCredentialRows(params.integrationIds, {
    methods: params.methods,
    firstOnly: true,
  });
  const auth: Record<string, unknown> = {};
  for (const row of rows) {
    if (!(row.integrationId in auth)) auth[row.integrationId] = credentialRowAuthEntry(row);
  }
  return Object.keys(auth).length > 0 ? (auth as AuthData) : null;
}

/**
 * Credential rows of the requested integration ids from the last bound source.
 * Row order depends on the source: the integration API returns request-id
 * order, then OpenCode's connection order (active first, then newest); the
 * database reader returns database order. With no bound source (the TUI) there
 * are none.
 */
export async function readCredentialRows(
  integrationIds: readonly string[],
  options: ReadCredentialRowsOptions = {},
): Promise<CredentialRow[]> {
  const source = credentialSources.at(-1)?.source;
  if (!source) {
    if (!unboundWarningShown) {
      unboundWarningShown = true;
      console.warn("[opencode-quota-gui] credential source is not bound");
    }
    return [];
  }
  return source.readRows({ integrationIds, ...options });
}

function canonicalCredentialValueKey(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalCredentialValueKey(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalCredentialValueKey(nested)}`)
      .join(",")}}`;
  }
  return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * Collapse credential rows that represent the same upstream connection.
 *
 * Rows holding identical credential values are the same connection (e.g. the
 * same workspace key stored under the `opencode-go` integration and its legacy
 * `opencode` alias), and rows under `primaryIntegrationId` take precedence over
 * alias rows so a real credential for another integration that shares the key
 * is not reported as an additional connection. A failed row holds only
 * `{ type }`, so its connection id keeps each failed login a row of its own.
 * Input order is preserved otherwise.
 */
export function selectConnectionCredentialRows(
  rows: readonly CredentialRow[],
  primaryIntegrationId: string,
): CredentialRow[] {
  const primaryRows = rows.filter((row) => row.integrationId === primaryIntegrationId);
  const candidates = primaryRows.length > 0 ? primaryRows : [...rows];
  const seen = new Set<string>();
  const selected: CredentialRow[] = [];
  for (const row of candidates) {
    const key =
      row.resolveError === undefined
        ? canonicalCredentialValueKey(row.value)
        : canonicalCredentialValueKey({ failedConnectionId: row.id, value: row.value });
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(row);
  }
  return selected;
}

/** Key-only rows of an integration family reduced the way OpenCode Go reports them. */
export function selectLegacyApiKeyCredentialRows(
  rows: readonly CredentialRow[],
  params: { integrationIds: readonly string[]; primaryIntegrationId: string },
): CredentialRow[] {
  return selectConnectionCredentialRows(
    rows
      .filter((row) => params.integrationIds.includes(row.integrationId))
      .filter((row) => row.value.type !== "oauth"),
    params.primaryIntegrationId,
  );
}

/**
 * Cached auth reader for frequently triggered code paths (e.g. per-question hooks).
 * This avoids asking OpenCode on every call while keeping login changes visible quickly.
 */
export async function readAuthFileCached(params: {
  maxAgeMs: number;
  integrationIds: readonly string[];
  methods?: readonly CredentialMethod[];
}): Promise<AuthData | null> {
  const maxAgeMs = Math.max(0, params.maxAgeMs);
  const cacheKey = `${[...params.integrationIds].sort().join(",")}|${
    params.methods ? [...params.methods].sort().join(",") : "any"
  }`;
  const cached = authCache.get(cacheKey);
  const now = Date.now();

  if (cached && now - cached.timestamp <= maxAgeMs) {
    return cached.value;
  }

  if (cached?.inFlight) {
    return cached.inFlight;
  }

  const generation = authCacheGeneration;
  const inFlight = (async () => {
    const value = await readAuthFile({
      integrationIds: params.integrationIds,
      methods: params.methods,
    });
    // A login change during the read may make this value stale: return it, but do not cache it.
    if (generation === authCacheGeneration) {
      authCache.set(cacheKey, { timestamp: Date.now(), value });
    }
    return value;
  })();

  authCache.set(cacheKey, {
    timestamp: cached?.timestamp ?? 0,
    value: cached?.value ?? null,
    inFlight,
  });

  try {
    return await inFlight;
  } finally {
    const entry = authCache.get(cacheKey);
    if (entry?.inFlight === inFlight) {
      entry.inFlight = undefined;
    }
  }
}

/** Test helper to clear cached auth state between test cases. */
export function clearReadAuthFileCacheForTests(): void {
  authCache.clear();
  authCacheGeneration += 1;
}
