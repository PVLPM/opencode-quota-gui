/**
 * The pure derivation behind the native surfaces: quota cards in, rows and
 * marks out.
 *
 * Identity, visibility and order are the contract's own rules, not this
 * module's: a card is hidden through `card-visibility`, a row through
 * `row-visibility`, and both keep the saved order the settings file stores. The
 * numbers and words are the shared product ones (`quota-semantics`, `format`),
 * so a percent in the session header and the same percent in a settings row are
 * one computation, not two.
 */

import { orderCardsByPreference } from "../../contracts/card-order.js";
import { isCardHidden, isPresentationDuplicate } from "../../contracts/card-visibility.js";
import type {
  PrimaryQuotaWindowSlot,
  ProviderCard,
  QuotaCardRow,
} from "../../contracts/dashboard.js";
import { isPrimaryQuotaWindowResultType } from "../../contracts/dashboard.js";
import { orderRowsByPreference } from "../../contracts/row-order.js";
import { effectiveHiddenRowIds } from "../../contracts/row-visibility.js";
import type { TemporalProviderStatus, TemporalStatusSnapshot } from "../../contracts/temporal.js";
import { formatTimestamp, type ZoneOffset } from "../../shared/date-format.js";
import { formatPercent } from "../../ui/format-no-intl.js";
import { resolveProviderPresentation } from "../../ui/provider-catalog.js";
import {
  accountLabelDisambiguates,
  type DisplayPreferences,
  inlineAccountLabel,
  quotaSeverity,
  quotaUsedPercent,
  rowPercent,
  rowValueText,
} from "../../ui/quota-semantics.js";
import {
  formatTemporalCountdown,
  temporalModelNextChange,
  temporalModelStateAt,
} from "../../ui/temporal-format.js";
import type { Severity } from "./design.js";
import { clampRingPercent } from "./percent.js";

/** One reported row, as a line. */
interface RowView {
  /** Unique within the panel: a row id repeats across cards. */
  key: string;
  rowId: string;
  label: string;
  info?: string;
  valueText: string;
  percent?: number;
  severity: Severity;
  countdown?: string;
  detail: readonly { readonly label: string; readonly value: string }[];
}

/** One provider card. */
interface CardView {
  cardId: string;
  providerId: string;
  providerLabel: string;
  /** The plugin icon file for this provider's mark. */
  logoKey: string;
  /** Plan and account, when either adds something to the provider name. */
  accounts?: string;
  stale: boolean;
  rows: readonly RowView[];
  /** Every failure this card reports, as one readable line each. */
  errors: readonly string[];
}

/** One concentric primary window, for the session header's rings. */
interface RingView {
  rowId: string;
  /** The server's ring track: 0 outer, 1 middle, 2 inner. */
  slot: PrimaryQuotaWindowSlot;
  label: string;
  percent: number;
  severity: Severity;
  valueText: string;
  countdown?: string;
}

/** One row of a mark's tooltip: a window when there is one, else any row. */
interface DetailView {
  rowId: string;
  label: string;
  valueText: string;
  severity: Severity;
  countdown?: string;
}

/**
 * A provider's pricing peak, as its mark's dot shows it: inside Peak now, or a
 * Peak starting within the hour. Nothing at all outside those two.
 */
export type HeaderPeak = "now" | "soon";

/** One provider's mark in the session header. */
export interface TokenView {
  key: string;
  providerId: string;
  providerLabel: string;
  logoKey: string;
  rings: readonly RingView[];
  /**
   * What the mark names: its rings when the server packed any, else every row
   * it reports — a credit balance included, so a provider without a plan window
   * still says something instead of showing a bare logo.
   */
  details: readonly DetailView[];
  /** The token's accessible name: what it stands for, spoken. */
  ariaLabel: string;
  /** The worst band among its rings, so the mark carries the state. */
  severity: Severity;
  /** The provider's pricing peak, when the temporal answer proves one. */
  peak?: HeaderPeak;
}

