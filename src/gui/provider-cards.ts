/**
 * Provider card mapping (design spec §6 R17–R20, §8, §9 R38/R51; plan P3
 * step 1).
 *
 * One card per discovered account, plus a provider-scope card when a result
 * carries rows/errors that no account owns. Entries map 1:1 to the four row
 * kinds using the existing accounting formatters; errors are
 * credential-scrubbed before display sanitizing, and unredactable messages
 * become the generic controlled string. Raw `statusDetails`/`rawDetails`/
 * diagnostics are never copied into a payload.
 */
import { orderCardsByPreference } from "../contracts/card-order.js";
import type { PrimaryQuotaWindowRef, ProviderCard, QuotaCardRow } from "../contracts/dashboard.js";
import type { CardId } from "../contracts/identity.js";
import { optionalRowId, rowIdForEntry } from "../contracts/identity.js";
import { orderRowsByPreference } from "../contracts/row-order.js";
import {
  formatAccountingQuantity,
  interpretAccountingRow,
  isCanonicalAccountingDecimal,
} from "../lib/accounting-format.js";
import {
  sanitizeDisplayText,
  sanitizeQuotaToastEntry,
  sanitizeSingleLineDisplayText,
} from "../lib/display-sanitize.js";
import type {
  AccountingPercentageBasis,
  QuotaPercentEntry,
  QuotaProviderAccount,
  QuotaToastEntry,
  QuotaToastError,
} from "../lib/entries.js";
import {
  cloneBankedResetAvailability,
  isBooleanEntry,
  isPercentEntry,
  isQuantityEntry,
  isValueEntry,
} from "../lib/entries.js";
import { formatResetCountdown, isResetTimeDecimals } from "../lib/format-utils.js";
import { scrubCredentialErrorText } from "../lib/opencode-auth.js";
import { getQuotaProviderDisplayLabel } from "../lib/provider-metadata.js";
import { projectQuotaRunway } from "../lib/quota-exhaustion-projection.js";
import {
  buildCardId,
  buildProviderScopeCardId,
  hashQuotaCardIdentity,
  optionalVisibilityRowsFor,
  PROVIDER_SCOPE_IDENTITY_KEY,
  quotaEntryIsHidden,
} from "../lib/quota-identity.js";
import { pacePercentOf } from "../lib/quota-pace.js";
import type { QuotaStatusLiveProbe } from "../lib/quota-render-data.js";
import type { QuotaToastConfig } from "../lib/types.js";
import { primaryQuotaWindowSlots } from "./primary-quota-windows.js";

/** Controlled fallback for unknown/unsafe provider errors (spec §9 R38). */
export const PROVIDER_ERROR_GENERIC_MESSAGE =
  "Provider request failed; check upstream quota diagnostics.";

/** Controlled fallback label when an error label itself is unredactable. */
export const PROVIDER_ERROR_GENERIC_LABEL = "Provider error";

/**
 * Only presentation knobs a card needs. Deliberately not the whole config:
 * `formatStyle`, `onlyCurrentModel`, and the hidden-visibility lists can never
 * change which cards or rows are produced (spec §6 invariant 8).
 */
export interface ProviderCardPreferences {
  accountingDetail: QuotaToastConfig["accountingDetail"];
  resetTimeDecimals?: QuotaToastConfig["resetTimeDecimals"];
  resetTimeSpaced?: QuotaToastConfig["resetTimeSpaced"];
  /**
   * Preferred provider card display order (`dashboard.providerOrder`, legacy).
   * Affects only the sequence of provider cards: listed providers come first in
   * saved order, unlisted providers keep probe order afterward. Ignored while a
   * non-empty `cardOrder` exists. Data, rows, and visibility are untouched.
   */
  providerOrder?: readonly string[];
  /**
   * Preferred card display order (`dashboard.cardOrder`). Non-empty is
   * authoritative: known listed cards come first in saved order and every
   * unlisted/new card keeps backend order, so same-provider siblings stay
   * independent. Affects presentation only.
   */
  cardOrder?: readonly string[];
  /**
   * Sparse per-card row display order (`dashboard.rowOrder`) is presentation
   * only and applied by the UI, native header and Settings surfaces. The card
   * payload keeps provider emission order so legacy aggregate hidden ids keep
   * resolving to the row that was emitted first. It is also the ring order: the
   * card's `primaryQuotaWindows` slots follow this order.
   */
  rowOrder?: Readonly<Record<string, readonly string[]>>;
}

