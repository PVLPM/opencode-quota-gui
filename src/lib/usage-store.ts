/**
 * Plugin-owned quota usage history (v1.4.0 workstream B).
 *
 * One series per `(cardId, rowKey)`, one run per stretch of identical
 * consecutive measurements, and one run-length compressed interruption span
 * per card. The store is deliberately dumb about reset epochs: boundary
 * classification is pure and lives in `src/gui/usage-intervals.ts`. Writes for
 * one collector cycle happen in one `BEGIN IMMEDIATE` transaction and re-read
 * the latest run inside it, so concurrent writers from separate processes
 * idempotently collapse the same measurement. A unique index cannot model
 * aggregated runs: a split leaves two rows sharing an endpoint.
 *
 * Imported history has a second cross-process contract. Several hosts open the
 * same database, so each has its own importer single-flight; an in-process gate
 * cannot see another host's deletion. A per-harness generation counter in
 * `usage_meta` fences every import write instead: a deletion increments it
 * inside its transaction, and a scan that read an older value commits nothing.
 */
import type {
  AccountingMetric,
  AccountingUnit,
  DeleteImportedHistoryResult,
} from "../contracts/dashboard.js";
import {
  USAGE_IMPORT_HARNESSES,
  type UsageImportHarness,
  type UsageMeasurementKind,
  type UsageResetPrecision,
  type UsageSource,
} from "../contracts/usage.js";
import type {
  UsageActivityEntry,
  UsageActivityQuery,
  UsageActivityResult,
} from "../contracts/usage-activity.js";
import {
  openOpenCodeSqliteReadOnly,
  openOpenCodeSqliteWritable,
  type SqliteConn,
  type WritableSqliteConn,
} from "./opencode-sqlite.js";
import { hashQuotaCardIdentity, PLAN_KEY_PREFIX, splitPlanKey } from "./quota-identity.js";
import type { PricingResolution } from "./quota-stats.js";
import type { TokenBuckets } from "./token-buckets.js";
import {
  hashUsageImport,
  importedPricingSummary,
  sanitizeUsageImportEffort,
  sanitizeUsageImportModelId,
  type UsageImportTokens,
} from "./usage-import.js";
import {
  addPricedUsageRow,
  createUsageCostAccumulator,
  finalizeUsageCost,
  priceUsageRow,
  type UsageCostAccumulator,
} from "./usage-pricing.js";

export const USAGE_HISTORY_SCHEMA_VERSION = 5;

