/**
 * The pure derivation behind every surface: quota cards and usage totals in,
 * rows and marks out.
 *
 * Identity, visibility and order are the contract's own rules, not this
 * module's: a card is hidden through `card-visibility`, a row through
 * `row-visibility`, and both keep the saved order the settings file stores. The
 * numbers and words are the shared product ones (`quota-semantics`, `format`),
 * so a percent in the session header and the same percent in the panel are one
 * computation, not two.
 */

import { orderCardsByPreference } from "../../contracts/card-order.js";
import { isCardHidden, isPresentationDuplicate } from "../../contracts/card-visibility.js";
import type {
  AnalyticsDimension,
  AnalyticsGroupRow,
  AnalyticsGroupSnapshot,
  CostedTokens,
  ProjectActivityRow,
  ProjectSnapshot,
  ProviderCard,
  QuotaCardRow,
  SessionSnapshot,
  Usage,
} from "../../contracts/dashboard.js";
import { orderRowsByPreference } from "../../contracts/row-order.js";
import { effectiveHiddenRowIds } from "../../contracts/row-visibility.js";
import type { TemporalProviderStatus, TemporalStatusSnapshot } from "../../contracts/temporal.js";
import type { UsageActivitySnapshot } from "../../contracts/usage.js";
import { formatTimestamp, type ZoneOffset } from "../../shared/date-format.js";
import { formatExactCount, pluralize } from "../../shared/number-format.js";
import {
  formatApiEquivalentCostText,
  formatModelIdentity,
  formatPercent,
  formatTokenCount,
} from "../../ui/format-no-intl.js";
import {
  type BreakdownSort,
  disambiguatedIdentityLabel,
  entityKey,
  formatCostText,
  identityTitle,
  oppositeDimension,
  sortBreakdownRows,
} from "../../ui/model-analytics.js";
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
  temporalModelPhaseLabel,
  temporalPhaseLabel,
} from "../../ui/temporal-format.js";
import type { ReadFailure } from "../data/rpc.js";
import type { Severity } from "./design.js";
import { clampRingPercent } from "./percent.js";

