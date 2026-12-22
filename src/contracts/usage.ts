/**
 * Usage view contracts (v1.4.0). Browser-safe: no Node, no DOM, no `src/lib`.
 *
 * Three quantities are kept strictly separate:
 * 1. provider-observed quota change (`UsageInterval.burnPercentPoints`),
 * 2. recorded invocation activity (`UsageActivity.tokens`),
 * 3. the estimated attribution of (1) to (2) (`estimatedBurnPercentPoints`).
 *
 * Percentages are stored and transported as *remaining* percent; the UI flips
 * to *used* at render time from the existing `percentDisplayMode` preference.
 * See USAGE_IMPLEMENTATION.md for the semantics behind every field.
 */
import type { AccountingMetric, CostedTokens, UtcOffsetSpan } from "./dashboard.js";
import type { CardId, RowId } from "./identity.js";

export const USAGE_RANGE_KEYS = ["current", "24h", "7d", "30d", "lifetime"] as const;
export type UsageRangeKey = (typeof USAGE_RANGE_KEYS)[number];

const USAGE_RANGE_NAMES: ReadonlySet<unknown> = new Set<unknown>(USAGE_RANGE_KEYS);
export function isUsageRangeKey(value: unknown): value is UsageRangeKey {
  return USAGE_RANGE_NAMES.has(value);
}

export interface UsageQuery {
  range: UsageRangeKey;
}

/** Where a measurement came from. */
export type UsageSource = "opencode-poll" | "codex-import";

/**
 * The opt-in external harnesses whose local history can be imported (D10).
 *
 * One definition serves the persisted store, the RPC/HTTP contract and the
 * dashboard parsers, so a new harness cannot drift between them.
 */
export const USAGE_IMPORT_HARNESSES = ["claude-code", "codex"] as const;
export type UsageImportHarness = (typeof USAGE_IMPORT_HARNESSES)[number];

/**
 * The quota provider whose card one harness's own recorded activity bills: a
 * Claude Code transcript is billed by the Claude Agent subscription, a Codex
 * rollout by the OpenAI plan. It is the reviewed billing association in
 * `src/gui/usage-attribution.ts` (`claude-agent` owns `claude-code`, `openai`
 * owns `codex`), and it is not the provider that *prices* an imported row
 * (`USAGE_IMPORT_PROVIDER_IDS` in `src/lib/usage-store.ts`: `anthropic`,
 * `openai`), which answers a different question.
 */
export const USAGE_HARNESS_QUOTA_PROVIDER: Readonly<Record<UsageImportHarness, string>> = {
  "claude-code": "claude-agent",
  codex: "openai",
};

const USAGE_IMPORT_HARNESS_NAMES: ReadonlySet<unknown> = new Set<unknown>(USAGE_IMPORT_HARNESSES);

export function isUsageImportHarness(value: unknown): value is UsageImportHarness {
  return USAGE_IMPORT_HARNESS_NAMES.has(value);
}

/**
 * How a measurement was obtained. `provider-observed` is a provider quota
 * reading; `locally-estimated` is computed by this plugin (for example
 * Cursor's local cost estimate) and is never a provider measurement.
 */
export type UsageMeasurementKind = "provider-observed" | "locally-estimated";

/** A provider-supplied absolute reset timestamp versus a relative estimate. */
export type UsageResetPrecision = "exact" | "estimated";

/**
 * One stored run: one or more consecutive identical successful measurements of
 * the same series and epoch. `startMs` is the first sample, `endMs` the last
 * (equal for a single sample). A flat run is observed evidence of no change.
 */
export interface UsagePoint {
  startMs: number;
  endMs: number;
  remainingPercent: number;
  sampleCount: number;
  /** Provider reset boundary supplied with this measurement, when any. */
  resetAtMs?: number;
  source: UsageSource;
}

/**
 * Boundary between two points that makes them incomparable.
 * - `reset`: a scheduled reset proven by the observations.
 * - `replenished`: remaining rose without a proven reset (refill, manual or
 *   banked reset, provider correction).
 * - `identity-change`: unit, capacity or plan changed.
 * - `uncertain`: identity cannot be established from the evidence.
 */
export type UsageBoundaryKind = "reset" | "replenished" | "identity-change" | "uncertain";

/**
 * The part of a window's identity an `identity-change` boundary changed.
 * - `plan`: the plan reported for the window changed.
 * - `capacity`: the window's limit or unit changed.
 */
export type UsageIdentityChange = "plan" | "capacity";