export const UNSCOPED = Symbol("unscoped");
export type SourceKey = string | typeof UNSCOPED;

export function cardSourceKey(
  sourceId: string | undefined,
  accountSourceIds: ReadonlySet<string>,
): SourceKey {
  return sourceId !== undefined && accountSourceIds.has(sourceId) ? sourceId : UNSCOPED;
}

export type MergedProbe = QuotaStatusLiveProbe & {
  retainedSourceIds?: ReadonlySet<string>;
  retainedUnscoped?: boolean;
};

export interface BuildProviderCardsInput {
  probes: readonly MergedProbe[];
  preferences: ProviderCardPreferences;
  nowMs: number;
  /** Provider display label resolver; defaults to the registration table. */
  providerLabel?: (providerId: string) => string;
}

// Raw identities shorter than this are not string-replaced (avoids gutting
// ordinary words); real OpenCode connection ids are longer.
const MIN_SECRET_LENGTH = 4;
const RAI1_RE = /\brai1p?_[A-Za-z0-9._-]*/gu;
// Drive-letter, UNC, and well-known POSIX roots — an outgoing error may never
// carry a filesystem path, and this text cannot be redacted locally.
const ABSOLUTE_PATH_RE =
  /(?:[A-Za-z]:[\\/]|\\\\[^\s\\/]|(?:^|[\s"'=(])\/(?:Users|home|root|var|etc|tmp|opt|mnt|srv|usr|proc|dev|sys)(?:\/|$))/u;

// ---------------------------------------------------------------------------
// Privacy pipeline: credential scrub -> raw-id redaction -> path guard -> controls
// ---------------------------------------------------------------------------

function collectRawIdentities(probe: QuotaStatusLiveProbe): string[] {
  const secrets: string[] = [];
  const push = (value: string | undefined): void => {
    if (value === undefined) return;
    const trimmed = value.trim();
    if (trimmed.length >= MIN_SECRET_LENGTH) secrets.push(trimmed);
  };
  for (const account of probe.result.accounts ?? []) {
    push(account.sourceId);
    push(account.identityKey);
  }
  for (const entry of probe.result.entries) push(entry.accounting.sourceId);
  for (const error of probe.result.errors) push(error.sourceId);
  return [...new Set(secrets)];
}

function redactRawIdentities(text: string, secrets: readonly string[]): string {
  let output = text;
  for (const secret of secrets) {
    output = output.split(secret).join("[redacted]");
  }
  return output.replace(RAI1_RE, "[redacted]");
}

/** `undefined` means unredactable/unknown content; callers use the generic string. */
function safeProviderText(raw: string, secrets: readonly string[]): string | undefined {
  const scrubbed = scrubCredentialErrorText(raw);
  const redacted = redactRawIdentities(scrubbed, secrets);
  if (ABSOLUTE_PATH_RE.test(redacted)) return undefined;
  const display = sanitizeDisplayText(redacted).trim();
  return display ? display : undefined;
}

function mapProviderError(
  error: QuotaToastError,
  secrets: readonly string[],
): ProviderCard["errors"][number] {
  const mapped: ProviderCard["errors"][number] = {
    label: safeProviderText(error.label, secrets) ?? PROVIDER_ERROR_GENERIC_LABEL,
    message: safeProviderText(error.message, secrets) ?? PROVIDER_ERROR_GENERIC_MESSAGE,
  };
  if (error.retryable === true) mapped.retryable = true;
  if (error.retryAtMs !== undefined) mapped.retryAtMs = error.retryAtMs;
  if (error.attemptOutcome !== undefined) mapped.attemptOutcome = error.attemptOutcome;
  if (error.kind !== undefined) mapped.kind = error.kind;
  if (error.failureCategory !== undefined) mapped.failureCategory = error.failureCategory;
  return mapped;
}

// ---------------------------------------------------------------------------
// Entry -> row mapping
// ---------------------------------------------------------------------------

function applyResetFields(
  row: QuotaCardRow,
  entry: QuotaToastEntry,
  preferences: ProviderCardPreferences,
): void {
  if (!entry.resetTimeIso) return;
  row.resetAtIso = entry.resetTimeIso;
  row.countdown = formatResetCountdown(
    entry.resetTimeIso,
    isResetTimeDecimals(preferences.resetTimeDecimals)
      ? { compactRounded: true, decimals: preferences.resetTimeDecimals }
      : { spaced: preferences.resetTimeSpaced },
  );
}

function applyRunway(row: QuotaCardRow, entry: QuotaPercentEntry, nowMs: number): void {
  const runway =
    entry.runway ??
    projectQuotaRunway({
      percentRemaining: entry.percentRemaining,
      fixedWindow: entry.fixedWindow,
      resetTimeIso: entry.resetTimeIso,
      nowMs,
    });
  if (runway) row.runway = { ...runway };
}

function detailRowsFor(basis: AccountingPercentageBasis): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const add = (label: string, fact: AccountingPercentageBasis["used"]): void => {
    if (!fact || !isCanonicalAccountingDecimal(fact.quantity.decimal)) return;
    rows.push({ label, value: formatAccountingQuantity(fact.quantity) });
  };
  add("Used", basis.used);
  add("Limit", basis.limit);
  add("Remaining", basis.remaining);
  return rows;
}

/**
 * Whether the row's basis belongs in the value-badge tooltip rather than under
 * the row. The entry opts in (`basisInBadge`); no accounting-detail preference
 * gates it, because a tooltip costs the card no space and the preference only
 * decides which amounts the card face shows.
 */
function badgeDetailsFor(entry: QuotaPercentEntry): { label: string; value: string }[] {
  if (entry.basisInBadge !== true || !entry.basis) return [];
  return detailRowsFor(entry.basis);
}

/**
 * The canonical label for an entry. `interpretAccountingRow` formats a
 * quantity eagerly, and a provider-supplied non-canonical decimal would throw;
 * fall back to the raw display name so one malformed row cannot fail a read.
 *
 * GUI cards drop a trailing colon (and the whitespace around it) because the
 * label renders before its value, not as a prompt. Provider/TUI labels and the
 * underlying accounting label are untouched.
 */
function normalizeRowLabel(label: string): string {
  return sanitizeSingleLineDisplayText(label)
    .replace(/\s*:\s*$/u, "")
    .trimEnd();
}

function labelForEntry(entry: QuotaToastEntry): string {
  try {
    return normalizeRowLabel(interpretAccountingRow(entry, { booleanWording: "semantic" }).label);
  } catch {
    const fallback = entry.metricLabel?.trim() || entry.label?.trim() || entry.name;
    return normalizeRowLabel(fallback);
  }
}

function mapEntryRow(params: {
  entry: QuotaToastEntry;
  cardId: CardId;
  preferences: ProviderCardPreferences;
  nowMs: number;
}): { row: QuotaCardRow; sanitizedEntry: QuotaToastEntry } {
  const { cardId, preferences, nowMs } = params;
  const entry = sanitizeQuotaToastEntry(params.entry);
  const row: QuotaCardRow = {
    rowId: rowIdForEntry(cardId, entry),
    label: labelForEntry(entry),
    kind: "value",
    resultType: entry.accounting.resultType,
  };
  if (entry.semantic) row.metric = { ...entry.semantic.metric };
  if (entry.info !== undefined) row.info = entry.info;
  if (isValueEntry(entry) && entry.bankedResets) {
    row.bankedResets = cloneBankedResetAvailability(entry.bankedResets);
  }

  if (isPercentEntry(entry)) {
    row.kind = "percent";
    if (Number.isFinite(entry.percentRemaining)) {
      row.percentRemaining = entry.percentRemaining;
      row.percentUsed = 100 - entry.percentRemaining;
    }
    applyResetFields(row, entry, preferences);
    applyRunway(row, entry, nowMs);
    const pacePercent = pacePercentOf(entry, nowMs);
    if (pacePercent !== undefined) row.pacePercent = pacePercent;
    // An opted-in row keeps its amounts in the badge tooltip only; every other
    // provider keeps the standalone detail rows.
    const badgeDetails = badgeDetailsFor(entry);
    if (badgeDetails.length > 0) {
      row.badgeDetails = badgeDetails;
    } else if (preferences.accountingDetail === "detailed" && entry.basis) {
      const detailRows = detailRowsFor(entry.basis);
      if (detailRows.length > 0) row.detailRows = detailRows;
    }
    return { row, sanitizedEntry: entry };
  }

  applyResetFields(row, entry, preferences);
  if (isValueEntry(entry)) {
    row.kind = "value";
    row.value = entry.value;
  } else if (isQuantityEntry(entry)) {
    row.kind = "quantity";
    row.quantity = { decimal: entry.quantity.decimal, unit: { ...entry.quantity.unit } };
  } else if (isBooleanEntry(entry)) {
    row.kind = "boolean";
    row.booleanValue = entry.value;
  }
  return { row, sanitizedEntry: entry };
}

/**
 * Each row's position in the card's effective display order, aligned with
 * `rows`.
 *
 * This is the exact rule the Quota card, the native preview and Settings apply
 * (`orderRowsByPreference`), so a ring can never disagree with the row it names.
 * The saved order is sparse: listed rows come first, every other row keeps
 * emission position after them, and an absent order keeps emission order.
 */
function displayPositionsFor(
  rows: readonly QuotaCardRow[],
  rowOrder: readonly string[] | undefined,
  controls: ProviderCard["visibilityRows"],
): (number | undefined)[] {
  const ordered = orderRowsByPreference(rows, rowOrder, (row) => row.rowId, controls ?? []);
  const positionByRowId = new Map(ordered.map((row, index) => [row.rowId, index] as const));
  return rows.map((row) => positionByRowId.get(row.rowId));
}

/**
 * Rows are deduplicated by `rowId`: two entries that resolve to the same typed
 * key (a provider metadata gap the provider must fix with `semantic`/`rowKey`)
 * never produce duplicate DOM ids. The first occurrence in emission order wins.
 */
function mapEntryRows(params: {
  entries: readonly QuotaToastEntry[];
  providerId: string;
  cardId: CardId;
  preferences: ProviderCardPreferences;
  nowMs: number;
}): {
  rows: QuotaCardRow[];
  primaryQuotaWindows: PrimaryQuotaWindowRef[];
  visibilityRows: ProviderCard["visibilityRows"];
} {
  const rows: QuotaCardRow[] = [];
  const keptEntries: QuotaToastEntry[] = [];
  const seen = new Set<string>();
  for (const entry of params.entries) {
    const { row, sanitizedEntry } = mapEntryRow({
      entry,
      cardId: params.cardId,
      preferences: params.preferences,
      nowMs: params.nowMs,
    });
    if (seen.has(row.rowId)) continue;
    seen.add(row.rowId);
    rows.push(row);
    keptEntries.push(sanitizedEntry);
  }
  const visibilityRows = optionalVisibilityRowsFor(params.providerId, params.cardId, rows);
  // Ring order is the row order: the server resolves the saved order here, so no
  // surface has to decide which window is outermost.
  const displayPositions = displayPositionsFor(
    rows,
    params.preferences.rowOrder?.[params.cardId],
    visibilityRows,
  );
  // Ring tracks come from the windows this card actually kept, packed from the
  // outermost track, so the slots are read after deduplication.
  const primaryQuotaWindows: PrimaryQuotaWindowRef[] = [];
  for (const [index, slot] of primaryQuotaWindowSlots(
    params.providerId,
    keptEntries,
    displayPositions,
  ).entries()) {
    const row = rows[index];
    if (slot === undefined || row === undefined) continue;
    primaryQuotaWindows.push({ rowId: row.rowId, slot });
  }
  primaryQuotaWindows.sort((left, right) => left.slot - right.slot);
  return { rows, primaryQuotaWindows, visibilityRows };
}

/** The stable row id an optional declared row carries once the provider emits it. */
export function optionalValueRowId(
  cardId: CardId,
  rowKey: string,
  resultType: QuotaCardRow["resultType"],
): QuotaCardRow["rowId"] {
  return optionalRowId(cardId, rowKey, resultType, "value");
}

export { quotaEntryIsHidden };

function latestObservedAtIso(entries: readonly QuotaToastEntry[]): string | undefined {
  let latest: string | undefined;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    const iso = entry.accounting.observedAtIso;
    if (iso === undefined) continue;
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed) || parsed <= latestMs) continue;
    latestMs = parsed;
    latest = iso;
  }
  return latest;
}