const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE usage_series (
    series_id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    row_key TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    provider_label TEXT NOT NULL,
    account_label TEXT,
    plan_label TEXT,
    label TEXT NOT NULL,
    metric_json TEXT,
    measurement TEXT NOT NULL,
    source TEXT NOT NULL,
    first_at_ms INTEGER NOT NULL,
    last_at_ms INTEGER NOT NULL
  );
  CREATE INDEX usage_series_card ON usage_series(card_id);
  CREATE INDEX usage_series_provider ON usage_series(provider_id);

  CREATE TABLE usage_runs (
    run_id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id TEXT NOT NULL REFERENCES usage_series(series_id),
    first_at_ms INTEGER NOT NULL,
    last_at_ms INTEGER NOT NULL,
    sample_count INTEGER NOT NULL,
    remaining_percent REAL NOT NULL,
    quantity_decimal TEXT,
    quantity_unit_json TEXT,
    reset_at_ms INTEGER,
    linked INTEGER NOT NULL,
    collector_run_id TEXT NOT NULL,
    collector_session_id TEXT NOT NULL,
    collector_interval_ms INTEGER NOT NULL
  );
  CREATE INDEX usage_runs_series_time ON usage_runs(series_id, first_at_ms);
  CREATE INDEX usage_runs_series_last ON usage_runs(series_id, last_at_ms);
  CREATE INDEX usage_runs_time ON usage_runs(last_at_ms);

  CREATE TABLE usage_interruptions (
    interruption_id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    first_at_ms INTEGER NOT NULL,
    last_at_ms INTEGER NOT NULL,
    count INTEGER NOT NULL,
    collector_session_id TEXT NOT NULL
  );
  CREATE INDEX usage_interruptions_card ON usage_interruptions(card_id, last_at_ms);
  CREATE INDEX usage_interruptions_time ON usage_interruptions(last_at_ms);
  `,
  `
  CREATE TABLE usage_import_invocations (
    harness TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    model TEXT NOT NULL,
    effort TEXT,
    input_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_write_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    reasoning_tokens INTEGER NOT NULL,
    session_key TEXT,
    thread_key TEXT,
    account_hint TEXT,
    PRIMARY KEY (harness, dedupe_key)
  );
  CREATE INDEX usage_import_invocations_time ON usage_import_invocations(at_ms);

  CREATE TABLE usage_import_invocation_keys (
    harness TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    message_key TEXT NOT NULL,
    PRIMARY KEY (harness, dedupe_key, message_key)
  );
  CREATE INDEX usage_import_invocation_keys_key ON usage_import_invocation_keys(message_key);

  CREATE TABLE usage_import_exclusions (
    exclusion_key TEXT PRIMARY KEY
  );
  `,
  `
  ALTER TABLE usage_runs ADD COLUMN reset_precision TEXT;
  `,
  `
  ALTER TABLE usage_runs ADD COLUMN capacity_key TEXT;
  ALTER TABLE usage_runs ADD COLUMN attempted_at_ms INTEGER;

  -- Account and plan labels can contain identifiers (emails, workspace names).
  -- History is display-neutral: Usage resolves labels from live cards only.
  UPDATE usage_series SET account_label = NULL, plan_label = NULL;

  CREATE TABLE usage_conflicts (
    conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id TEXT NOT NULL REFERENCES usage_series(series_id),
    at_ms INTEGER NOT NULL,
    remaining_percent REAL NOT NULL,
    existing_remaining_percent REAL NOT NULL,
    kind TEXT NOT NULL,
    collector_run_id TEXT NOT NULL,
    collector_session_id TEXT NOT NULL
  );
  CREATE UNIQUE INDEX usage_conflicts_unique ON usage_conflicts(series_id, at_ms, remaining_percent);
  CREATE INDEX usage_conflicts_series_time ON usage_conflicts(series_id, at_ms);
  CREATE INDEX usage_conflicts_time ON usage_conflicts(at_ms);
  `,
  `
  -- Anthropic cache writes keep their TTL apart: a one-hour write bills at 2×
  -- base input and a five-minute write at the catalog rate, so the combined
  -- counter is not enough to price a row. Additive: no imported row is lost.
  ALTER TABLE usage_import_invocations ADD COLUMN cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0;

  -- Codex reports reasoning inside output_tokens and the importer used to store
  -- both, so every row an earlier build wrote counted that reasoning twice in
  -- the token total and in the cost. Re-derive those rows: they can only have
  -- been written in that shape, and the subtraction is the inverse of it.
  -- Polled quota history is not import data and is never matched here.
  UPDATE usage_import_invocations
     SET output_tokens = MAX(0, output_tokens - reasoning_tokens)
   WHERE harness = 'codex';
  `,
];

export const USAGE_INTERRUPTION_KINDS = ["error", "cooldown", "retained", "missing-row"] as const;
export type UsageInterruptionKind = (typeof USAGE_INTERRUPTION_KINDS)[number];

/**
 * Interruption kinds that prove a card was part of the collector's snapshot
 * while producing no sample (D5, D8). `missing-row` is excluded: the store also
 * emits it when a card left the snapshot, so it is never presence evidence.
 */
export const USAGE_PRESENCE_INTERRUPTION_KINDS = ["error", "cooldown", "retained"] as const;

/** Last-seen display metadata for one quota window. Never tokens or raw errors. */
export interface UsageSeriesMetadata {
  rowId: string;
  cardId: string;
  rowKey: string;
  providerId: string;
  providerLabel: string;
  /** Accepted for compatibility but never persisted (privacy, schema v4). */
  accountLabel?: string;
  /** Accepted for compatibility but never persisted (privacy, schema v4). */
  planLabel?: string;
  label: string;
  metricJson?: string;
  measurement: UsageMeasurementKind;
  source: UsageSource;
}

export interface UsageSeriesInfo extends UsageSeriesMetadata {
  firstAtMs: number;
  lastAtMs: number;
}

export interface UsageStoredRun {
  runId: number;
  seriesId: string;
  firstAtMs: number;
  lastAtMs: number;
  sampleCount: number;
  remainingPercent: number;
  quantity?: { decimal: string; unit: AccountingUnit };
  resetAtMs?: number;
  /** `exact` when the provider supplied the reset instant, `estimated` when derived. */
  reset_precision?: UsageResetPrecision;
  /** Normalized capacity/limit + unit + plan identity; a change is an identity change. */
  capacityKey?: string;
  /** Evidence of continuous observation from the preceding run. */
  linked: boolean;
}

export interface UsageInterruptionRecord {
  interruptionId: number;
  cardId: string;
  providerId: string;
  kind: UsageInterruptionKind;
  firstAtMs: number;
  lastAtMs: number;
  count: number;
}

/** A sample that disagreed with already-stored evidence at overlapping time. */
export interface UsageConflictRecord {
  conflictId: number;
  seriesId: string;
  atMs: number;
  remainingPercent: number;
  existingRemainingPercent: number;
  kind: "inside-run" | "same-time";
}

export interface UsageCycleSample {
  series: UsageSeriesMetadata;
  remainingPercent: number;
  quantity?: { decimal: string; unit: AccountingUnit };
  resetAtMs?: number;
  resetPrecision?: UsageResetPrecision;
  /** Normalized percent capacity/limit + plan identity, when known. */
  capacityKey?: string;
  measuredAtMs: number;
}

export interface UsageCycleInterruption {
  cardId: string;
  providerId: string;
  kind: UsageInterruptionKind;
  atMs: number;
}

export interface UsageCycleObservation {
  collectorRunId: string;
  collectorSessionId: string;
  /** Collector poll interval at this cycle; continuity tolerance is 2×. */
  intervalMs: number;
  /** Collector attempt time; interruption evidence is stamped with it. Defaults to `nowMs`. */
  attemptedAtMs?: number;
  /** Every card present in the live snapshot, including excluded ones. */
  observedCards: readonly { cardId: string; providerId: string; atMs: number }[];
  /** Providers the collector attempted this cycle. */
  providerIds: readonly string[];
  samples: readonly UsageCycleSample[];
  interruptions: readonly UsageCycleInterruption[];
  nowMs: number;
}

/**
 * Earliest and latest evidence of one card, whatever the queried span. Rival
 * account eligibility (D8) needs the whole collected lifetime of the other
 * cards of a provider, not just the displayed range.
 */
export interface UsagePresenceSpan {
  cardId: string;
  providerId: string;
  firstAtMs: number;
  lastAtMs: number;
}

export interface UsageHistorySlice {
  series: UsageSeriesInfo[];
  runs: UsageStoredRun[];
  /** The last run strictly before the queried span, per returned series. */
  preceding: UsageStoredRun[];
  interruptions: UsageInterruptionRecord[];
  /** Overlapping-time disagreements; the derivation renders them as uncertain. */
  conflicts: UsageConflictRecord[];
  /** One span per card of the whole store; never limited to the queried span. */
  presenceSpans: UsagePresenceSpan[];
}

export type UsageImportStatusKind = "ok" | "unavailable" | "error";

/**
 * Outcome of an import write that is fenced on a harness's generation.
 * `superseded` means a deletion committed after the scan read the counter, so
 * nothing was written and the scan must be abandoned for this opportunity.
 */
export type UsageImportWriteOutcome = "recorded" | "superseded";

/** Persisted per-harness importer state; opaque cursors stay JSON text. */
export interface UsageImportState {
  cursor?: string;
  lastImportedAtMs?: number;
  status?: UsageImportStatusKind;
  enabled?: boolean;
}

/** One imported invocation, already stripped to numbers and hashed ids. */
export interface UsageImportedInvocation {
  atMs: number;
  model: string;
  effort?: string;
  tokens: UsageImportTokens;
  dedupeKey: string;
  nativeSessionKey?: string;
  nativeMessageKeys?: readonly string[];
  threadKey?: string;
  accountHint?: string;
}

/** One imported Codex rate-limit reading for one window. */
export interface UsageImportedCodexRateLimit {
  atMs: number;
  window: "primary" | "secondary";
  windowMinutes?: number;
  usedPercent: number;
  resetsAtMs?: number;
  /** `exact` for a provider-supplied reset instant, `estimated` for an offset. */
  resetPrecision?: UsageResetPrecision;
  planType?: string;
  limitId?: string;
  /** Hashed account hint; absent means "unknown". */
  accountHint?: string;
  /**
   * Hashed rollout session (thread) the reading came from. Only used to scope
   * an unknown-account series; never treated as an account identity.
   */
  threadKey?: string;
}

/**
 * Everything one harness scan chunk commits, in one transaction: the rows it
 * parsed and the cursor that says it already read them. They must land
 * together, because a deletion between the two would leave a resumed scan
 * pointing past history that no longer exists.
 */
export interface UsageImportChunk {
  harness: UsageImportHarness;
  invocations?: readonly UsageImportedInvocation[];
  /**
   * Responses this scan refuses because another harness already recorded them.
   * Their imported rows are retired in the same transaction, so a turn an
   * earlier reader imported twice stops counting instead of staying in the
   * total. Only `usage_import_invocations` and their dedupe keys are matched;
   * polled quota history carries no import provenance and is never touched.
   */
  openCodeRunKeys?: readonly string[];
  /** Codex only: the readings become `codex-import` series in the same commit. */
  codexRateLimits?: readonly UsageImportedCodexRateLimit[];
  /** New cursor and outcome; omitted when the scan only reports unavailability. */
  state?: UsageImportState;
  /**
   * Generation read when the scan started. An importer always passes it; a
   * caller outside the importer omits it and is never fenced.
   */
  expectedGeneration?: number;
}

/**
 * Store-level facts for a diagnostics copy: bounded counts and the recorded
 * span. Deliberately no series labels, account hints or ids, and no clock time
 * beyond the epoch milliseconds the store already holds.
 */
export interface UsageHistoryFacts {
  engine: "sqlite";
  /** On-disk schema version, not the version this build would migrate to. */
  schemaVersion: number;
  seriesCount: number;
  oldestReadingMs?: number;
  newestReadingMs?: number;
}

export interface UsageReadStore {
  query(span: { startMs: number; endMs: number }): UsageHistorySlice;
  /** One aggregate: series count and the newest/oldest reading it holds. */
  historyFacts(): UsageHistoryFacts;
  /**
   * Only the latest reset/identity epoch of every series: the walks back from
   * the newest run through `usage_runs_series_time`, never a full scan. The run
   * that opened the epoch is returned in `preceding`, so a caller can place a
   * proven window start.
   */
  queryLatestEpochs(): UsageHistorySlice;
  close(): void;
}

export interface UsageStore extends UsageReadStore {
  readonly path: string;
  /** One full collector cycle; synchronous and single-transaction. */
  recordCycle(observation: UsageCycleObservation): void;
  /**
   * One harness's import generation, the counter `deleteImportedHistory`
   * increments. An importer reads it when a harness scan starts and passes it
   * back to every write that scan commits. Absent means 0.
   */
  getImportGeneration(harness: UsageImportHarness): number;
  /**
   * Upsert imported invocations; counters take the per-counter maximum. Writes
   * nothing and reports `superseded` when `expectedGeneration` has moved.
   */
  recordImportedInvocations(
    harness: UsageImportHarness,
    invocations: readonly UsageImportedInvocation[],
    expectedGeneration?: number,
  ): UsageImportWriteOutcome;
  /**
   * Write Codex rate-limit readings as `codex-import` series runs. Writes
   * nothing and reports `superseded` when `expectedGeneration` has moved.
   */
  recordCodexRateLimitObservations(
    observations: readonly UsageImportedCodexRateLimit[],
    expectedGeneration?: number,
  ): UsageImportWriteOutcome;
  /**
   * One harness scan chunk in one fenced transaction: its rows and its cursor
   * commit together or not at all.
   */
  commitImportChunk(chunk: UsageImportChunk): UsageImportWriteOutcome;
  /** Hash-only cross-harness exclusion set; Claude Code session/message keys. */
  addImportExclusionKeys(keys: readonly string[]): void;
  /**
   * Delete every row one imported harness owns in one transaction: its
   * invocations and dedupe keys, its imported Codex rate-limit series with
   * their runs, interruptions and conflicts, and its persisted import cursor.
   * Polled (live) history and the other harness are untouched, and the
   * hash-only exclusion set is kept because it describes OpenCode's own
   * Claude Agent identities, not the imported rows. The harness's import
   * generation is incremented in the same transaction, which supersedes every
   * scan another host already started.
   */
  deleteImportedHistory(harness: UsageImportHarness): DeleteImportedHistoryResult;
  getImportState(harness: UsageImportHarness): UsageImportState | undefined;
  /** Writes nothing and reports `superseded` when `expectedGeneration` has moved. */
  setImportState(
    harness: UsageImportHarness,
    state: UsageImportState,
    expectedGeneration?: number,
  ): UsageImportWriteOutcome;
  /** Priced imported activity, aligned with the given query intervals. */
  queryImportedActivity(
    query: UsageActivityQuery,
    harnesses: readonly UsageImportHarness[],
  ): UsageActivityResult;
  close(): void;
}

interface SeriesRow {
  series_id: string;
  card_id: string;
  row_key: string;
  provider_id: string;
  provider_label: string;
  account_label: string | null;
  plan_label: string | null;
  label: string;
  metric_json: string | null;
  measurement: string;
  source: string;
  first_at_ms: number;
  last_at_ms: number;
}

interface RunRow extends RunReadRow {
  collector_run_id: string;
  collector_session_id: string;
  collector_interval_ms: number;
}

/** Columns every reader needs; collector bookkeeping stays write-only. */
interface RunReadRow {
  run_id: number;
  series_id: string;
  first_at_ms: number;
  last_at_ms: number;
  sample_count: number;
  remaining_percent: number;
  quantity_decimal: string | null;
  quantity_unit_json: string | null;
  reset_at_ms: number | null;
  reset_precision: string | null;
  capacity_key: string | null;
  attempted_at_ms: number | null;
  linked: number;
}

interface InterruptionRow {
  interruption_id: number;
  card_id: string;
  provider_id: string;
  kind: string;
  first_at_ms: number;
  last_at_ms: number;
  count: number;
}

const RUN_READ_COLUMNS =
  "run_id, series_id, first_at_ms, last_at_ms, sample_count, remaining_percent, quantity_decimal, quantity_unit_json, reset_at_ms, reset_precision, capacity_key, linked";
const RUN_COLUMNS = `${RUN_READ_COLUMNS}, attempted_at_ms, collector_run_id, collector_session_id, collector_interval_ms`;

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** Dedupe keys bound in one retirement statement; well inside SQLite's limit. */
const IMPORT_DEDUPE_KEY_CHUNK = 400;

function seriesRowToInfo(row: SeriesRow): UsageSeriesInfo {
  return {
    rowId: row.series_id,
    cardId: row.card_id,
    rowKey: row.row_key,
    providerId: row.provider_id,
    providerLabel: row.provider_label,
    // account_label / plan_label are cleared and never selected for display.
    label: row.label,
    ...(row.metric_json !== null ? { metricJson: row.metric_json } : {}),
    measurement: row.measurement as UsageMeasurementKind,
    source: row.source as UsageSource,
    firstAtMs: row.first_at_ms,
    lastAtMs: row.last_at_ms,
  };
}

function runRowToStored(row: RunReadRow): UsageStoredRun {
  return {
    runId: row.run_id,
    seriesId: row.series_id,
    firstAtMs: row.first_at_ms,
    lastAtMs: row.last_at_ms,
    sampleCount: row.sample_count,
    remainingPercent: row.remaining_percent,
    ...(row.quantity_decimal !== null && row.quantity_unit_json !== null
      ? { quantity: { decimal: row.quantity_decimal, unit: JSON.parse(row.quantity_unit_json) } }
      : {}),
    ...(row.reset_at_ms !== null ? { resetAtMs: row.reset_at_ms } : {}),
    ...(row.reset_precision === "exact" || row.reset_precision === "estimated"
      ? { reset_precision: row.reset_precision }
      : {}),
    ...(row.capacity_key !== null ? { capacityKey: row.capacity_key } : {}),
    linked: row.linked === 1,
  };
}

function quantityParts(
  quantity: { decimal: string; unit: AccountingUnit } | undefined,
): [string | null, string | null] {
  return quantity === undefined ? [null, null] : [quantity.decimal, JSON.stringify(quantity.unit)];
}

/**
 * Imported Codex quota series get their own provider identity. Sharing
 * `openai` made them look like rival OpenCode accounts and let OpenCode
 * activity attribute to them; a distinct id keeps both concerns isolated.
 */
const CODEX_IMPORT_PROVIDER = "codex-import";
const CODEX_IMPORT_PROVIDER_LABEL = "OpenAI Codex (imported)";
let codexImportSequence = 0;
/**
 * Card id of one imported reading. A hashed account hint is a stable account
 * identity, so those readings keep `codex-import:<account>` and still form one
 * quota series across sessions.
 *
 * Without a hint the account is unknown: readings may belong to different
 * subscriptions (an account switch between sessions), so they must never share
 * one series where the interval derivation would measure fabricated consumption
 * between them. The smallest unit provable from the imported data is the rollout
 * session the reading came from, so the series is scoped to its hashed thread
 * key. The key is stored in the reading and is stable across re-imports, which
 * keeps the write idempotent; `codex-import:unknown` remains the fallback when
 * no session identity is available at all.
 */
function codexImportCardId(observation: UsageImportedCodexRateLimit): string {
  if (observation.accountHint !== undefined) return `codex-import:${observation.accountHint}`;
  return observation.threadKey === undefined
    ? "codex-import:unknown"
    : `codex-import:unknown:${observation.threadKey}`;
}
/** The one provider id each imported harness prices under. */
export const USAGE_IMPORT_PROVIDER_IDS: Readonly<Record<UsageImportHarness, string>> = {
  "claude-code": "anthropic",
  codex: "openai",
};
const CODEX_WINDOW_SEMANTICS: Partial<
  Record<number, { window: "five_hour" | "week"; label: string }>
> = {
  300: { window: "five_hour", label: "5h" },
  10080: { window: "week", label: "Week" },
};

/** Codex limit ids are opaque; only this bounded hash may reach a row key or label. */
function codexLimitKey(limitId: string | undefined): string {
  return hashUsageImport("codex-limit", limitId ?? "unknown").slice(0, 16);
}

function codexWindowIdentity(observation: UsageImportedCodexRateLimit): {
  rowKey: string;
  metric: AccountingMetric;
  label: string;
} {
  const exact =
    observation.windowMinutes === undefined
      ? undefined
      : CODEX_WINDOW_SEMANTICS[observation.windowMinutes];
  if (exact !== undefined) {
    return {
      rowKey: `window:${exact.window}`,
      metric: { kind: "window", window: exact.window },
      label: exact.label,
    };
  }
  const limit = codexLimitKey(observation.limitId);
  const suffix = observation.windowMinutes === undefined ? "" : `${observation.windowMinutes}m`;
  const name = `codex-${limit}|${observation.window}|${observation.windowMinutes ?? ""}`;
  return {
    rowKey: `named:${name}`,
    metric: { kind: "named", name },
    label: `Codex limit ${limit.slice(0, 6)} (${[observation.window, suffix]
      .filter((part) => part.length > 0)
      .join(" ")})`,
  };
}

function counter(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/** Value identity of a sample: remaining, quantity and capacity. */
function sameValue(
  run: RunRow,
  remainingPercent: number,
  quantity: { decimal: string; unit: AccountingUnit } | undefined,
  capacityKey: string | undefined,
): boolean {
  const [decimal, unitJson] = quantityParts(quantity);
  return (
    run.remaining_percent === remainingPercent &&
    run.quantity_decimal === decimal &&
    run.quantity_unit_json === unitJson &&
    run.capacity_key === (capacityKey ?? null)
  );
}

/**
 * Reset epoch identity. Exact resets must match; estimated resets jitter by up
 * to about a poll interval, so a small forward/backward drift still describes
 * the same window and must not split a run.
 */
function sameResetEpoch(
  run: RunRow,
  resetAtMs: number | undefined,
  resetPrecision: UsageResetPrecision | undefined,
  intervalMs: number,
): boolean {
  if (run.reset_at_ms === null || resetAtMs === undefined) {
    return run.reset_at_ms === null && resetAtMs === undefined;
  }
  if (run.reset_at_ms === resetAtMs) return true;
  const estimated = run.reset_precision === "estimated" || resetPrecision === "estimated";
  if (!estimated) return false;
  const tolerance = 2 * Math.max(intervalMs, run.collector_interval_ms);
  return Math.abs(run.reset_at_ms - resetAtMs) <= tolerance;
}

function sameMeasurement(run: RunRow, sample: UsageCycleSample, intervalMs: number): boolean {
  return (
    sameValue(run, sample.remainingPercent, sample.quantity, sample.capacityKey) &&
    sameResetEpoch(run, sample.resetAtMs, sample.resetPrecision, intervalMs)
  );
}

function readSchemaVersion(conn: SqliteConn): number {
  const row = conn.get<{ value: string }>(
    "SELECT value FROM usage_meta WHERE key = 'schema_version'",
  );
  return row === null ? 0 : Number(row.value);
}

function migrate(conn: WritableSqliteConn): void {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS usage_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // Re-read the version inside the write transaction: a second process opening
  // the same fresh database waits here instead of racing the migration.
  conn.exec("BEGIN IMMEDIATE");
  try {
    const current = readSchemaVersion(conn);
    if (!Number.isInteger(current) || current > USAGE_HISTORY_SCHEMA_VERSION) {
      throw new Error("usage-history-schema-unsupported");
    }
    for (let version = current + 1; version <= USAGE_HISTORY_SCHEMA_VERSION; version += 1) {
      const sql = MIGRATIONS[version - 1];
      if (sql === undefined) throw new Error("usage-history-migration-missing");
      conn.exec(sql);
      conn.run(
        "INSERT INTO usage_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [String(version)],
      );
    }
    conn.exec("COMMIT");
  } catch (error) {
    try {
      conn.exec("ROLLBACK");
    } catch {
      // the original failure is the one worth reporting
    }
    throw error;
  }
}

const LATEST_EPOCH_PAGE = 256;

/**
 * True when `newer` starts a new reset/identity epoch relative to `older`.
 * Mirrors the boundaries of `src/gui/usage-intervals.ts` D4. The walk-back is
 * conservative: extra history before a missed boundary is harmless because the
 * interval builder re-derives the latest epoch from the returned points.
 */
function startsNewEpoch(older: RunReadRow, newer: RunReadRow): boolean {
  if (older.quantity_unit_json !== newer.quantity_unit_json) return true;
  // The plan is judged by the walk: a run without one did not observe it.
  if (splitPlanKey(older.capacity_key).rest !== splitPlanKey(newer.capacity_key).rest) return true;
  // The older epoch's known boundary passed and the newer run reports none:
  // comparability is not established, so the walk stops at that boundary.
  if (
    newer.reset_at_ms === null &&
    older.reset_at_ms !== null &&
    older.last_at_ms <= older.reset_at_ms &&
    newer.first_at_ms >= older.reset_at_ms
  ) {
    return true;
  }
  if (newer.remaining_percent > older.remaining_percent) return true;
  if (
    older.reset_at_ms === null ||
    newer.reset_at_ms === null ||
    older.last_at_ms > older.reset_at_ms ||
    newer.first_at_ms < older.reset_at_ms ||
    !(newer.reset_at_ms > older.reset_at_ms)
  ) {
    return false;
  }
  if (older.reset_precision === "estimated" || newer.reset_precision === "estimated") {
    const gapMs = Math.max(0, newer.first_at_ms - older.last_at_ms);
    return (
      newer.remaining_percent > older.remaining_percent ||
      newer.reset_at_ms > older.reset_at_ms + gapMs
    );
  }
  return true;
}

/**
 * The plan of the newest run older than `run` that reported one. Walks the
 * series-time index back and stops there.
 */
function lastReportedPlan(conn: SqliteConn, columns: string, run: RunReadRow): string | undefined {
  const [reported] = conn.all<RunReadRow>(
    `SELECT ${columns} FROM usage_runs
     WHERE series_id = ? AND first_at_ms <= ? AND (first_at_ms < ? OR run_id < ?)
       AND instr(capacity_key, ?) > 0
     ORDER BY first_at_ms DESC, run_id DESC LIMIT 1`,
    [run.series_id, run.first_at_ms, run.first_at_ms, run.run_id, PLAN_KEY_PREFIX],
  );
  return splitPlanKey(reported?.capacity_key).plan;
}

/** A read copy of `run` carrying `plan` in its key; the stored row is untouched. */
function withPlan(run: RunReadRow, plan: string): RunReadRow {
  const { rest } = splitPlanKey(run.capacity_key);
  return { ...run, capacity_key: rest === "" ? plan : `${rest}|${plan}` };
}

/**
 * Newest run first, stopping at the first boundary; uses the series-time index.
 * The run that opened the epoch is returned beside it: the derivation needs its
 * evidence to place the window start without inventing one.
 *
 * A plan change starts the epoch at the first run reporting the new plan, even
 * when the old one was last reported across a gap or another boundary. The
 * preceding run is then returned carrying that old plan, so the derivation sees
 * the same change next to the same reset evidence. Stored rows are not changed.
 */
function latestEpochRuns(
  conn: SqliteConn,
  seriesId: string,
  columns: string,
): { epoch: RunReadRow[]; preceding?: RunReadRow } {
  const descending: RunReadRow[] = [];
  // The plan of the collected runs, and the oldest of them that reported it.
  let plan: string | undefined;
  let planStart = -1;
  let boundary: RunReadRow | undefined;
  let cursor: { firstAtMs: number; runId: number } | undefined;
  while (boundary === undefined) {
    const page =
      cursor === undefined
        ? conn.all<RunReadRow>(
            `SELECT ${columns} FROM usage_runs WHERE series_id = ?
             ORDER BY first_at_ms DESC, run_id DESC LIMIT ?`,
            [seriesId, LATEST_EPOCH_PAGE],
          )
        : conn.all<RunReadRow>(
            `SELECT ${columns} FROM usage_runs
             WHERE series_id = ? AND first_at_ms <= ? AND (first_at_ms < ? OR run_id < ?)
             ORDER BY first_at_ms DESC, run_id DESC LIMIT ?`,
            [seriesId, cursor.firstAtMs, cursor.firstAtMs, cursor.runId, LATEST_EPOCH_PAGE],
          );
    for (const row of page) {
      const newer = descending[descending.length - 1];
      const observed = splitPlanKey(row.capacity_key).plan;
      const planChanged = observed !== undefined && plan !== undefined && observed !== plan;
      if (newer !== undefined && (planChanged || startsNewEpoch(row, newer))) {
        boundary = row;
        break;
      }
      descending.push(row);
      if (observed !== undefined) {
        plan = observed;
        planStart = descending.length - 1;
      }
    }
    const last = page[page.length - 1];
    if (page.length < LATEST_EPOCH_PAGE || last === undefined) break;
    cursor = { firstAtMs: last.first_at_ms, runId: last.run_id };
  }

  const first = descending[planStart];
  if (first !== undefined) {
    const before = lastReportedPlan(conn, columns, first);
    const adjacent = descending[planStart + 1] ?? boundary;
    if (before !== undefined && before !== plan && adjacent !== undefined) {
      return {
        epoch: descending.slice(0, planStart + 1).reverse(),
        preceding: withPlan(adjacent, before),
      };
    }
  }
  const epoch = descending.reverse();
  return boundary === undefined ? { epoch } : { epoch, preceding: boundary };
}

/** Read-only queries shared by the writer store and the dashboard read path. */
function createReader(conn: SqliteConn): UsageReadStore {
  const runColumns = (() => {
    const columns = new Set(
      conn.all<{ name: string }>("PRAGMA table_info(usage_runs)").map((column) => column.name),
    );
    return [
      "run_id",
      "series_id",
      "first_at_ms",
      "last_at_ms",
      "sample_count",
      "remaining_percent",
      "quantity_decimal",
      "quantity_unit_json",
      "reset_at_ms",
      columns.has("reset_precision") ? "reset_precision" : "NULL AS reset_precision",
      columns.has("capacity_key") ? "capacity_key" : "NULL AS capacity_key",
      "linked",
    ].join(", ");
  })();
  const conflictsAvailable =
    conn.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_conflicts'",
    ).length > 0;

  function readConflicts(
    seriesIds: readonly string[],
    span?: { startMs: number; endMs: number },
  ): UsageConflictRecord[] {
    if (!conflictsAvailable || seriesIds.length === 0) return [];
    const timeFilter = span === undefined ? "" : " AND at_ms >= ? AND at_ms <= ?";
    const rows = conn.all<{
      conflict_id: number;
      series_id: string;
      at_ms: number;
      remaining_percent: number;
      existing_remaining_percent: number;
      kind: string;
    }>(
      `SELECT conflict_id, series_id, at_ms, remaining_percent, existing_remaining_percent, kind
       FROM usage_conflicts
       WHERE series_id IN (${placeholders(seriesIds.length)})${timeFilter}
       ORDER BY series_id, at_ms, conflict_id`,
      span === undefined ? [...seriesIds] : [...seriesIds, span.startMs, span.endMs],
    );
    return rows.map((row) => ({
      conflictId: row.conflict_id,
      seriesId: row.series_id,
      atMs: row.at_ms,
      remainingPercent: row.remaining_percent,
      existingRemainingPercent: row.existing_remaining_percent,
      kind: row.kind === "inside-run" ? "inside-run" : "same-time",
    }));
  }

  /**
   * One span per card of the whole store: the earliest and latest recorded
   * evidence of that card, from successful samples and from presence
   * interruptions. Series rows already carry the MIN/MAX of their own runs, so
   * this never scans `usage_runs` and stays proportional to cards × windows and
   * to interruption spans, not to polls. Both `query` and `queryLatestEpochs`
   * return it, because a rival's first evidence can predate any displayed span.
   */
  function readPresenceSpans(): UsagePresenceSpan[] {
    const kinds = USAGE_PRESENCE_INTERRUPTION_KINDS.map(() => "?").join(", ");
    return conn
      .all<{
        card_id: string;
        provider_id: string;
        first_at_ms: number;
        last_at_ms: number;
      }>(
        `SELECT card_id, provider_id, MIN(first_at_ms) AS first_at_ms,
                MAX(last_at_ms) AS last_at_ms
         FROM (
           SELECT card_id, provider_id, first_at_ms, last_at_ms
           FROM usage_series
           WHERE source <> 'codex-import'
           UNION ALL
           SELECT card_id, provider_id, first_at_ms, last_at_ms
           FROM usage_interruptions
           WHERE kind IN (${kinds})
         )
         GROUP BY card_id, provider_id
         ORDER BY provider_id, card_id`,
        [...USAGE_PRESENCE_INTERRUPTION_KINDS],
      )
      .map((row) => ({
        cardId: row.card_id,
        providerId: row.provider_id,
        firstAtMs: row.first_at_ms,
        lastAtMs: row.last_at_ms,
      }));
  }

  /** One read transaction gives every returned row one consistent snapshot. */
  function inReadTransaction<T>(read: () => T): T {
    conn.exec("BEGIN");
    try {
      const result = read();
      conn.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // the original failure is the one worth reporting
      }
      throw error;
    }
  }

  function query(span: { startMs: number; endMs: number }): UsageHistorySlice {
    const startMs = Math.min(span.startMs, span.endMs);
    const endMs = Math.max(span.startMs, span.endMs);
    return inReadTransaction(() => {
      const runs = conn.all<RunReadRow>(
        `SELECT ${runColumns} FROM usage_runs
         WHERE last_at_ms >= ? AND first_at_ms <= ?
         ORDER BY series_id, first_at_ms, last_at_ms, run_id`,
        [startMs, endMs],
      );
      const seriesIds = [...new Set(runs.map((run) => run.series_id))];
      const seriesById = new Map<string, UsageSeriesInfo>();
      if (seriesIds.length > 0) {
        const rows = conn.all<SeriesRow>(
          `SELECT * FROM usage_series WHERE series_id IN (${placeholders(seriesIds.length)})`,
          seriesIds,
        );
        for (const row of rows) seriesById.set(row.series_id, seriesRowToInfo(row));
      }
      const preceding: UsageStoredRun[] = [];
      for (const seriesId of seriesIds) {
        const row = conn.get<RunReadRow>(
          `SELECT ${runColumns} FROM usage_runs
           WHERE series_id = ? AND last_at_ms < ?
           ORDER BY last_at_ms DESC, run_id DESC LIMIT 1`,
          [seriesId, startMs],
        );
        if (row === null) continue;
        // Look further back only where it can matter: this run observed no plan
        // and a run inside the span reports one to compare.
        const carries =
          splitPlanKey(row.capacity_key).plan === undefined &&
          runs.some(
            (run) =>
              run.series_id === seriesId && splitPlanKey(run.capacity_key).plan !== undefined,
          );
        const plan = carries ? lastReportedPlan(conn, runColumns, row) : undefined;
        preceding.push(runRowToStored(plan === undefined ? row : withPlan(row, plan)));
      }
      const interruptions = conn.all<InterruptionRow>(
        `SELECT interruption_id, card_id, provider_id, kind, first_at_ms, last_at_ms, count
         FROM usage_interruptions
         WHERE last_at_ms >= ? AND first_at_ms <= ?
         ORDER BY first_at_ms, interruption_id`,
        [startMs, endMs],
      );
      return {
        series: seriesIds.flatMap((seriesId) => {
          const info = seriesById.get(seriesId);
          return info === undefined ? [] : [info];
        }),
        runs: runs.map(runRowToStored),
        preceding,
        interruptions: interruptions.map((row) => ({
          interruptionId: row.interruption_id,
          cardId: row.card_id,
          providerId: row.provider_id,
          kind: row.kind as UsageInterruptionKind,
          firstAtMs: row.first_at_ms,
          lastAtMs: row.last_at_ms,
          count: row.count,
        })),
        conflicts: readConflicts(seriesIds, { startMs, endMs }),
        presenceSpans: readPresenceSpans(),
      };
    });
  }

  function queryLatestEpochs(): UsageHistorySlice {
    return inReadTransaction(() => {
      const series: UsageSeriesInfo[] = [];
      const runs: UsageStoredRun[] = [];
      // One run per series: the evidence that opened its latest epoch.
      const preceding: UsageStoredRun[] = [];
      const conflicts: UsageConflictRecord[] = [];
      const rows = conn.all<SeriesRow>("SELECT * FROM usage_series ORDER BY card_id, series_id");
      for (const row of rows) {
        const latest = latestEpochRuns(conn, row.series_id, runColumns);
        if (latest.epoch.length === 0) continue;
        series.push(seriesRowToInfo(row));
        if (latest.preceding !== undefined) preceding.push(runRowToStored(latest.preceding));
        for (const run of latest.epoch) runs.push(runRowToStored(run));
        const firstAtMs = latest.epoch[0]?.first_at_ms;
        // The derivation also consumes the run that opened this epoch as start
        // evidence, so a conflict inside it is evidence about the window start:
        // read from the earliest run handed to that derivation.
        const evidenceFromMs = latest.preceding?.first_at_ms ?? firstAtMs;
        if (evidenceFromMs !== undefined) {
          conflicts.push(
            ...readConflicts([row.series_id], {
              startMs: evidenceFromMs,
              endMs: Number.MAX_SAFE_INTEGER,
            }),
          );
        }
      }
      // Interruption evidence does not need a second query here: `presenceSpans`
      // already covers every card of the store for every range (D8).
      return {
        series,
        runs,
        preceding,
        interruptions: [],
        conflicts,
        presenceSpans: readPresenceSpans(),
      };
    });
  }

  /**
   * One aggregate over `usage_series`, never over `usage_runs`: the table holds
   * one row per collected window, so a diagnostics read stays proportional to
   * cards × windows rather than to polls. A missing or foreign database throws
   * here; the caller reports the facts it cannot prove as unknown.
   */
  function historyFacts(): UsageHistoryFacts {
    const row = conn.get<{ series: number | null; oldest: number | null; newest: number | null }>(
      `SELECT COUNT(*) AS series,
              MIN(first_at_ms) AS oldest,
              MAX(last_at_ms) AS newest
       FROM usage_series`,
    );
    const schemaVersion = readSchemaVersion(conn);
    const seriesCount = row?.series ?? 0;
    return {
      engine: "sqlite",
      schemaVersion: Number.isSafeInteger(schemaVersion) ? schemaVersion : 0,
      seriesCount: Number.isSafeInteger(seriesCount) && seriesCount >= 0 ? seriesCount : 0,
      ...(typeof row?.oldest === "number" && Number.isFinite(row.oldest)
        ? { oldestReadingMs: row.oldest }
        : {}),
      ...(typeof row?.newest === "number" && Number.isFinite(row.newest)
        ? { newestReadingMs: row.newest }
        : {}),
    };
  }

  return {
    query,
    queryLatestEpochs,
    historyFacts,
    close() {
      conn.close();
    },
  };
}

/**
 * `usage_meta` key of one harness's import generation. Deliberately not a
 * schema migration: `usage_meta` already exists, an absent key reads as 0, and
 * the counter has no rows of its own to migrate.
 */
function importGenerationKey(harness: UsageImportHarness): string {
  return `import_generation:${harness}`;
}

function createStore(conn: WritableSqliteConn, path: string): UsageStore {
  const reader = createReader(conn);
  // A shared in-flight snapshot can reach the observer twice. Cycle ids are
  // process/session scoped, so an in-memory recent window is idempotent without
  // growing forever; a cross-process replay cannot reuse the same id.
  const RECENT_CYCLE_LIMIT = 64;
  const recentCycles = new Set<string>();
  const recentCycleOrder: string[] = [];

  function rememberCycle(collectorRunId: string): void {
    if (recentCycles.has(collectorRunId)) return;
    recentCycles.add(collectorRunId);
    recentCycleOrder.push(collectorRunId);
    if (recentCycleOrder.length > RECENT_CYCLE_LIMIT) {
      const dropped = recentCycleOrder.shift();
      if (dropped !== undefined) recentCycles.delete(dropped);
    }
  }

  function latestRun(seriesId: string): RunRow | null {
    return conn.get<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM usage_runs WHERE series_id = ? ORDER BY first_at_ms DESC, run_id DESC LIMIT 1`,
      [seriesId],
    );
  }

  function coveringRuns(seriesId: string, measuredAtMs: number): RunRow[] {
    return conn.all<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM usage_runs
       WHERE series_id = ? AND last_at_ms >= ? AND first_at_ms <= ?
       ORDER BY first_at_ms, last_at_ms, run_id`,
      [seriesId, measuredAtMs, measuredAtMs],
    );
  }

  function upsertSeries(series: UsageSeriesMetadata, measuredAtMs: number): void {
    // Display labels are never persisted. A late sample also must not overwrite
    // newer metadata (label/metric/source) from a later measurement.
    conn.run(
      `INSERT INTO usage_series (
         series_id, card_id, row_key, provider_id, provider_label, account_label, plan_label,
         label, metric_json, measurement, source, first_at_ms, last_at_ms
       ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(series_id) DO UPDATE SET
         provider_label = CASE
           WHEN excluded.last_at_ms >= usage_series.last_at_ms THEN excluded.provider_label
           ELSE usage_series.provider_label
         END,
         label = CASE
           WHEN excluded.last_at_ms >= usage_series.last_at_ms THEN excluded.label
           ELSE usage_series.label
         END,
         metric_json = CASE
           WHEN excluded.last_at_ms >= usage_series.last_at_ms THEN excluded.metric_json
           ELSE usage_series.metric_json
         END,
         measurement = CASE
           WHEN excluded.last_at_ms >= usage_series.last_at_ms THEN excluded.measurement
           ELSE usage_series.measurement
         END,
         source = CASE
           WHEN excluded.last_at_ms >= usage_series.last_at_ms THEN excluded.source
           ELSE usage_series.source
         END,
         first_at_ms = MIN(usage_series.first_at_ms, excluded.first_at_ms),
         last_at_ms = MAX(usage_series.last_at_ms, excluded.last_at_ms)`,
      [
        series.rowId,
        series.cardId,
        series.rowKey,
        series.providerId,
        series.providerLabel,
        series.label,
        series.metricJson ?? null,
        series.measurement,
        series.source,
        measuredAtMs,
        measuredAtMs,
      ],
    );
  }

  function insertRun(
    sample: UsageCycleSample,
    measuredAtMs: number,
    linked: boolean,
    run: {
      collectorRunId: string;
      collectorSessionId: string;
      intervalMs: number;
      attemptedAtMs: number;
    },
  ): void {
    const [decimal, unitJson] = quantityParts(sample.quantity);
    conn.run(
      `INSERT INTO usage_runs (
         series_id, first_at_ms, last_at_ms, sample_count, remaining_percent,
         quantity_decimal, quantity_unit_json, reset_at_ms, reset_precision, capacity_key,
         attempted_at_ms, linked, collector_run_id, collector_session_id, collector_interval_ms
       ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sample.series.rowId,
        measuredAtMs,
        measuredAtMs,
        sample.remainingPercent,
        decimal,
        unitJson,
        sample.resetAtMs ?? null,
        sample.resetPrecision ?? null,
        sample.capacityKey ?? null,
        run.attemptedAtMs,
        linked ? 1 : 0,
        run.collectorRunId,
        run.collectorSessionId,
        run.intervalMs,
      ],
    );
  }

  function interruptionWatermark(cardId: string, watermarks: Map<string, number>): number {
    const cached = watermarks.get(cardId);
    if (cached !== undefined) return cached;
    const row = conn.get<{ last_at_ms: number | null }>(
      "SELECT MAX(last_at_ms) AS last_at_ms FROM usage_interruptions WHERE card_id = ?",
      [cardId],
    );
    const value = typeof row?.last_at_ms === "number" ? row.last_at_ms : 0;
    watermarks.set(cardId, value);
    return value;
  }

  function isContinuous(
    latest: RunRow,
    cardId: string,
    measuredAtMs: number,
    observation: UsageCycleObservation,
    watermarks: Map<string, number>,
  ): boolean {
    // The previous run stores the poll interval that governed the gap after it.
    // Interruption evidence is ordered against the last successful attempt, not
    // the (possibly older) measurement time, so a failed attempt between two
    // successes always breaks the link.
    const successAtMs = latest.attempted_at_ms ?? latest.last_at_ms;
    return (
      latest.collector_session_id === observation.collectorSessionId &&
      measuredAtMs > latest.last_at_ms &&
      measuredAtMs - latest.last_at_ms <= 2 * latest.collector_interval_ms &&
      interruptionWatermark(cardId, watermarks) <= successAtMs
    );
  }

  function writeConflict(
    run: RunRow,
    sample: UsageCycleSample,
    measuredAtMs: number,
    kind: UsageConflictRecord["kind"],
    observation: UsageCycleObservation,
  ): void {
    conn.run(
      `INSERT OR IGNORE INTO usage_conflicts (
         series_id, at_ms, remaining_percent, existing_remaining_percent, kind,
         collector_run_id, collector_session_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        sample.series.rowId,
        measuredAtMs,
        sample.remainingPercent,
        run.remaining_percent,
        kind,
        observation.collectorRunId,
        observation.collectorSessionId,
      ],
    );
  }

  /** Insert a sample in a gap and break the link into the following run. */
  function insertGapRun(
    sample: UsageCycleSample,
    measuredAtMs: number,
    observation: UsageCycleObservation,
    attemptedAtMs: number,
  ): void {
    insertRun(sample, measuredAtMs, false, { ...observation, attemptedAtMs });
    conn.run(
      `UPDATE usage_runs SET linked = 0 WHERE run_id = (
         SELECT run_id FROM usage_runs
         WHERE series_id = ? AND first_at_ms > ?
         ORDER BY first_at_ms, run_id LIMIT 1
       )`,
      [sample.series.rowId, measuredAtMs],
    );
  }

  function writeSample(
    sample: UsageCycleSample,
    observation: UsageCycleObservation,
    watermarks: Map<string, number>,
  ): void {
    if (!Number.isFinite(sample.remainingPercent) || !Number.isFinite(sample.measuredAtMs)) return;
    const measuredAtMs = Math.round(sample.measuredAtMs);
    const attemptedAtMs = observation.attemptedAtMs ?? observation.nowMs;
    upsertSeries(sample.series, measuredAtMs);

    // Fast path: an append-only sample newer than the latest run cannot be
    // covered by any run, so the covering lookup is only needed for replays
    // and out-of-order observations (D3).
    const latest = latestRun(sample.series.rowId);
    const covering =
      latest !== null && measuredAtMs <= latest.last_at_ms
        ? coveringRuns(sample.series.rowId, measuredAtMs)
        : [];
    if (covering.length > 0) {
      const sameValueRun = covering.find((run) =>
        sameValue(run, sample.remainingPercent, sample.quantity, sample.capacityKey),
      );
      if (sameValueRun !== undefined) {
        // A compressed run stores only its endpoints, so an interior sample
        // cannot be distinguished from a replay under a new cycle id. Counting
        // it would inflate sample_count on every cache replay; conservative
        // semantics count endpoints and newly inserted runs only.
        //
        // An exact endpoint replay (same time and value) is the same
        // measurement, not a new success. It must never advance
        // `attempted_at_ms`: otherwise a cached replay would mask an
        // intervening failed attempt and keep continuity alive. Reset-only
        // differences at the same time cannot be ordered, so the stored
        // endpoint keeps its original reset evidence (documented ignore).
        return;
      }
      // A different value at/inside stored evidence never splits or fabricates
      // an endpoint: it is conflict evidence the derivation renders as uncertain.
      const interior = covering.find(
        (run) => run.first_at_ms < measuredAtMs && run.last_at_ms > measuredAtMs,
      );
      writeConflict(
        interior ?? (covering[0] as RunRow),
        sample,
        measuredAtMs,
        interior !== undefined ? "inside-run" : "same-time",
        observation,
      );
      return;
    }
    if (latest !== null && measuredAtMs <= latest.last_at_ms) {
      insertGapRun(sample, measuredAtMs, observation, attemptedAtMs);
      return;
    }

    const linked =
      latest !== null &&
      isContinuous(latest, sample.series.cardId, measuredAtMs, observation, watermarks);
    if (
      latest !== null &&
      linked &&
      sameMeasurement(latest, sample, observation.intervalMs) &&
      measuredAtMs > latest.last_at_ms
    ) {
      conn.run(
        `UPDATE usage_runs SET
           last_at_ms = ?, sample_count = sample_count + 1,
           reset_at_ms = COALESCE(?, reset_at_ms),
           reset_precision = COALESCE(?, reset_precision),
           attempted_at_ms = ?
         WHERE run_id = ?`,
        [
          measuredAtMs,
          sample.resetAtMs ?? null,
          sample.resetPrecision ?? null,
          attemptedAtMs,
          latest.run_id,
        ],
      );
      return;
    }
    insertRun(sample, measuredAtMs, linked, { ...observation, attemptedAtMs });
  }

  function writeInterruption(
    interruption: UsageCycleInterruption,
    observation: UsageCycleObservation,
  ): void {
    if (!Number.isFinite(interruption.atMs)) return;
    const atMs = Math.round(interruption.atMs);
    const last = conn.get<{
      interruption_id: number;
      kind: string;
      last_at_ms: number;
      count: number;
      collector_session_id: string;
    }>(
      "SELECT interruption_id, kind, last_at_ms, count, collector_session_id FROM usage_interruptions WHERE card_id = ? ORDER BY last_at_ms DESC, interruption_id DESC LIMIT 1",
      [interruption.cardId],
    );
    if (
      last !== null &&
      last.kind === interruption.kind &&
      last.collector_session_id === observation.collectorSessionId &&
      atMs >= last.last_at_ms &&
      atMs - last.last_at_ms <= 2 * observation.intervalMs
    ) {
      // A successful attempt between two failures ends the span; never
      // compress across it even when the timer gap is small.
      const success = conn.get<{ present: number }>(
        `SELECT 1 AS present FROM usage_runs r
         JOIN usage_series s ON s.series_id = r.series_id
         WHERE s.card_id = ? AND COALESCE(r.attempted_at_ms, r.last_at_ms) > ?
           AND COALESCE(r.attempted_at_ms, r.last_at_ms) < ?
         LIMIT 1`,
        [interruption.cardId, last.last_at_ms, atMs],
      );
      if (success === null) {
        conn.run(
          "UPDATE usage_interruptions SET last_at_ms = ?, count = count + 1 WHERE interruption_id = ?",
          [atMs, last.interruption_id],
        );
        return;
      }
    }
    conn.run(
      `INSERT INTO usage_interruptions (card_id, provider_id, kind, first_at_ms, last_at_ms, count, collector_session_id)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
      [
        interruption.cardId,
        interruption.providerId,
        interruption.kind,
        atMs,
        atMs,
        observation.collectorSessionId,
      ],
    );
  }

  function recordMissingRows(
    observation: UsageCycleObservation,
    observedByCard: Map<string, { cardId: string; providerId: string; atMs: number }>,
    sampledSeries: ReadonlySet<string>,
    interruptedCards: Set<string>,
  ): void {
    // Only cards this collector previously observed in this collector session
    // may produce missing-row evidence. A card another process/credential owns
    // must never be reported missing here.
    const previouslyObserved = new Map<string, string>();
    for (const row of conn.all<{ card_id: string; provider_id: string }>(
      `SELECT DISTINCT s.card_id, s.provider_id FROM usage_series s
       WHERE EXISTS (
         SELECT 1 FROM usage_runs r
         WHERE r.series_id = s.series_id AND r.collector_session_id = ?
       ) OR EXISTS (
         SELECT 1 FROM usage_interruptions i
         WHERE i.card_id = s.card_id AND i.collector_session_id = ?
       )`,
      [observation.collectorSessionId, observation.collectorSessionId],
    )) {
      previouslyObserved.set(row.card_id, row.provider_id);
    }
    const attemptAtMs = observation.attemptedAtMs ?? observation.nowMs;
    const missing = new Map<string, { providerId: string; atMs: number }>();
    const seriesForCards = () => {
      const cardIds = [...observedByCard.keys()];
      if (cardIds.length === 0) return [];
      return conn.all<{ series_id: string; card_id: string; provider_id: string }>(
        `SELECT series_id, card_id, provider_id FROM usage_series WHERE card_id IN (${placeholders(cardIds.length)})`,
        cardIds,
      );
    };
    for (const series of seriesForCards()) {
      const card = observedByCard.get(series.card_id);
      if (card === undefined || sampledSeries.has(series.series_id)) continue;
      if (!previouslyObserved.has(series.card_id)) continue;
      missing.set(series.card_id, { providerId: series.provider_id, atMs: attemptAtMs });
    }

    const providerIds = [...new Set(observation.providerIds)];
    if (providerIds.length > 0) {
      const dropped = conn.all<{ card_id: string; provider_id: string }>(
        `SELECT DISTINCT card_id, provider_id FROM usage_series WHERE provider_id IN (${placeholders(providerIds.length)})`,
        providerIds,
      );
      for (const series of dropped) {
        if (observedByCard.has(series.card_id) || interruptedCards.has(series.card_id)) continue;
        if (!previouslyObserved.has(series.card_id)) continue;
        missing.set(series.card_id, { providerId: series.provider_id, atMs: attemptAtMs });
      }
    }

    for (const [cardId, entry] of missing) {
      if (interruptedCards.has(cardId)) continue;
      interruptedCards.add(cardId);
      writeInterruption(
        { cardId, providerId: entry.providerId, kind: "missing-row", atMs: entry.atMs },
        observation,
      );
    }
  }

  /** Body of one collector cycle; the caller owns the transaction. */
  function writeCycleBody(observation: UsageCycleObservation): void {
    const observedByCard = new Map(
      observation.observedCards.map((card) => [card.cardId, card] as const),
    );
    const sampledSeries = new Set(observation.samples.map((sample) => sample.series.rowId));
    const interruptedCards = new Set(observation.interruptions.map((item) => item.cardId));
    const watermarks = new Map<string, number>();
    for (const sample of observation.samples) writeSample(sample, observation, watermarks);
    for (const interruption of observation.interruptions) {
      writeInterruption(interruption, observation);
    }
    recordMissingRows(observation, observedByCard, sampledSeries, interruptedCards);
  }

  function recordCycle(observation: UsageCycleObservation): void {
    if (recentCycles.has(observation.collectorRunId)) return;
    conn.exec("BEGIN IMMEDIATE");
    try {
      writeCycleBody(observation);
      conn.exec("COMMIT");
    } catch (error) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // the original failure is the one worth reporting
      }
      throw error;
    }
    rememberCycle(observation.collectorRunId);
  }

  function importGeneration(harness: UsageImportHarness): number {
    const row = conn.get<{ value: string }>("SELECT value FROM usage_meta WHERE key = ?", [
      importGenerationKey(harness),
    ]);
    if (row === null) return 0;
    const parsed = Number(row.value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  /**
   * One fenced import write: a `BEGIN IMMEDIATE` transaction that re-reads
   * `harness`'s generation before writing anything. Several hosts share this
   * database and each has its own in-process gate, so only a check inside the
   * write transaction can see another host's deletion. `write` returns the
   * synthetic collector cycle id it committed, if any: the in-memory replay
   * window remembers it only once the commit has landed.
   */
  function fencedImportWrite(
    harness: UsageImportHarness,
    expectedGeneration: number | undefined,
    write: () => string | undefined,
  ): UsageImportWriteOutcome {
    let committedCycleId: string | undefined;
    conn.exec("BEGIN IMMEDIATE");
    try {
      if (expectedGeneration !== undefined && importGeneration(harness) !== expectedGeneration) {
        conn.exec("COMMIT");
        return "superseded";
      }
      committedCycleId = write();
      conn.exec("COMMIT");
    } catch (error) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // the original failure is the one worth reporting
      }
      throw error;
    }
    if (committedCycleId !== undefined) rememberCycle(committedCycleId);
    return "recorded";
  }

  /** Upsert imported invocations; the caller owns the transaction. */
  function writeInvocations(
    harness: UsageImportHarness,
    invocations: readonly UsageImportedInvocation[],
  ): void {
    for (const invocation of invocations) {
      if (!Number.isFinite(invocation.atMs)) continue;
      const tokens = invocation.tokens;
      const atMs = Math.round(invocation.atMs);
      // Store-boundary sanitization: a caller outside the parser still cannot
      // persist a transcript-controlled model id or effort string.
      const model = sanitizeUsageImportModelId(invocation.model) ?? "unknown";
      const effort = sanitizeUsageImportEffort(invocation.effort);
      conn.run(
        `INSERT INTO usage_import_invocations (
           harness, dedupe_key, at_ms, model, effort,
           input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
           output_tokens, reasoning_tokens,
           session_key, thread_key, account_hint
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(harness, dedupe_key) DO UPDATE SET
           at_ms = MIN(usage_import_invocations.at_ms, excluded.at_ms),
           model = CASE
             WHEN usage_import_invocations.model = 'unknown' AND excluded.model <> 'unknown'
               THEN excluded.model
             ELSE usage_import_invocations.model
           END,
           effort = COALESCE(usage_import_invocations.effort, excluded.effort),
           input_tokens = MAX(usage_import_invocations.input_tokens, excluded.input_tokens),
           cache_read_tokens = MAX(usage_import_invocations.cache_read_tokens, excluded.cache_read_tokens),
           cache_write_tokens = MAX(usage_import_invocations.cache_write_tokens, excluded.cache_write_tokens),
           cache_write_1h_tokens = MAX(usage_import_invocations.cache_write_1h_tokens, excluded.cache_write_1h_tokens),
           output_tokens = MAX(usage_import_invocations.output_tokens, excluded.output_tokens),
           reasoning_tokens = MAX(usage_import_invocations.reasoning_tokens, excluded.reasoning_tokens),
           session_key = COALESCE(usage_import_invocations.session_key, excluded.session_key),
           thread_key = COALESCE(usage_import_invocations.thread_key, excluded.thread_key),
           account_hint = COALESCE(usage_import_invocations.account_hint, excluded.account_hint)`,
        [
          harness,
          invocation.dedupeKey,
          atMs,
          model,
          effort ?? null,
          counter(tokens.input),
          counter(tokens.cacheRead),
          counter(tokens.cacheWrite),
          counter(tokens.cacheWrite1h ?? 0),
          counter(tokens.output),
          counter(tokens.reasoning),
          invocation.nativeSessionKey ?? null,
          invocation.threadKey ?? null,
          invocation.accountHint ?? null,
        ],
      );
      for (const messageKey of invocation.nativeMessageKeys ?? []) {
        conn.run(
          `INSERT OR IGNORE INTO usage_import_invocation_keys (harness, dedupe_key, message_key)
           VALUES (?, ?, ?)`,
          [harness, invocation.dedupeKey, messageKey],
        );
      }
    }
  }

  function recordImportedInvocations(
    harness: UsageImportHarness,
    invocations: readonly UsageImportedInvocation[],
    expectedGeneration?: number,
  ): UsageImportWriteOutcome {
    if (invocations.length === 0) return "recorded";
    return fencedImportWrite(harness, expectedGeneration, () => {
      writeInvocations(harness, invocations);
      return undefined;
    });
  }

  /** The synthetic cycle one Codex import batch commits, when it has readings. */
  function codexImportCycle(
    observations: readonly UsageImportedCodexRateLimit[],
  ): UsageCycleObservation | undefined {
    const samples: UsageCycleSample[] = [];
    for (const observation of observations) {
      if (!Number.isFinite(observation.atMs) || !Number.isFinite(observation.usedPercent)) continue;
      const atMs = Math.round(observation.atMs);
      const cardId = codexImportCardId(observation);
      const identity = codexWindowIdentity(observation);
      const planKey =
        observation.planType !== undefined && observation.planType.trim().length > 0
          ? `${PLAN_KEY_PREFIX}${hashQuotaCardIdentity(CODEX_IMPORT_PROVIDER, observation.planType)}`
          : undefined;
      samples.push({
        series: {
          rowId: `${cardId}#${identity.rowKey}`,
          cardId,
          rowKey: identity.rowKey,
          providerId: CODEX_IMPORT_PROVIDER,
          providerLabel: CODEX_IMPORT_PROVIDER_LABEL,
          // Plan display labels are never persisted; the hashed identity below
          // still detects a plan change as an identity boundary.
          label: identity.label,
          metricJson: JSON.stringify(identity.metric),
          measurement: "provider-observed",
          source: "codex-import",
        },
        remainingPercent: Math.max(0, Math.min(100, 100 - observation.usedPercent)),
        ...(observation.resetsAtMs !== undefined && Number.isFinite(observation.resetsAtMs)
          ? { resetAtMs: Math.round(observation.resetsAtMs) }
          : {}),
        ...(observation.resetPrecision !== undefined
          ? { resetPrecision: observation.resetPrecision }
          : {}),
        ...(planKey !== undefined ? { capacityKey: planKey } : {}),
        measuredAtMs: atMs,
      });
    }
    if (samples.length === 0) return undefined;
    samples.sort((left, right) => left.measuredAtMs - right.measuredAtMs);
    const lastSample = samples.at(-1);
    if (lastSample === undefined) return undefined;
    codexImportSequence += 1;
    return {
      // Each import batch is one synthetic cycle. Re-reading the same points is
      // deduplicated by (series, time, value), never by this batch id.
      collectorRunId: `codex-import:${lastSample.measuredAtMs}:${codexImportSequence}`,
      collectorSessionId: "codex-import",
      intervalMs: 0,
      observedCards: [],
      providerIds: [],
      samples,
      interruptions: [],
      nowMs: lastSample.measuredAtMs,
    };
  }

  function recordCodexRateLimitObservations(
    observations: readonly UsageImportedCodexRateLimit[],
    expectedGeneration?: number,
  ): UsageImportWriteOutcome {
    const cycle = codexImportCycle(observations);
    if (cycle === undefined) return "recorded";
    return fencedImportWrite("codex", expectedGeneration, () => {
      writeCycleBody(cycle);
      return cycle.collectorRunId;
    });
  }

  function commitImportChunk(chunk: UsageImportChunk): UsageImportWriteOutcome {
    // Rate-limit readings are Codex import data: they are never written under
    // another harness's fence.
    const cycle =
      chunk.harness === "codex" && chunk.codexRateLimits !== undefined
        ? codexImportCycle(chunk.codexRateLimits)
        : undefined;
    return fencedImportWrite(chunk.harness, chunk.expectedGeneration, () => {
      if (chunk.openCodeRunKeys !== undefined) {
        retireImportInvocations(chunk.harness, chunk.openCodeRunKeys);
      }
      if (chunk.invocations !== undefined) writeInvocations(chunk.harness, chunk.invocations);
      if (cycle !== undefined) writeCycleBody(cycle);
      if (chunk.state !== undefined) writeImportStateRow(chunk.harness, chunk.state);
      return cycle?.collectorRunId;
    });
  }

  /**
   * Removes one harness's imported rows for responses another harness already
   * recorded. Matching is on the import's own dedupe keys inside the harness,
   * so no polled series, import cursor or other harness is reachable from here.
   * SQLite binds a limited number of parameters, so the keys are chunked.
   */
  function retireImportInvocations(harness: UsageImportHarness, keys: readonly string[]): void {
    const unique = [...new Set(keys.filter((key) => key.length > 0))];
    for (let start = 0; start < unique.length; start += IMPORT_DEDUPE_KEY_CHUNK) {
      const chunk = unique.slice(start, start + IMPORT_DEDUPE_KEY_CHUNK);
      const marks = placeholders(chunk.length);
      conn.run(
        `DELETE FROM usage_import_invocation_keys WHERE harness = ? AND dedupe_key IN (${marks})`,
        [harness, ...chunk],
      );
      conn.run(
        `DELETE FROM usage_import_invocations WHERE harness = ? AND dedupe_key IN (${marks})`,
        [harness, ...chunk],
      );
    }
  }

  function addImportExclusionKeys(keys: readonly string[]): void {
    const unique = [...new Set(keys.filter((key) => key.length > 0))];
    if (unique.length === 0) return;
    conn.exec("BEGIN IMMEDIATE");
    try {
      for (const key of unique) {
        conn.run("INSERT OR IGNORE INTO usage_import_exclusions (exclusion_key) VALUES (?)", [key]);
      }
      conn.exec("COMMIT");
    } catch (error) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // the original failure is the one worth reporting
      }
      throw error;
    }
  }

  /**
   * One harness's imported data is removed in a single write transaction, so a
   * reader never sees a half-deleted import: rows (invocations and their dedupe
   * keys), the Codex `codex-import` series with every run, interruption and
   * conflict that references one, and the persisted cursor. The exclusion set
   * is deliberately kept: it holds hashes of OpenCode's own Claude Agent
   * session/message identities and stays correct for a future re-import.
   * Polled series carry no import provenance and are never matched here.
   */
  function deleteImportedHistory(harness: UsageImportHarness): DeleteImportedHistoryResult {
    const codexImport = harness === "codex";
    conn.exec("BEGIN IMMEDIATE");
    try {
      const invocations =
        conn.get<{ total: number }>(
          "SELECT COUNT(*) AS total FROM usage_import_invocations WHERE harness = ?",
          [harness],
        )?.total ?? 0;
      conn.run("DELETE FROM usage_import_invocation_keys WHERE harness = ?", [harness]);
      conn.run("DELETE FROM usage_import_invocations WHERE harness = ?", [harness]);
      let rateLimitSeries = 0;
      if (codexImport) {
        // Every write path sets all three identities, so matching all of them
        // keeps the deletion complete without ever reaching a polled series.
        const importedSeries = `SELECT series_id FROM usage_series
           WHERE source = ? OR provider_id = ? OR card_id GLOB ?`;
        const importedParams = [
          CODEX_IMPORT_PROVIDER,
          CODEX_IMPORT_PROVIDER,
          `${CODEX_IMPORT_PROVIDER}:*`,
        ];
        rateLimitSeries =
          conn.get<{ total: number }>(
            `SELECT COUNT(*) AS total FROM usage_series
             WHERE source = ? OR provider_id = ? OR card_id GLOB ?`,
            importedParams,
          )?.total ?? 0;
        conn.run(
          `DELETE FROM usage_conflicts WHERE series_id IN (${importedSeries})`,
          importedParams,
        );
        conn.run(`DELETE FROM usage_runs WHERE series_id IN (${importedSeries})`, importedParams);
        conn.run("DELETE FROM usage_interruptions WHERE provider_id = ? OR card_id GLOB ?", [
          CODEX_IMPORT_PROVIDER,
          `${CODEX_IMPORT_PROVIDER}:*`,
        ]);
        conn.run(
          `DELETE FROM usage_series
           WHERE source = ? OR provider_id = ? OR card_id GLOB ?`,
          importedParams,
        );
      }
      // Removing the cursor row is what makes a later run re-read from offset 0:
      // the importer only resumes a persisted cursor, and re-reading is
      // idempotent through the dedupe keys.
      conn.run("DELETE FROM usage_meta WHERE key = ?", [`import_state:${harness}`]);
      // The fence: incrementing the generation in this transaction supersedes
      // every scan another host started, so none of them can write this
      // harness's rows or restore its cursor after the commit.
      conn.run(
        `INSERT INTO usage_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [importGenerationKey(harness), String(importGeneration(harness) + 1)],
      );
      conn.exec("COMMIT");
      return { invocations, rateLimitSeries };
    } catch (error) {
      try {
        conn.exec("ROLLBACK");
      } catch {
        // the original failure is the one worth reporting
      }
      throw error;
    }
  }

  function getImportState(harness: UsageImportHarness): UsageImportState | undefined {
    const row = conn.get<{ value: string }>("SELECT value FROM usage_meta WHERE key = ?", [
      `import_state:${harness}`,
    ]);
    if (row === null) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      return undefined;
    }
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const value = parsed as Record<string, unknown>;
    const state: UsageImportState = {};
    if (typeof value.cursor === "string") state.cursor = value.cursor;
    if (typeof value.lastImportedAtMs === "number" && Number.isFinite(value.lastImportedAtMs)) {
      state.lastImportedAtMs = value.lastImportedAtMs;
    }
    if (value.status === "ok" || value.status === "unavailable" || value.status === "error") {
      state.status = value.status;
    }
    if (typeof value.enabled === "boolean") state.enabled = value.enabled;
    return state;
  }

  /** Persist one harness's import state; the caller owns the transaction. */
  function writeImportStateRow(harness: UsageImportHarness, state: UsageImportState): void {
    const value: UsageImportState = {};
    if (state.cursor !== undefined) value.cursor = state.cursor;
    if (state.lastImportedAtMs !== undefined && Number.isFinite(state.lastImportedAtMs)) {
      value.lastImportedAtMs = state.lastImportedAtMs;
    }
    if (state.status !== undefined) value.status = state.status;
    if (state.enabled !== undefined) value.enabled = state.enabled;
    conn.run(
      "INSERT INTO usage_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [`import_state:${harness}`, JSON.stringify(value)],
    );
  }

  function setImportState(
    harness: UsageImportHarness,
    state: UsageImportState,
    expectedGeneration?: number,
  ): UsageImportWriteOutcome {
    return fencedImportWrite(harness, expectedGeneration, () => {
      writeImportStateRow(harness, state);
      return undefined;
    });
  }

  /**
   * One harness group's totals: the shared cost accumulator plus the few
   * fields only an imported transcript records. The 1h-TTL cache-write split
   * lives in the accumulator, so pricing and the reported total agree.
   */
  type ImportedActivityGroup = UsageCostAccumulator & {
    providerId: string;
    modelId: string;
    effort?: string;
    stepCount: number;
    firstAtMs?: number;
    lastAtMs?: number;
  };

  function queryImportedActivity(
    query: UsageActivityQuery,
    harnesses: readonly UsageImportHarness[],
  ): UsageActivityResult {
    const active = USAGE_IMPORT_HARNESSES.filter((harness) => harnesses.includes(harness));
    const pricingCache = new Map<string, PricingResolution>();
    const intervals = query.intervals;
    const groupsByInterval: Map<string, ImportedActivityGroup>[] = intervals.map(
      () => new Map<string, ImportedActivityGroup>(),
    );

    if (active.length > 0 && intervals.length > 0) {
      // One range query for every interval; the contract keeps these sorted and
      // non-overlapping, so one ordered pass can bucket each row.
      const rangeStart = intervals[0]?.startMs ?? 0;
      const rangeEnd = intervals.at(-1)?.endMs ?? rangeStart;
      const rows = conn.all<{
        harness: string;
        model: string;
        effort: string | null;
        at_ms: number;
        input_tokens: number;
        cache_read_tokens: number;
        cache_write_tokens: number;
        cache_write_1h_tokens: number;
        output_tokens: number;
        reasoning_tokens: number;
      }>(
        `SELECT i.harness, i.model, i.effort, i.at_ms,
                i.input_tokens, i.cache_read_tokens, i.cache_write_tokens,
                i.cache_write_1h_tokens, i.output_tokens, i.reasoning_tokens
         FROM usage_import_invocations i
         WHERE i.at_ms > ? AND i.at_ms <= ?
           AND i.harness IN (${placeholders(active.length)})
           AND NOT EXISTS (
             SELECT 1 FROM usage_import_exclusions e WHERE e.exclusion_key = i.session_key
           )
           AND NOT EXISTS (
             SELECT 1 FROM usage_import_invocation_keys k
             JOIN usage_import_exclusions e ON e.exclusion_key = k.message_key
             WHERE k.harness = i.harness AND k.dedupe_key = i.dedupe_key
           )
         ORDER BY i.at_ms`,
        [rangeStart, rangeEnd, ...active],
      );
      let intervalIndex = 0;
      for (const row of rows) {
        while (
          intervalIndex < intervals.length &&
          row.at_ms > (intervals[intervalIndex]?.endMs ?? Number.NEGATIVE_INFINITY)
        ) {
          intervalIndex += 1;
        }
        const interval = intervals[intervalIndex];
        const groups = groupsByInterval[intervalIndex];
        if (interval === undefined || groups === undefined) break;
        if (row.at_ms <= interval.startMs) continue;
        const providerId = USAGE_IMPORT_PROVIDER_IDS[row.harness as UsageImportHarness];
        const effort = row.effort ?? undefined;
        const key = [providerId, row.model, effort ?? ""].join("\0");
        let accumulator = groups.get(key);
        if (accumulator === undefined) {
          accumulator = {
            ...createUsageCostAccumulator(),
            providerId,
            modelId: row.model,
            ...(effort === undefined ? {} : { effort }),
            stepCount: 0,
          };
          groups.set(key, accumulator);
        }
        const tokens: TokenBuckets = {
          input: row.input_tokens,
          cache_read: row.cache_read_tokens,
          cache_write: row.cache_write_tokens,
          output: row.output_tokens,
          reasoning: row.reasoning_tokens,
          ...(row.cache_write_1h_tokens > 0 ? { cache_write_1h: row.cache_write_1h_tokens } : {}),
        };
        accumulator.stepCount += 1;
        accumulator.firstAtMs =
          accumulator.firstAtMs === undefined
            ? row.at_ms
            : Math.min(accumulator.firstAtMs, row.at_ms);
        accumulator.lastAtMs =
          accumulator.lastAtMs === undefined
            ? row.at_ms
            : Math.max(accumulator.lastAtMs, row.at_ms);
        // A harness transcript carries its own recorded tokens, never a
        // recorded cost: no fallback is available here at all.
        addPricedUsageRow(
          accumulator,
          priceUsageRow(
            { providerID: providerId, modelID: row.model, tokens, atMs: row.at_ms },
            { cache: pricingCache },
          ),
        );
      }
    }

    return {
      intervals: intervals.map((interval, position) => {
        const entries: UsageActivityEntry[] = [...(groupsByInterval[position]?.values() ?? [])]
          .map((accumulator) => ({
            providerId: accumulator.providerId,
            modelId: accumulator.modelId,
            ...(accumulator.effort === undefined ? {} : { effort: accumulator.effort }),
            ...(accumulator.firstAtMs === undefined ? {} : { firstAtMs: accumulator.firstAtMs }),
            ...(accumulator.lastAtMs === undefined ? {} : { lastAtMs: accumulator.lastAtMs }),
            tokens: finalizeUsageCost(accumulator),
            stepCount: accumulator.stepCount,
          }))
          .sort(
            (left, right) =>
              left.providerId.localeCompare(right.providerId) ||
              left.modelId.localeCompare(right.modelId) ||
              (left.effort ?? "").localeCompare(right.effort ?? ""),
          );
        return {
          startMs: interval.startMs,
          endMs: interval.endMs,
          entries,
          ...importedPricingSummary(entries),
        };
      }),
    };
  }

  return {
    path,
    recordCycle,
    query: reader.query,
    queryLatestEpochs: reader.queryLatestEpochs,
    historyFacts: reader.historyFacts,
    getImportGeneration: importGeneration,
    recordImportedInvocations,
    recordCodexRateLimitObservations,
    commitImportChunk,
    addImportExclusionKeys,
    deleteImportedHistory,
    getImportState,
    setImportState,
    queryImportedActivity,
    close() {
      conn.close();
    },
  };
}

export async function openUsageStore(
  dbPath: string,
  options: { busyTimeoutMs?: number } = {},
): Promise<UsageStore> {
  const conn = await openOpenCodeSqliteWritable(dbPath, options);
  try {
    migrate(conn);
  } catch (error) {
    conn.close();
    throw error;
  }
  return createStore(conn, dbPath);
}

export const USAGE_READ_BUSY_TIMEOUT_MS = 250;

/**
 * Open an existing usage-history database read-only. A missing file throws
 * (the caller decides whether that means "no history"); no schema is created.
 * The dashboard read path must not stall behind another process's write lock.
 */
export async function openUsageStoreReadOnly(dbPath: string): Promise<UsageReadStore> {
  const conn = await openOpenCodeSqliteReadOnly(dbPath, {
    busyTimeoutMs: USAGE_READ_BUSY_TIMEOUT_MS,
  });
  try {
    return createReader(conn);
  } catch (error) {
    conn.close();
    throw error;
  }
}