/**
 * Relation of `points[i]` to `points[i + 1]` (same length as `points - 1`).
 * - `observed`: continuously monitored; draw a solid step.
 * - `unobserved`: comparable endpoints but monitoring was interrupted; draw a
 *   dashed neutral connector. The trajectory in between is unknown.
 * - `boundary`: incomparable endpoints; draw disconnected segments and a
 *   marker. `atMs` is present only when the provider evidence fixes the time,
 *   and `change` only on an `identity-change` whose part is known.
 */
export type UsageLink =
  | { kind: "observed" }
  | { kind: "unobserved" }
  | {
      kind: "boundary";
      boundary: UsageBoundaryKind;
      atMs?: number;
      change?: UsageIdentityChange;
    };

/** Why some or all of an interval's observed burn is not attributed. */
export type UsageUnattributedReason =
  | "no-activity"
  | "ambiguous-account"
  | "unpriced"
  | "zero-weight"
  | "unobserved-interval"
  /** Matching-provider activity exists but has no model identity, so its share cannot be priced. */
  | "unidentified-activity";

/** One provider/model/effort identity as recorded. `effort` absent = unknown. */
export interface UsageModelKey {
  providerId: string;
  modelId: string;
  effort?: string;
}

/** Recorded activity of one model/effort identity inside an interval or range. */
export interface UsageActivity {
  /** Index into `UsageSnapshot.models`. */
  model: number;
  tokens: CostedTokens;
  stepCount: number;
  /** Estimated share of observed burn, in percentage points; absent when not attributed. */
  estimatedBurnPercentPoints?: number;
  source: UsageSource | "claude-code-import";
}

/**
 * One inspectable interval between consecutive points `fromPoint` and
 * `fromPoint + 1`, or a flat run itself (`fromPoint === toPoint`).
 */
export interface UsageInterval {
  fromPoint: number;
  toPoint: number;
  startMs: number;
  endMs: number;
  previousRemainingPercent: number;
  currentRemainingPercent: number;
  link: UsageLink["kind"];
  /** Observed decrease in percentage points; `null` across a boundary. */
  burnPercentPoints: number | null;
  attributedBurnPercentPoints: number;
  unattributedBurnPercentPoints: number;
  unattributedReason?: UsageUnattributedReason;
  /**
   * Conflicting stored evidence at this exact time. Present on a flat run's
   * interval (`fromPoint === toPoint`); the run is uncertain there, so clients
   * keep the measured endpoints but draw a conflict marker and not a solid span.
   */
  conflictAtMs?: number;
  activity: UsageActivity[];
}

export interface UsageCoverage {
  firstObservedAtMs?: number;
  lastObservedAtMs?: number;
  /** Total length of continuously observed time inside the axis span. */
  observedMs: number;
  sampleCount: number;
}

/** One quota window of one account. */
export interface UsageWindowSeries {
  rowId: RowId;
  label: string;
  metric?: AccountingMetric;
  measurement: UsageMeasurementKind;
  /** Full requested axis span; for `current` the current epoch of this window. */
  axis: { startMs: number; endMs: number };
  coverage: UsageCoverage;
  points: UsagePoint[];
  links: UsageLink[];
  intervals: UsageInterval[];
  /**
   * Conflicting stored evidence that falls inside an included point span.
   * Carried independently of intervals so a zero-duration (lone) run can still
   * expose its conflict marker and keyboard-inspection unit.
   */
  conflicts?: { atMs: number }[];
  totals: {
    observedBurnPercentPoints: number;
    attributedBurnPercentPoints: number;
    unattributedBurnPercentPoints: number;
  };
  /** Model-first breakdown for this window and range. */
  breakdown: UsageBreakdownRow[];
}

/** Model row with expandable effort children. */
export interface UsageBreakdownRow {
  providerId: string;
  modelId: string;
  tokens: CostedTokens;
  stepCount: number;
  estimatedBurnPercentPoints?: number;
  efforts: {
    effort?: string;
    tokens: CostedTokens;
    stepCount: number;
    estimatedBurnPercentPoints?: number;
  }[];
}

export interface UsageAccount {
  /** Card id for polled accounts, an opaque import scope for imported ones. */
  accountKey: CardId | string;
  providerId: string;
  providerLabel: string;
  planLabel?: string;
  accountLabel?: string;
  source: UsageSource;
  windows: UsageWindowSeries[];
}

/**
 * Activity imported from another harness, read over the requested range and
 * deliberately independent of quota-window intervals. It is recorded evidence,
 * never attributed to OpenCode quota burn and never merged into
 * `UsageWindowSeries.breakdown`.
 */