// ---------------------------------------------------------------------------
// Card assembly
// ---------------------------------------------------------------------------

function dedupeAccounts(accounts: readonly QuotaProviderAccount[]): QuotaProviderAccount[] {
  const seen = new Set<string>();
  const output: QuotaProviderAccount[] = [];
  for (const account of accounts) {
    if (seen.has(account.sourceId)) continue;
    seen.add(account.sourceId);
    output.push(account);
  }
  return output;
}

function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function finishCard(
  card: ProviderCard,
  mapped: ReturnType<typeof mapEntryRows>,
  entries: readonly QuotaToastEntry[],
): ProviderCard {
  if (mapped.primaryQuotaWindows.length > 0) {
    card.primaryQuotaWindows = mapped.primaryQuotaWindows;
  }
  if (mapped.visibilityRows) card.visibilityRows = mapped.visibilityRows;
  const observedAtIso = latestObservedAtIso(entries);
  if (observedAtIso) card.observedAtIso = observedAtIso;
  return card;
}

function buildProviderCard(params: {
  providerId: string;
  providerLabel: string;
  providerScopeId: CardId;
  providerScopeHash: string;
  /** Display-only plan for a provider-scope card with no account descriptor. */
  planLabel?: string;
  entries: readonly QuotaToastEntry[];
  errors: readonly QuotaToastError[];
  secrets: readonly string[];
  preferences: ProviderCardPreferences;
  nowMs: number;
}): ProviderCard {
  const cardId = buildProviderScopeCardId(params.providerId);
  const mapped = mapEntryRows({
    entries: params.entries,
    providerId: params.providerId,
    cardId,
    preferences: params.preferences,
    nowMs: params.nowMs,
  });
  const planLabel = params.planLabel ? sanitizeSingleLineDisplayText(params.planLabel).trim() : "";
  const card: ProviderCard = {
    cardId,
    providerId: params.providerId,
    providerLabel: params.providerLabel,
    providerScopeId: params.providerScopeId,
    providerScopeHash: params.providerScopeHash,
    ...(planLabel ? { planLabel } : {}),
    labelSource: "provider",
    rows: mapped.rows,
    errors: params.errors.map((error) => mapProviderError(error, params.secrets)),
  };
  return finishCard(card, mapped, params.entries);
}