/** A provider's mark name: its catalog logo key, else the neutral fallback. */
function logoFor(providerId: string): string {
  return resolveProviderPresentation(providerId).logoKey;
}

function displayName(card: ProviderCard): string {
  return card.providerLabel.length > 0
    ? card.providerLabel
    : resolveProviderPresentation(card.providerId).label;
}

function accountsLine(card: ProviderCard): string | undefined {
  const parts: string[] = [];
  const plan = card.planLabel?.trim();
  if (plan !== undefined && plan.length > 0) parts.push(plan);
  const account = card.accountLabel?.trim();
  if (
    account !== undefined &&
    account.length > 0 &&
    accountLabelDisambiguates(displayName(card), account)
  ) {
    parts.push(account);
  }
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** What both quota answers carry: the card list a panel or a strip draws. */
interface QuotaCardsSource {
  readonly providers: { readonly cards: readonly ProviderCard[] };
  /**
   * Last-known values rather than an answer from this poll. Absent means fresh,
   * which is what a hand-built source in a test is.
   */
  readonly stale?: boolean;
  /** The pricing schedule the answer evaluated, for a mark's peak dot. */
  readonly temporal?: TemporalStatusSnapshot;
}

/** The cards a surface lists: duplicates and hidden ones removed, then ordered. */
function visibleCards(
  cards: readonly ProviderCard[],
  hiddenCards: readonly string[],
  preferences: DisplayPreferences,
): ProviderCard[] {
  const shown = cards.filter((card) => !isPresentationDuplicate(card));
  const hidden = new Set(hiddenCards);
  const filtered = hidden.size === 0 ? shown : shown.filter((card) => !isCardHidden(card, hidden));
  return orderCardsByPreference(filtered, preferences.cardOrder, preferences.providerOrder);
}

/**
 * One card's rows: hidden ones removed, then in the saved order.
 *
 * The card's own `visibilityRows` are the controls both halves read. A provider
 * that renders one field in two shapes emits two ids for it, and the saved hide
 * or saved order names whichever shape it was saved under: without the alias set
 * the other shape survives the hide and stays where the provider put it
 * (`row-visibility`, `row-order`; v1.4.0 passed them to both halves too,
 * `74e8fcfd:src/native/session-header-model.ts:233-245`).
 */
function visibleRows(
  card: ProviderCard,
  hiddenRows: readonly string[],
  preferences: DisplayPreferences,
): QuotaCardRow[] {
  const rows = card.rows;
  const controls = card.visibilityRows ?? [];
  const hidden =
    hiddenRows.length === 0
      ? new Set<string>()
      : effectiveHiddenRowIds(
          rows.map((row) => row.rowId),
          hiddenRows,
          controls,
        );
  const shown = hidden.size === 0 ? [...rows] : rows.filter((row) => !hidden.has(row.rowId));
  // The saved order is sparse per card: a card it does not name keeps the
  // order the provider emitted.
  return orderRowsByPreference(
    shown,
    preferences.rowOrder?.[card.cardId],
    (row) => row.rowId,
    controls,
  );
}

/**
 * The expiry v1.4.0 printed for a banked reset's known expiry, as the detail
 * lines a pressed row discloses.
 *
 * `Expires 23/11/2026, 23:05:04` is that dashboard's own wording
 * (`74e8fcfd:src/ui/components/quota-card.tsx:103-108`), and it dates the credit
 * in the payload's host zone like every other date. A credit with no expiry
 * (`null`) or an unreadable one is not invented here: v1.4.0 said "No expiry" or
 * "Expiry unknown", which is a state of the row, not a date.
 */
function expiryLines(
  row: QuotaCardRow,
  offsetAt: ZoneOffset,
): { readonly label: string; readonly value: string }[] {
  const credits = row.bankedResets?.credits ?? [];
  const lines: { label: string; value: string }[] = [];
  for (const credit of credits) {
    if (typeof credit.expiresAtIso !== "string") continue;
    const expiresAtMs = Date.parse(credit.expiresAtIso);
    if (!Number.isFinite(expiresAtMs)) continue;
    const title = credit.title?.trim();
    const label = title !== undefined && title.length > 0 ? `${title} expires` : "Expires";
    lines.push({ label, value: formatTimestamp(expiresAtMs, offsetAt) });
  }
  return lines;
}

function rowView(
  card: ProviderCard,
  row: QuotaCardRow,
  preferences: DisplayPreferences,
  offsetAt: ZoneOffset,
): RowView {
  const percent = rowPercent(row, preferences);
  return {
    key: `${card.cardId}|${row.rowId}`,
    rowId: row.rowId,
    label: row.label,
    ...(row.info === undefined ? {} : { info: row.info }),
    valueText: rowValueText(row, preferences),
    ...(percent === undefined ? {} : { percent }),
    severity: quotaSeverity(quotaUsedPercent(row)),
    ...(row.countdown === undefined ? {} : { countdown: row.countdown }),
    detail: [...(row.detailRows ?? []), ...expiryLines(row, offsetAt)],
  };
}

/**
 * Every card the settings page counts, with its rows already resolved.
 *
 * `offsetAt` is the zone the payload dates are written in, for the one date a
 * card carries: a banked reset's expiry.
 */
export function quotaCards(
  snapshot: QuotaCardsSource,
  preferences: DisplayPreferences,
  hiddenCards: readonly string[],
  hiddenRows: readonly string[],
  offsetAt: ZoneOffset,
): CardView[] {
  return visibleCards(snapshot.providers.cards, hiddenCards, preferences).map((card) => {
    const accounts = accountsLine(card);
    return {
      cardId: card.cardId,
      providerId: card.providerId,
      providerLabel: displayName(card),
      logoKey: logoFor(card.providerId),
      ...(accounts === undefined ? {} : { accounts }),
      stale: card.stale === true,
      rows: visibleRows(card, hiddenRows, preferences).map((row) =>
        rowView(card, row, preferences, offsetAt),
      ),
      errors: card.errors.map((error) => `${error.label}: ${error.message}`),
    };
  });
}

function isRingSlot(value: number): value is PrimaryQuotaWindowSlot {
  return value === 0 || value === 1 || value === 2;
}

/** Ring tracks in paint order, so a packed position is never a cast. */
const SLOT_BY_POSITION = [0, 1, 2] as const satisfies readonly PrimaryQuotaWindowSlot[];

/**
 * A ring row's displayed percentage, or nothing when the row may not ring.
 *
 * The server's reference names an existing allowance row, but a malformed one
 * could name a spend, balance or auxiliary row: the same result-type guard the
 * DTO uses is repeated here, as 1.4.0's `isRingPercentRow` did
 * (`74e8fcfd:src/native/session-header-model.ts:135-146`), so a reference can
 * never turn a non-window percentage into a ring.
 */
function ringPercent(row: QuotaCardRow, preferences: DisplayPreferences): number | undefined {
  if (row.kind !== "percent" || !isPrimaryQuotaWindowResultType(row.resultType)) return undefined;
  return rowPercent(row, preferences);
}

/** The accessible peak copy: the dot has no words of its own. */
function peakAriaLabel(peak: HeaderPeak): string {
  return peak === "now" ? "Peak now" : "Peak within an hour";
}

/**
 * A token's accessible name, in 1.4.0's order
 * (`74e8fcfd:src/native/session-header-model.ts:203-231`): the provider, its
 * plan and the account when that adds something, then each ring's figure with
 * the reader's mode and its severity, then the Peak.
 */
function cardAriaLabel(
  card: ProviderCard,
  providerLabel: string,
  rings: readonly RingView[],
  preferences: DisplayPreferences,
  peak: HeaderPeak | undefined,
): string {
  const identity = [
    providerLabel,
    card.planLabel,
    accountLabelDisambiguates(providerLabel, card.accountLabel) ? card.accountLabel : undefined,
  ]
    .filter((value): value is string => value !== undefined && value.trim().length > 0)
    .join(", ");
  const ringText =
    rings.length === 0
      ? "Quota details in preview"
      : rings
          .map((ring) => {
            const severity =
              ring.severity === "healthy"
                ? ""
                : `, ${ring.severity === "critical" ? "critical" : "warning"}`;
            return `${ring.label} ${formatPercent(ring.percent)} ${preferences.percentMode}${severity}`;
          })
          .join("; ");
  const peakText = peak === undefined ? "" : peakAriaLabel(peak);
  return [identity, ringText, peakText].filter(Boolean).join(". ");
}

/**
 * A card's rings, packed outermost inward over the rows that survive
 * visibility.
 *
 * Membership comes only from the server's references: each names an existing
 * allowance row, and the client never decides from a label, an ordinal or
 * current utilization that a percentage is a plan window. References are read
 * in server-slot order; a reference the user hid, one naming a row this card no
 * longer reports, and a malformed one (out-of-range slot, repeated row or slot)
 * holds no track. What survives is then packed from the outermost track inward
 * with none empty between, as v1.4.0 packed it
 * (`74e8fcfd:src/native/session-header-model.ts:190-200`): hiding the outer
 * window moves the rest outward instead of leaving a hole.
 */
function primaryRings(
  card: ProviderCard,
  rows: readonly QuotaCardRow[],
  preferences: DisplayPreferences,
): RingView[] {
  const references = card.primaryQuotaWindows;
  if (references === undefined || references.length === 0) return [];
  const rings: RingView[] = [];
  const seenRows = new Set<string>();
  const seenSlots = new Set<PrimaryQuotaWindowSlot>();
  for (const reference of [...references].sort((left, right) => left.slot - right.slot)) {
    // Claim both identities before resolution: a malformed duplicate cannot
    // steal another reference's place in the server's ring order.
    if (
      !isRingSlot(reference.slot) ||
      seenRows.has(reference.rowId) ||
      seenSlots.has(reference.slot)
    ) {
      continue;
    }
    seenRows.add(reference.rowId);
    seenSlots.add(reference.slot);
    const row = rows.find((candidate) => candidate.rowId === reference.rowId);
    if (row === undefined) continue;
    const percent = ringPercent(row, preferences);
    if (percent === undefined) continue;
    const slot = SLOT_BY_POSITION[rings.length];
    if (slot === undefined) break;
    rings.push({
      rowId: row.rowId,
      slot,
      label: row.label,
      percent,
      severity: quotaSeverity(quotaUsedPercent(row)),
      valueText: rowValueText(row, preferences),
      ...(row.countdown === undefined ? {} : { countdown: row.countdown }),
    });
  }
  return rings;
}

/**
 * The session header's marks: one per visible card.
 *
 * A ring exists only where the server packed a `primaryQuotaWindows` reference
 * to an existing allowance row, so the strip never guesses that a percentage is
 * a plan window. A card with no such row keeps its mark and reveals the panel
 * like any other: an absent ring is "no defensible primary window", never an
 * empty quota.
 *
 * The eligibility is v1.4.0's, the same one `previewCards` applies
 * (`74e8fcfd:src/native/session-header-model.ts:534-539`, `:554`): a stale
 * answer draws no mark at all — last-known values are never dressed as this
 * poll's figures — and neither does a card whose own answer is stale or failing.
 * A read error alone is not staleness: 1.4.0 kept an otherwise fresh snapshot
 * when a re-read failed (`74e8fcfd:src/native/session-header-source.ts:104-112`,
 * "A read error alone does not invalidate an otherwise fresh snapshot"), so the
 * error is not an input here at all.
 */
export function headerTokens(
  snapshot: QuotaCardsSource,
  preferences: DisplayPreferences,
  hiddenCards: readonly string[],
  hiddenRows: readonly string[],
  nowMs: number,
): TokenView[] {
  if (snapshot.stale === true) return [];
  const temporal = snapshot.temporal;
  const tokens: TokenView[] = [];
  for (const card of visibleCards(snapshot.providers.cards, hiddenCards, preferences)) {
    if (card.stale === true || card.errors.length > 0) continue;
    const rows = visibleRows(card, hiddenRows, preferences);
    // 1.4.0 gave a token only to a card with a meaningful percentage row
    // (`74e8fcfd:src/native/session-header-model.ts:500-504`): one that reports
    // only a balance belongs in the full panel, not in the strip.
    if (previewPercentRows(card, preferences, hiddenRows).length === 0) continue;
    const details: DetailView[] = rows.map((row) => ({
      rowId: row.rowId,
      label: row.label,
      valueText: rowValueText(row, preferences),
      severity: quotaSeverity(quotaUsedPercent(row)),
      ...(row.countdown === undefined ? {} : { countdown: row.countdown }),
    }));
    const rings = primaryRings(card, rows, preferences);
    const peak =
      temporal === undefined
        ? undefined
        : peakState(
            temporalProvider(temporal, card.providerId),
            nowMs,
            preferences.temporalProviderOverrides,
          );
    const providerLabel = displayName(card);
    const token: TokenView = {
      key: card.cardId,
      providerId: card.providerId,
      providerLabel,
      logoKey: logoFor(card.providerId),
      rings,
      details: rings.length > 0 ? rings.map(toDetail) : details,
      ariaLabel: cardAriaLabel(card, providerLabel, rings, preferences, peak?.peak),
      severity: worstSeverity(rings.length > 0 ? rings : details),
    };
    if (peak !== undefined) token.peak = peak.peak;
    tokens.push(token);
  }
  return tokens;
}

/** A ring as the tooltip's own line. */
function toDetail(ring: RingView): DetailView {
  return {
    rowId: ring.rowId,
    label: ring.label,
    valueText: ring.valueText,
    severity: ring.severity,
    ...(ring.countdown === undefined ? {} : { countdown: ring.countdown }),
  };
}

/** The most serious band among the lines, for the mark's own tone. */
function worstSeverity(lines: readonly { readonly severity: Severity }[]): Severity {
  if (lines.some((line) => line.severity === "critical")) return "critical";
  if (lines.some((line) => line.severity === "warning")) return "warning";
  return "healthy";
}

/* The combined preview ------------------------------------------------------ */

/**
 * One row of the combined preview: a percentage row a card reports, including
 * the auxiliary allowances the rings have no track for.
 *
 * `percent` is what the row's bar draws — clamped into the 0–100 a track takes,
 * like the ring's — while `valueText` stays the shared row text, so a row that
 * reports outside the range still says its own figure.
 */
export interface PreviewRowView {
  rowId: string;
  label: string;
  valueText: string;
  percent: number;
  severity: Severity;
  /** The reset context the shared card projection already formatted. */
  countdown?: string;
  /**
   * Elapsed share of the row's window, 0–100, copied from the card row's
   * `pacePercent`; the even-use mark sits here on a used bar and at its
   * complement on a remaining bar. Absent when the row carries no pace.
   */
  pacePercent?: number;
}

/**
 * One card of the combined preview: the head v1.4.0 gave it — mark, name, plan,
 * account and its peak text — then every percentage row it stands for.
 */
export interface PreviewCardView {
  /** Unique within the preview: the card's own id. */
  key: string;
  providerId: string;
  providerLabel: string;
  /** The plugin icon file this provider's mark draws. */
  logoKey: string;
  planLabel?: string;
  /** The account, only when it adds something the provider name does not say. */
  accountLabel?: string;
  /** "Peak now" or "Peak in 42m"; nothing at all outside a Peak. */
  peakText?: string;
  /** The band the peak text stands for, so its ink follows the state. */
  peak?: HeaderPeak;
  rows: readonly PreviewRowView[];
}

/** How far ahead a transition into Peak is still worth naming in the preview. */
const PEAK_SOON_WINDOW_MS = 60 * 60 * 1000;

/** One provider's temporal status out of the answer, when it names one. */
function temporalProvider(
  status: TemporalStatusSnapshot | undefined,
  providerId: string,
): TemporalProviderStatus | undefined {
  return status?.providers.find((provider) => provider.providerId === providerId);
}

/** A provider's peak state, and the instant it begins when that is still ahead. */
export interface PeakState {
  peak: HeaderPeak;
  /** The transition's instant, only when `peak` is `"soon"`. */
  atMs?: number;
}

/**
 * The peak state beside a card's name, measured against the current time.
 *
 * v1.4.0 derived this itself from the schedule: a Peak when any relevant model
 * was in Peak at that instant, and a soon Peak when the earliest transition into
 * one was within the hour (`74e8fcfd:src/native/session-header-model.ts:286-301`,
 * `574-588`), with no off-peak commentary. The payload's exact windows are
 * evaluated at `nowMs` through the shared helpers, and the server's own next
 * transition fills in beyond them, so a Peak that began or ended after the poll
 * still reads right; the hour is measured from `nowMs`, never from the poll.
 * A provider the settings file switches off has no state at all, exactly as
 * v1.4.0 dropped its peak on the same switch.
 */
export function peakState(
  provider: TemporalProviderStatus | undefined,
  nowMs: number,
  overrides: Readonly<Record<string, boolean>> | undefined,
): PeakState | undefined {
  if (provider === undefined) return undefined;
  if (overrides?.[provider.providerId] === false) return undefined;
  let soonest: number | undefined;
  let peakNow = false;
  for (const model of provider.models) {
    if (temporalModelStateAt(model, nowMs).state === "peak") peakNow = true;
    const next = temporalModelNextChange(model, nowMs);
    if (next === undefined || next.phase !== "peak") continue;
    const delta = next.atMs - nowMs;
    // A transition the answer has already passed is a Peak that has begun:
    // calling it Peak now is truer than counting down to a moment in the past.
    if (delta <= 0) return { peak: "now" };
    if (delta > PEAK_SOON_WINDOW_MS) continue;
    if (soonest === undefined || next.atMs < soonest) soonest = next.atMs;
  }
  // Red wins: any model in Peak makes the dot red even if another is soon.
  if (peakNow) return { peak: "now" };
  return soonest === undefined ? undefined : { peak: "soon", atMs: soonest };
}

/** The words a peak state gets: none at all off-peak. */
export function peakText(state: PeakState | undefined, nowMs: number): string | undefined {
  if (state === undefined) return undefined;
  // A target the answer has already passed is a Peak that began inside the
  // poll it was measured at: Peak now is truer than counting down to the past
  // (`74e8fcfd:src/native/session-header-model.ts:573-588`).
  if (state.peak === "now" || state.atMs === undefined || state.atMs <= nowMs) return "Peak now";
  return `Peak in ${formatTemporalCountdown(nowMs, state.atMs)}`;
}

/**
 * The first instant after `nowMs` at which a peak dot or text could change:
 * a model's next transition, or an hour before one that starts a Peak.
 *
 * It is what the strip's one timer waits for: at that instant the state
 * recomputed from the same answer differs, so one redraw is enough, and the
 * redraw re-arms for the boundary after it.
 */
export function nextPeakUpdateAt(
  status: TemporalStatusSnapshot | undefined,
  overrides: Readonly<Record<string, boolean>> | undefined,
  nowMs: number,
): number | undefined {
  if (status === undefined) return undefined;
  let earliest: number | undefined;
  const consider = (atMs: number | undefined) => {
    if (atMs === undefined || atMs <= nowMs) return;
    if (earliest === undefined || atMs < earliest) earliest = atMs;
  };
  for (const provider of status.providers) {
    if (overrides?.[provider.providerId] === false) continue;
    for (const model of provider.models) {
      const next = temporalModelNextChange(model, nowMs);
      if (next === undefined) continue;
      // The state itself changes here, and one hour earlier the soon window
      // opens if the destination is a Peak.
      consider(next.atMs);
      if (next.phase === "peak") consider(next.atMs - PEAK_SOON_WINDOW_MS);
    }
  }
  return earliest;
}

/**
 * The peak text of one provider, measured at `nowMs`.
 *
 * Kept as the provider-in, text-out form the preview tests pin; `headerTokens`
 * reads the same `peakState` for the mark's dot.
 */
export function previewPeakText(
  provider: TemporalProviderStatus | undefined,
  nowMs: number,
  overrides: Readonly<Record<string, boolean>> | undefined,
): string | undefined {
  return peakText(peakState(provider, nowMs, overrides), nowMs);
}

/**
 * Every meaningful percentage row of one card, in draw order.
 *
 * This is v1.4.0's `previewPercentRows` (`74e8fcfd:src/native/session-header-model.ts:233-245`):
 * the rows the card draws after the hidden ones are removed and the saved order
 * is applied, filtered to entries whose own percent the reader's mode can show.
 * A row without a ring is included — a secondary allowance, a budget or a
 * monthly credit belongs in the preview even when no track draws it.
 */
function previewPercentRows(
  card: ProviderCard,
  preferences: DisplayPreferences,
  hiddenRows: readonly string[],
): PreviewRowView[] {
  const rows: PreviewRowView[] = [];
  for (const row of visibleRows(card, hiddenRows, preferences)) {
    if (row.kind !== "percent") continue;
    const percent = rowPercent(row, preferences);
    if (percent === undefined) continue;
    rows.push({
      rowId: row.rowId,
      label: row.label,
      valueText: rowValueText(row, preferences),
      percent: clampRingPercent(percent),
      severity: quotaSeverity(quotaUsedPercent(row)),
      ...(row.countdown === undefined ? {} : { countdown: row.countdown }),
      ...(row.pacePercent === undefined ? {} : { pacePercent: row.pacePercent }),
    });
  }
  return rows;
}

/**
 * The cards the combined preview lists, in the strip's own card order.
 *
 * The eligibility is v1.4.0's, ported rather than re-decided
 * (`74e8fcfd:src/native/session-header-model.ts:495-529`, `:551`): a stale
 * answer builds no card at all — its numbers are last-known, never this poll's
 * (`:539`) — a hidden card is not listed, neither is one whose own answer is
 * stale or failing, and neither is a card that reports no meaningful percentage
 * row — that one belongs in the full panel only. A card with no classified
 * primary window keeps its section with zero rings, which is why nothing here
 * reads `primaryQuotaWindows`.
 */
export function previewCards(
  snapshot: QuotaCardsSource,
  preferences: DisplayPreferences,
  hiddenCards: readonly string[],
  hiddenRows: readonly string[],
  nowMs: number,
): PreviewCardView[] {
  if (snapshot.stale === true) return [];
  const temporal = snapshot.temporal;
  const cards: PreviewCardView[] = [];
  for (const card of visibleCards(snapshot.providers.cards, hiddenCards, preferences)) {
    if (card.stale === true || card.errors.length > 0) continue;
    const rows = previewPercentRows(card, preferences, hiddenRows);
    if (rows.length === 0) continue;
    const providerLabel = displayName(card);
    const view: PreviewCardView = {
      key: card.cardId,
      providerId: card.providerId,
      providerLabel,
      logoKey: logoFor(card.providerId),
      rows,
    };
    const plan = card.planLabel?.trim();
    if (plan !== undefined && plan.length > 0) view.planLabel = plan;
    const account = card.accountLabel?.trim();
    // One stored login is named after its provider, so printing both would say
    // the same words twice (`quota-semantics`: display only, never identity).
    if (
      account !== undefined &&
      account.length > 0 &&
      accountLabelDisambiguates(providerLabel, account)
    ) {
      view.accountLabel = inlineAccountLabel(providerLabel, account);
    }
    const peak =
      temporal === undefined
        ? undefined
        : peakState(
            temporalProvider(temporal, card.providerId),
            nowMs,
            preferences.temporalProviderOverrides,
          );
    const text = peakText(peak, nowMs);
    if (text !== undefined) view.peakText = text;
    if (peak !== undefined) view.peak = peak.peak;
    cards.push(view);
  }
  return cards;
}