export interface UsageImportedActivity {
  harness: UsageImportHarness;
  /** Requested span this activity was read over. */
  span: { startMs: number; endMs: number };
  /** Model-first totals. `estimatedBurnPercentPoints` is never set here. */
  models: UsageBreakdownRow[];
  totals: CostedTokens;
  stepCount: number;
  /** Some tokens are unpriced or unknown; any cost is therefore partial. */
  incomplete: boolean;
}

export interface UsageSnapshot {
  generatedAtMs: number;
  range: UsageRangeKey;
  timeZone: string;
  /**
   * Additive: the zone's offsets across every instant this answer dates — each
   * window's axis, and the stored extent `lifetime` spans — so a client without
   * `Intl` can place them on the server's calendar. Sorted by `fromMs`; every
   * earlier instant takes the first entry and every later one the last. Absent
   * on a server older than this field, where a client falls back to the window's
   * own offset. See `UtcOffsetSpan` (`./dashboard.ts:291-294`).
   */
  utcOffsets?: UtcOffsetSpan[];
  /** Requested span for finite ranges; per-window `axis` for `current`. */
  span?: { startMs: number; endMs: number };
  accounts: UsageAccount[];
  models: UsageModelKey[];
  /** Imported harnesses enabled and their last import outcome. */
  imports: {
    harness: UsageImportHarness;
    enabled: boolean;
    lastImportedAtMs?: number;
    status: "disabled" | "ok" | "unavailable" | "error";
  }[];
  /**
   * Priced recorded activity per enabled imported harness, outside attribution.
   *
   * Absent: this read does not carry imported activity. The chart read stays on
   * the stored quota history alone, so imported activity arrives with
   * `UsageActivitySnapshot` (D13). A client that renders it always takes it from
   * the enrichment read.
   */
  importedActivity?: UsageImportedActivity[];
  /** Activity history unavailable (analytics not ready); quota history still valid. */
  activityUnavailable?: true;
  /** An existing usage-history database could not be read (not a fresh install). */
  historyUnavailable?: true;
}

/**
 * Recorded-activity enrichment (v1.4.0 acceptance round 3, D13). Browser-safe.
 *
 * A second, independent read. `usage()` answers from the stored quota history
 * alone and paints immediately; this snapshot adds the recorded tokens and
 * their API-equivalent cost afterwards, from the analytics worker interval
 * query and the importer's own priced activity. It allocates nothing: model
 * attribution stays deferred (D7.2), so every number here is an observed
 * quantity shown *beside* quota consumption, never its cause.
 *
 * Totals are per account card (or per provider scope when the card cannot prove
 * it was the provider's only account), computed once over the union of that
 * provider's window axes, so overlapping quota windows are never summed. The
 * card total groups the provider's usage: the local recorder's activity and the
 * imported harness activity that bills the same provider are one total, while
 * an import no card of that provider exists for stays in its own harness
 * section.
 */
export type UsageActivityScope = "account" | "provider";

/**
 * One recorder whose activity a card total counts. The Usage view groups usage
 * per provider, not per harness (owner decision), so the plugin's own recorder
 * and the imported harness that bills the same provider merge into one number;
 * a harness is named only when its imported history actually contributed inside
 * that card's own span.
 */
export type UsageActivitySource = "opencode" | UsageImportHarness;

/**
 * One model's recorded tokens inside an interval. A recorded quantity, never a
 * share of the observed change: model attribution is deferred (D7.2), so these
 * rows list what was recorded beside the burn and never explain it.
 */
export interface UsageActivityModelTotals {
  modelId: string;
  /** The billing provider, omitted when the model was recorded under several. */
  providerId?: string;
  tokens: CostedTokens;
  stepCount: number;
}

/** Recorded activity of one interval of one quota window. */
export interface UsageActivityIntervalTotals {
  /** Ordinal of the interval inside that window's `UsageWindowSeries.intervals`. */
  index: number;
  startMs: number;
  endMs: number;
  tokens: CostedTokens;
  stepCount: number;
  /** Some tokens are unpriced or have no model identity; any cost is partial. */
  incomplete: boolean;
  /**
   * Recorded tokens of a billing provider whose model id is empty or unknown.
   * They are included in `tokens.total` and cannot be priced.
   */
  unidentifiedTokens?: number;
  /**
   * The same interval's recorded tokens per model, heaviest first, models with
   * no tokens omitted. `tokens.total` sums these rows exactly once; tokens
   * whose model id was never recorded stay in `unidentifiedTokens`.
   */
  models?: UsageActivityModelTotals[];
}