function buildAccountCard(params: {
  providerId: string;
  providerLabel: string;
  providerScopeId: CardId;
  providerScopeHash: string;
  account: QuotaProviderAccount;
  accountIndex: number;
  /**
   * Card id this account's card stands in for on every list, when the provider
   * proved another account of the same billing group represents it instead.
   */
  duplicateOf?: CardId;
  entries: readonly QuotaToastEntry[];
  errors: readonly QuotaToastError[];
  secrets: readonly string[];
  preferences: ProviderCardPreferences;
  nowMs: number;
}): ProviderCard {
  const identityKey = params.account.identityKey?.trim()
    ? params.account.identityKey
    : params.account.sourceId;
  const cardId = buildCardId(params.providerId, identityKey);
  const rawLabel = params.account.label?.trim();
  const sanitizedLabel = rawLabel ? sanitizeSingleLineDisplayText(rawLabel) : "";
  const planLabel = params.account.planLabel
    ? sanitizeSingleLineDisplayText(params.account.planLabel).trim()
    : "";
  const sourceLabel = params.account.sourceLabel
    ? sanitizeSingleLineDisplayText(params.account.sourceLabel).trim()
    : "";
  const mapped = mapEntryRows({
    entries: params.entries,
    providerId: params.providerId,
    cardId,
    preferences: params.preferences,
    nowMs: params.nowMs,
  });
  const card: ProviderCard = {
    cardId,
    providerId: params.providerId,
    providerLabel: params.providerLabel,
    providerScopeId: params.providerScopeId,
    providerScopeHash: params.providerScopeHash,
    // Display-only fallback numbering; never an identity input.
    accountLabel: sanitizedLabel || `Account ${params.accountIndex + 1}`,
    ...(planLabel ? { planLabel } : {}),
    // Settings-only: which of the user's own connections this card is.
    ...(sourceLabel ? { accountSourceLabel: sourceLabel } : {}),
    ...(params.duplicateOf !== undefined && params.duplicateOf !== cardId
      ? { presentation: { duplicateOf: params.duplicateOf } }
      : {}),
    labelSource: sanitizedLabel ? "connection" : "account",
    rows: mapped.rows,
    errors: params.errors.map((error) => mapProviderError(error, params.secrets)),
  };
  return finishCard(card, mapped, params.entries);
}