/** One reported row, as a line. */
export interface RowView {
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
export interface CardView {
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
export interface RingView {
  rowId: string;
  label: string;
  percent: number;
  severity: Severity;
  valueText: string;
  countdown?: string;
}

/** One row of a mark's tooltip: a window when there is one, else any row. */
export interface DetailView {
  rowId: string;
  label: string;
  valueText: string;
  severity: Severity;
  countdown?: string;
}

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
}

/** One bucket of the range's usage. */
export interface BucketView {
  key: string;
  label: string;
  total: string;
  cost: string;
  tokens: number;
}

/** The range's usage, summarised and bucketed. */
export interface UsageView {
  range: string;
  totals: readonly { readonly label: string; readonly value: string }[];
  buckets: readonly BucketView[];
  bucketUnit: "hour" | "day";
  stale: boolean;
  stepCount: number;
  sessionCount: number;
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
export interface QuotaCardsSource {
  readonly providers: { readonly cards: readonly ProviderCard[] };
  /**
   * Last-known values rather than an answer from this poll. Absent means fresh,
   * which is what a hand-built source in a test is.
   */
  readonly stale?: boolean;
}

/** The cards a surface lists: duplicates and hidden ones removed, then ordered. */
export function visibleCards(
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
 * Why a fresh quota answer lists no card, in v1.4.0's own words.
 *
 * This is the dashboard's `describeNoProviders`, ported rather than imported
 * (`74e8fcfd:src/ui/view-model.ts:271-279`): that module builds the app's whole
 * view model, and `src/ui/dashboard-client` comes with it — a module the window's
 * VM has neither `globalThis` nor `Intl` to run. The three branches are the same
 * three: nothing to choose from, nothing enabled, and nothing reported.
 */
export function describeNoProviders(enabledProviders: readonly string[] | "auto"): string {
  if (enabledProviders === "auto") {
    return "No provider accounts are available for this workspace. Check the quota plugin configuration.";
  }
  if (enabledProviders.length === 0) {
    return "No providers are enabled. Turn at least one on under Settings → Advanced, or set providers to automatic.";
  }
  return "The enabled providers reported no accounts for this workspace.";
}

/**
 * Every card the panel draws, with its rows already resolved.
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
 * A read whose last attempt failed draws none either, even though it keeps the
 * answer it had (`./state.ts`): v1.4.0's stale flag was that failure
 * (`74e8fcfd:src/ui/view-model.ts:186-191`), not a flag inside the payload, so
 * the figures survive a failed refresh in the panel alone. The panel still
 * lists all of them, with their staleness and their errors.
 */
export function headerTokens(
  snapshot: QuotaCardsSource,
  preferences: DisplayPreferences,
  hiddenCards: readonly string[],
  hiddenRows: readonly string[],
  failure?: ReadFailure,
): TokenView[] {
  if (failure !== undefined || snapshot.stale === true) return [];
  const tokens: TokenView[] = [];
  for (const card of visibleCards(snapshot.providers.cards, hiddenCards, preferences)) {
    if (card.stale === true || card.errors.length > 0) continue;
    const rows = visibleRows(card, hiddenRows, preferences);
    const details: DetailView[] = rows.map((row) => ({
      rowId: row.rowId,
      label: row.label,
      valueText: rowValueText(row, preferences),
      severity: quotaSeverity(quotaUsedPercent(row)),
      ...(row.countdown === undefined ? {} : { countdown: row.countdown }),
    }));
    const rings: RingView[] = [];
    for (const reference of card.primaryQuotaWindows ?? []) {
      const row = rows.find((candidate) => candidate.rowId === reference.rowId);
      if (row === undefined) continue;
      const percent = rowPercent(row, preferences);
      if (percent === undefined) continue;
      rings.push({
        rowId: row.rowId,
        label: row.label,
        percent,
        severity: quotaSeverity(quotaUsedPercent(row)),
        valueText: rowValueText(row, preferences),
        ...(row.countdown === undefined ? {} : { countdown: row.countdown }),
      });
    }
    const providerLabel = displayName(card);
    const spoken =
      rings.length > 0
        ? `${providerLabel}: ${rings.map((ring) => `${ring.label} ${formatPercent(ring.percent)}`).join(", ")}`
        : `${providerLabel}: ${details[0]?.valueText ?? "open quota"}`;
    tokens.push({
      key: card.cardId,
      providerId: card.providerId,
      providerLabel,
      logoKey: logoFor(card.providerId),
      rings,
      details: rings.length > 0 ? rings.map(toDetail) : details,
      ariaLabel: spoken,
      severity: worstSeverity(rings.length > 0 ? rings : details),
    });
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
  rows: readonly PreviewRowView[];
}

/** How far ahead a transition into Peak is still worth naming in the preview. */
export const PEAK_SOON_WINDOW_MS = 60 * 60 * 1000;

/** One provider's temporal status out of the answer, when it names one. */
export function temporalProvider(
  status: TemporalStatusSnapshot | undefined,
  providerId: string,
): TemporalProviderStatus | undefined {
  return status?.providers.find((provider) => provider.providerId === providerId);
}

/**
 * The peak text beside a card's name, from the same temporal answer the strip's
 * chips read — never from a clock this module re-evaluates.
 *
 * v1.4.0 derived this text itself: "Peak now" when any relevant model was in
 * Peak, and "Peak in Nm" when the earliest transition into Peak was within the
 * hour (`74e8fcfd:src/native/session-header-model.ts:286-301`, `574-588`), with
 * no off-peak commentary. The window's VM has no schedule evaluator and the
 * payload already carries the server's own evaluation of the pinned schedule, so
 * the two facts are read instead of re-derived: the phase the server evaluated
 * at `generatedAtMs` says "Peak now", and the transitions it names supply the
 * countdown, measured from that same instant rather than from whenever this
 * frame was drawn. A transition the answer has already passed is a Peak that has
 * begun, so it says "Peak now" too rather than counting down to a moment in the
 * past. A provider the settings file overrides off keeps no text, exactly as
 * v1.4.0 dropped its peak on the same switch.
 */
export function previewPeakText(
  provider: TemporalProviderStatus | undefined,
  generatedAtMs: number,
  overrides: Readonly<Record<string, boolean>> | undefined,
): string | undefined {
  if (provider === undefined) return undefined;
  if (overrides?.[provider.providerId] === false) return undefined;
  if (provider.phase === "peak") return "Peak now";
  let soonest: number | undefined;
  for (const model of provider.models) {
    const atMs = model.nextChangeAtMs;
    if (model.nextState !== "peak" || atMs === undefined) continue;
    const delta = atMs - generatedAtMs;
    // The answer can predate the transition it names by up to one poll interval;
    // once the stored target has passed, calling it Peak now is truer than
    // printing nothing, which is what v1.4.0 did
    // (`74e8fcfd:src/native/session-header-model.ts:573-588`).
    if (delta <= 0) return "Peak now";
    if (delta > PEAK_SOON_WINDOW_MS) continue;
    if (soonest === undefined || atMs < soonest) soonest = atMs;
  }
  if (soonest !== undefined) return `Peak in ${formatTemporalCountdown(generatedAtMs, soonest)}`;
  // No off-peak commentary, ever: v1.4.0 printed this text only for a Peak the
  // schedule was in or one within the hour
  // (`74e8fcfd:src/native/session-header-model.ts:573-588`), so a provider that
  // is off-peak, mixed or unresolved keeps no text here and says its phase in
  // the strip's own chip instead.
  return undefined;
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
  temporal?: TemporalStatusSnapshot,
): PreviewCardView[] {
  if (snapshot.stale === true) return [];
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
    const peakText =
      temporal === undefined
        ? undefined
        : previewPeakText(
            temporalProvider(temporal, card.providerId),
            temporal.generatedAtMs,
            preferences.temporalProviderOverrides,
          );
    if (peakText !== undefined) view.peakText = peakText;
    cards.push(view);
  }
  return cards;
}

/** The range's usage as the panel's Usage tab draws it. */
export function usageView(
  usage: Usage,
  dateLabel: (ms: number, unit: "hour" | "day") => string,
): UsageView {
  const totals = usage.totals;
  const priced = formatApiEquivalentCostText(
    totals.apiEquivalentCostUsd,
    totals.total,
    totals.upperBound === true,
  );
  return {
    range: usage.range,
    totals: [
      { label: "Total tokens", value: formatTokenCount(totals.total) },
      { label: "Input", value: formatTokenCount(totals.input) },
      { label: "Cache read", value: formatTokenCount(totals.cacheRead) },
      { label: "Cache write", value: formatTokenCount(totals.cacheWrite) },
      { label: "Output", value: formatTokenCount(totals.output) },
      { label: "Reasoning", value: formatTokenCount(totals.reasoning) },
      { label: "Cost", value: priced },
    ],
    buckets: usage.buckets.map((bucket) => ({
      key: `${bucket.startMs}`,
      label: dateLabel(bucket.startMs, usage.bucketUnit),
      total: formatTokenCount(bucket.tokens.total),
      cost: formatApiEquivalentCostText(
        bucket.tokens.apiEquivalentCostUsd,
        bucket.tokens.total,
        bucket.tokens.upperBound === true,
      ),
      tokens: bucket.tokens.total,
    })),
    bucketUnit: usage.bucketUnit,
    stale: usage.stale,
    stepCount: usage.stepCount,
    sessionCount: usage.sessionCount,
  };
}

/**
 * The share of a session's prompt tokens that came from cache, as a percentage
 * of the prompt it replaced: reads against reads plus fresh input.
 */
export function cacheShare(tokens: CostedTokens | undefined): number | undefined {
  if (tokens === undefined) return undefined;
  const prompt = tokens.cacheRead + tokens.input;
  if (prompt <= 0) return undefined;
  return (tokens.cacheRead / prompt) * 100;
}

/* Grouped analytics -------------------------------------------------------- */

/** One labelled figure: a total, a summary pair or a detail line. */
export interface AmountView {
  label: string;
  value: string;
}

/**
 * One grouped analytics row, with the opposite dimension's children under it.
 *
 * The label, the identity rule and the order are the old breakdown's own
 * (`model-analytics`): a provider row is named through the catalog and carries
 * its raw id only when two providers would read alike, and a level is ordered by
 * the figures it shows. Cost is the shared cost text, so `Free`, `Unpriced` and
 * a lower bound read the same here as anywhere else.
 */
export interface GroupRowView {
  /** Unique across both levels: the grouping dimension and the exact identity. */
  key: string;
  label: string;
  /** The exact raw identity, for a hover title. */
  title: string;
  cost: string;
  tokens: string;
  children: readonly GroupRowView[];
}

function groupedRowViews(
  rows: readonly AnalyticsGroupRow[],
  dimension: AnalyticsDimension,
  sort: BreakdownSort,
): GroupRowView[] {
  const peers = rows.map((row) => row.identity);
  const childDimension = oppositeDimension(dimension);
  return sortBreakdownRows(rows, sort).map((row) => ({
    key: entityKey(dimension, row.identity),
    label: disambiguatedIdentityLabel(row.identity, dimension, peers),
    title: identityTitle(row.identity, dimension),
    cost: formatCostText(row.tokens),
    tokens: formatTokenCount(row.tokens.total),
    children: groupedRowViews(row.children, childDimension, sort),
  }));
}

/** One grouped answer's rows, both dimensions and both levels ordered. */
export function groupRows(snapshot: AnalyticsGroupSnapshot, sort: BreakdownSort): GroupRowView[] {
  return groupedRowViews(snapshot.rows, snapshot.dimension, sort);
}

/** The grouped answer's own totals, as the Analytics tab's summary. */
export function groupTotals(snapshot: AnalyticsGroupSnapshot): AmountView[] {
  return [
    { label: "Processed tokens", value: formatExactCount(snapshot.totals.total) },
    { label: "API-equivalent", value: formatCostText(snapshot.totals) },
    { label: "Sessions", value: formatExactCount(snapshot.sessionCount) },
    { label: "Steps", value: formatExactCount(snapshot.stepCount) },
  ];
}

/**
 * One item of a grouped list: a parent row, or one of its children while the
 * parent is open. A flat list is what `ui.virtualList` takes, so the two levels
 * are one array rather than nested lists.
 */
export type GroupItem =
  | {
      readonly kind: "parent";
      readonly key: string;
      readonly row: GroupRowView;
      readonly open: boolean;
    }
  | { readonly kind: "child"; readonly key: string; readonly row: GroupRowView };

export function groupItems(
  rows: readonly GroupRowView[],
  isOpen: (key: string) => boolean,
): GroupItem[] {
  const items: GroupItem[] = [];
  for (const row of rows) {
    const open = isOpen(row.key);
    items.push({ kind: "parent", key: row.key, row, open });
    if (!open) continue;
    for (const child of row.children) {
      items.push({ kind: "child", key: `child|${child.key}`, row: child });
    }
  }
  return items;
}

/* The drilldown ------------------------------------------------------------ */

/** One project the drilldown can open. The old list was name and tokens. */
export interface ProjectRowView {
  key: string;
  name: string;
  tokens: string;
}

export function projectRows(projects: readonly ProjectActivityRow[]): ProjectRowView[] {
  return projects.map((project) => ({
    key: project.projectId,
    name: project.name,
    tokens: formatTokenCount(project.tokens.total),
  }));
}

/** One root session of the open project. */
export interface RootRowView {
  key: string;
  sessionId: string;
  title: string;
  worktree?: string;
  tokens: string;
}

/** The open project: its name, its totals and the roots inside it. */
export interface ProjectLevelView {
  projectId: string;
  name: string;
  /** The worktree basename every root agrees on, exactly as the old page named it. */
  worktree?: string;
  totals: readonly AmountView[];
  roots: readonly RootRowView[];
}

function sharedWorktree(roots: readonly { readonly worktreeLabel?: string }[]): string | undefined {
  const labels: string[] = [];
  for (const root of roots) {
    const label = root.worktreeLabel;
    if (label !== undefined && label.length > 0) labels.push(label);
  }
  if (labels.length === 0) return undefined;
  const [first] = labels;
  return labels.every((label) => label === first) ? first : undefined;
}

export function projectLevel(snapshot: ProjectSnapshot): ProjectLevelView {
  const worktree = sharedWorktree(snapshot.roots);
  return {
    projectId: snapshot.projectId,
    name: snapshot.name,
    ...(worktree === undefined ? {} : { worktree }),
    totals: [
      { label: "Total tokens", value: formatTokenCount(snapshot.totals.total) },
      { label: "API-equivalent", value: formatCostText(snapshot.totals) },
      { label: "Sessions", value: formatExactCount(snapshot.totals.sessionCount) },
    ],
    roots: snapshot.roots.map((root) => ({
      key: root.sessionId,
      sessionId: root.sessionId,
      title: root.title,
      ...(root.worktreeLabel === undefined ? {} : { worktree: root.worktreeLabel }),
      tokens: formatTokenCount(root.tokens.total),
    })),
  };
}

/** One session of the tree, with the identities it used itself. */
export interface SessionNodeView {
  key: string;
  sessionId: string;
  title: string;
  depth: number;
  agent?: string;
  tokens: string;
  steps: string;
  /** Every distinct provider/model/effort this session used, most recent first. */
  models: readonly string[];
  focus: boolean;
}

/** One crumb above the focus session: the project, then each ancestor. */
export interface CrumbView {
  key: string;
  sessionId: string;
  title: string;
}

/** The open session: what it spent, what sits under it and what wrote it. */
export interface SessionLevelView {
  focusSessionId: string;
  title: string;
  projectId: string;
  projectName: string;
  /** The ancestors above the focus session, outermost first; the focus is not a crumb. */
  crumbs: readonly CrumbView[];
  totals: readonly AmountView[];
  nodes: readonly SessionNodeView[];
  stepSemantics: string;
}

export function sessionLevel(snapshot: SessionSnapshot): SessionLevelView {
  const focus = snapshot.breadcrumbs.find((crumb) => crumb.isFocus);
  const share = cacheShare(snapshot.ownSummary);
  return {
    focusSessionId: snapshot.focusSessionId,
    title: focus?.title ?? snapshot.focusSessionId,
    projectId: snapshot.projectId,
    projectName: snapshot.projectName,
    crumbs: snapshot.breadcrumbs
      .filter((crumb) => !crumb.isFocus)
      .map((crumb) => ({ key: crumb.sessionId, sessionId: crumb.sessionId, title: crumb.title })),
    totals: [
      { label: "Own tokens", value: formatTokenCount(snapshot.ownSummary.total) },
      { label: "Steps", value: formatExactCount(snapshot.ownSummary.stepCount) },
      ...(share === undefined ? [] : [{ label: "Cache share", value: formatPercent(share) }]),
      { label: "Subtree tokens", value: formatTokenCount(snapshot.treeTotals.total) },
    ],
    nodes: snapshot.nodes.map((node) => ({
      key: node.sessionId,
      sessionId: node.sessionId,
      title: node.title,
      depth: node.depth,
      ...(node.agent === undefined ? {} : { agent: node.agent }),
      tokens: formatTokenCount(node.ownTokens.total),
      steps: pluralize(node.stepCount, "step"),
      models: node.models.map((identity) => formatModelIdentity(identity)),
      focus: node.sessionId === snapshot.focusSessionId,
    })),
    stepSemantics: snapshot.stepSemantics,
  };
}

/**
 * One item of the recorded-activity list: an account card and the models it
 * names, or a card this read could not cover.
 *
 * `UsageActivitySnapshot` is per account, never per session: the payload says in
 * its own words that attribution to a session is deferred, so the list is
 * labelled as the range's activity and no share of it is charged to the session
 * the drilldown is showing.
 */
export type ActivityItem =
  | {
      readonly kind: "card";
      readonly key: string;
      readonly label: string;
      readonly note: string;
      readonly tokens: string;
      readonly cost: string;
      readonly steps: string;
      readonly open: boolean;
      readonly models: readonly AmountView[];
    }
  | {
      readonly kind: "missing";
      readonly key: string;
      readonly label: string;
      readonly note: string;
    };

const NO_ACTIVITY_CARDS =
  "No account card has activity to read in this range. Nothing was recorded, or no provider reported a card.";

export function activityItems(
  snapshot: UsageActivitySnapshot,
  isOpen: (key: string) => boolean,
): ActivityItem[] {
  const items: ActivityItem[] = [];
  for (const account of snapshot.accounts) {
    if (account.state !== "recorded") {
      items.push({
        kind: "missing",
        key: `missing|${account.accountKey}`,
        label: resolveProviderPresentation(account.providerId).label,
        note:
          account.state === "not-recorded"
            ? "Nothing OpenCode recorded can be scoped to this card."
            : "The activity read did not cover this card.",
      });
      continue;
    }
    const key = `activity|${account.accountKey}`;
    items.push({
      kind: "card",
      key,
      label: resolveProviderPresentation(account.providerId).label,
      note:
        account.scope === "account"
          ? "Recorded for this card, over the range."
          : "Recorded for this provider, over the range: this card could not prove it was the only account.",
      tokens: formatTokenCount(account.tokens.total),
      cost: formatCostText(account.tokens),
      steps: pluralize(account.stepCount, "step"),
      open: isOpen(key),
      models: (account.models ?? []).map((model) => ({
        label: model.modelId,
        value: formatCostText(model.tokens),
      })),
    });
  }
  return items;
}

/** What the activity list says instead of drawing nothing. */
export function activityEmptyNote(snapshot: UsageActivitySnapshot | undefined): string | undefined {
  if (snapshot === undefined || snapshot.accounts.length > 0) return undefined;
  return NO_ACTIVITY_CARDS;
}

/* Temporal peaks ----------------------------------------------------------- */

/** One line of a provider's peak/off-peak tooltip. */
export interface TemporalLineView {
  key: string;
  label: string;
  state: string;
  /** When this model next changes phase, in the window's own words. */
  change?: string;
}

/**
 * One provider's live peak/off-peak state, as the session header's strip shows
 * it.
 *
 * The phase and each model's state are the server's own evaluation of the pinned
 * schedule at the poll it shipped with: this module reads them, it never
 * re-derives a window from a clock. The next change is the transition the
 * payload names, formatted by the caller's clock.
 */
export interface TemporalChipView {
  key: string;
  providerId: string;
  label: string;
  phase: string;
  ariaLabel: string;
  lines: readonly TemporalLineView[];
}

/**
 * A provider's own name and mark, as every peak/off-peak surface draws them.
 *
 * v1.4.0 resolved the mark through its provider catalog and kept the payload's
 * name only where the catalog had none
 * (`74e8fcfd:src/ui/components/temporal-status.tsx:49-53`).
 */
export function temporalProviderIdentity(provider: TemporalProviderStatus): {
  label: string;
  logoKey: string;
} {
  const presentation = resolveProviderPresentation(provider.providerId);
  return {
    label: presentation.label === provider.providerId ? provider.providerLabel : presentation.label,
    logoKey: presentation.logoKey,
  };
}

export function temporalChips(
  status: TemporalStatusSnapshot | undefined,
  overrides: Readonly<Record<string, boolean>> | undefined,
  clock: (ms: number) => string,
): TemporalChipView[] {
  if (status === undefined) return [];
  const chips: TemporalChipView[] = [];
  for (const provider of status.providers) {
    // Discovery decides the default; an explicit visibility override wins, the
    // way the old dashboard's own switch did.
    const override = overrides?.[provider.providerId];
    if (typeof override === "boolean" ? !override : !provider.discovered) continue;
    const { label } = temporalProviderIdentity(provider);
    const phase = temporalPhaseLabel(provider.phase);
    const lines = provider.models.map((model) => ({
      key: model.modelId,
      label: model.modelId,
      state: temporalModelPhaseLabel(model.state),
      ...(model.nextChangeAtMs === undefined ? {} : { change: clock(model.nextChangeAtMs) }),
    }));
    chips.push({
      key: `temporal|${provider.providerId}`,
      providerId: provider.providerId,
      label,
      phase,
      ariaLabel: `${label}: ${phase.toLowerCase()} pricing${
        lines.length === 0 ? "" : `, ${lines.length} ${lines.length === 1 ? "model" : "models"}`
      }`,
      lines,
    });
  }
  return chips;
}