/** One quota window's interval totals, for the chart tooltip. */
export interface UsageActivityWindowTotals {
  rowId: RowId;
  /**
   * Ordinal of the billing pool this window draws on, within its card. Windows
   * with the same ordinal share one allowance (a subscription's five-hour and
   * weekly limits); different ordinals are separate pools (a Vibe allowance
   * beside a Studio API budget). A model-scoped window that narrows a broader
   * one joins that broader pool. Absent from payloads recorded before pools
   * were reported, where every window is treated as its own unknown pool.
   */
  pool?: number;
  intervals: UsageActivityIntervalTotals[];
}

export interface UsageAccountActivityRecorded {
  accountKey: CardId | string;
  providerId: string;
  state: "recorded";
  /**
   * `account` only while this card was the provider's sole observed account for
   * the whole span; otherwise `provider`, whose totals cover every account.
   */
  scope: UsageActivityScope;
  /**
   * Every recorder whose activity `tokens` counts, in a stable order: the local
   * recorder first, then the imported harnesses. Usage groups per provider, so
   * the harness that bills this card's provider is part of the same total, and
   * only sources that actually contributed inside this card's span are named.
   */
  sources: UsageActivitySource[];
  /** Recorded activity over the range, counted once. Never a quota allocation. */
  tokens: CostedTokens;
  /**
   * Recorded tokens of a billing provider whose model id is empty or unknown.
   * They are counted beside `tokens.total` (the token stack cannot name their
   * kind) and can never be priced.
   */
  unidentifiedTokens?: number;
  stepCount: number;
  /** Some tokens are unpriced or unidentified, so any cost is partial. */
  incomplete: boolean;
  /**
   * The provider's one model list: models merged across every contributing
   * source by model identity, heaviest first, with tokens and API-equivalent
   * cost per row. Absent when no model recorded tokens; `unidentifiedTokens`
   * carries the rest of the total. Never a quota share (D7.2).
   */
  models?: UsageActivityModelTotals[];
  /**
   * A source that bills this card but was not fully read: an enabled harness
   * whose imported read failed or did not align, or `opencode` when the local
   * index did not certify the card's span. The total then counts only what
   * answered, and this field lets the card say so instead of falling silent.
   */
  unavailableHarnesses?: UsageActivitySource[];
  /**
   * The numbers are the last known ones, recorded at this instant by an earlier
   * read: this read could not certify this card (its worker answer failed, or
   * its span was not covered), so it keeps what was recorded instead of going
   * blank. The card marks them busy and names the failure; the next read that
   * certifies the card replaces them.
   */
  retainedAtMs?: number;
  /**
   * A global index sync that can still complete this card is pending or
   * running: the numbers are what answered so far, and the card marks them
   * busy instead of naming the missing source unreadable. Absent once the sync
   * settled, whether it completed or failed.
   */
  syncing?: boolean;
  windows: UsageActivityWindowTotals[];
}

export interface UsageAccountActivityMissing {
  accountKey: CardId | string;
  providerId: string;
  /**
   * `not-recorded`: nothing OpenCode recorded can be scoped to this card (an
   * imported quota series, or a row no OpenCode runtime provider bills).
   * `unavailable`: the analytics read failed or did not certify its coverage.
   * Neither is zero activity.
   */
  state: "not-recorded" | "unavailable";
}

export type UsageAccountActivity = UsageAccountActivityRecorded | UsageAccountActivityMissing;

export interface UsageActivitySnapshot {
  generatedAtMs: number;
  range: UsageRangeKey;
  timeZone: string;
  /** Requested span for finite ranges; the union of the cards' axes for `current`. */
  span?: { startMs: number; endMs: number };
  /** One entry per account card of the same range; matched by `accountKey`. */
  accounts: UsageAccountActivity[];
  /** Imported harness switches and last outcome, carried for the section header. */
  imports: UsageSnapshot["imports"];
  /**
   * Imported Claude Code / Codex activity over the read's span. A card of the
   * harness's quota provider already counts its span's share inside its own
   * total, so a section the view still renders is the one no such card exists
   * for — the import stays visible instead of being dropped.
   */
  importedActivity: UsageImportedActivity[];
  /**
   * Served from the host's persisted last-known snapshot before this range's
   * own read could answer: the first paint is the previous visit's numbers, and
   * a background revalidation replaces them. It is last-good, never fresh — a
   * card keeps its values and marks them busy while the read runs.
   */
  stale?: true;
}