/**
 * Resolve each account's presentation hint to the card id it is replaced by.
 *
 * A hint survives only when it names another account of this same result, that
 * account carries no hint of its own (one hop, never a chain) and the two cards
 * differ. Anything else is dropped, so a malformed hint can never hide every
 * card of a provider.
 */
function duplicateCardIds(
  providerId: string,
  accounts: readonly QuotaProviderAccount[],
): Map<string, CardId> {
  const bySourceId = new Map(accounts.map((account) => [account.sourceId, account] as const));
  const resolved = new Map<string, CardId>();
  for (const account of accounts) {
    const targetSourceId = account.duplicateOfSourceId;
    if (targetSourceId === undefined || targetSourceId === account.sourceId) continue;
    const shown = bySourceId.get(targetSourceId);
    if (shown === undefined || shown.duplicateOfSourceId !== undefined) continue;
    const shownIdentityKey = shown.identityKey?.trim() ? shown.identityKey : shown.sourceId;
    const duplicateOf = buildCardId(providerId, shownIdentityKey);
    const ownIdentityKey = account.identityKey?.trim() ? account.identityKey : account.sourceId;
    if (duplicateOf === buildCardId(providerId, ownIdentityKey)) continue;
    resolved.set(account.sourceId, duplicateOf);
  }
  return resolved;
}

/**
 * One card per discovered account (zero-entry and failed ones included) plus a
 * provider-scope card for unscoped content or when no account was discovered.
 * Cards are assembled in probe (provider-registration) order, then ordered for
 * display after assembly: a non-empty cardOrder is authoritative, otherwise the
 * legacy providerOrder keeps provider groups stable. Provider-level failures
 * never invent an account.
 */
export function buildProviderCards(input: BuildProviderCardsInput): ProviderCard[] {
  const labelFor = input.providerLabel ?? getQuotaProviderDisplayLabel;
  const cards: ProviderCard[] = [];
  const seenCardIds = new Set<CardId>();

  for (const probe of input.probes) {
    const providerId = probe.providerId;
    const providerLabel = sanitizeSingleLineDisplayText(labelFor(providerId));
    const providerScopeId = buildProviderScopeCardId(providerId);
    const providerScopeHash = hashQuotaCardIdentity(providerId, PROVIDER_SCOPE_IDENTITY_KEY);
    const accounts = dedupeAccounts(probe.result.accounts ?? []);
    const accountSourceIds = new Set(accounts.map((account) => account.sourceId));
    const duplicateOfBySourceId = duplicateCardIds(providerId, accounts);
    const secrets = collectRawIdentities(probe);
    const preferences = input.preferences;
    const nowMs = input.nowMs;

    const entriesBySource = new Map<string, QuotaToastEntry[]>();
    const errorsBySource = new Map<string, QuotaToastError[]>();
    const unscopedEntries: QuotaToastEntry[] = [];
    const unscopedErrors: QuotaToastError[] = [];

    for (const entry of probe.result.entries) {
      const sourceId = entry.accounting.sourceId;
      if (cardSourceKey(sourceId, accountSourceIds) !== UNSCOPED && sourceId !== undefined) {
        pushInto(entriesBySource, sourceId, entry);
      } else {
        unscopedEntries.push(entry);
      }
    }
    for (const error of probe.result.errors) {
      const sourceId = error.sourceId;
      if (cardSourceKey(sourceId, accountSourceIds) !== UNSCOPED && sourceId !== undefined) {
        pushInto(errorsBySource, sourceId, error);
      } else {
        unscopedErrors.push(error);
      }
    }

    const hasUnscopedContent = unscopedEntries.length > 0 || unscopedErrors.length > 0;
    if (hasUnscopedContent || (accounts.length === 0 && probe.result.attempted)) {
      const card = buildProviderCard({
        providerId,
        providerLabel,
        providerScopeId,
        providerScopeHash,
        // A plan belongs to this card only when the provider has no account cards of its own.
        planLabel: accounts.length === 0 ? probe.result.planLabel : undefined,
        entries: unscopedEntries,
        errors: unscopedErrors,
        secrets,
        preferences,
        nowMs,
      });
      if (probe.retainedUnscoped) card.stale = true;
      if (!seenCardIds.has(card.cardId)) {
        seenCardIds.add(card.cardId);
        cards.push(card);
      }
    }

    for (const [accountIndex, account] of accounts.entries()) {
      const duplicateOf = duplicateOfBySourceId.get(account.sourceId);
      const card = buildAccountCard({
        providerId,
        providerLabel,
        providerScopeId,
        providerScopeHash,
        account,
        accountIndex,
        ...(duplicateOf === undefined ? {} : { duplicateOf }),
        entries: entriesBySource.get(account.sourceId) ?? [],
        errors: errorsBySource.get(account.sourceId) ?? [],
        secrets,
        preferences,
        nowMs,
      });
      if (probe.retainedSourceIds?.has(account.sourceId)) card.stale = true;
      if (seenCardIds.has(card.cardId)) continue;
      seenCardIds.add(card.cardId);
      cards.push(card);
    }
  }

  return orderCardsByPreference(
    cards,
    input.preferences.cardOrder,
    input.preferences.providerOrder,
  );
}
