/**
 * The host's last known recorded-activity snapshot, one per Usage range.
 *
 * The enrichment read starts the analytics worker, so on a cold open (a
 * restarted plugin, a new renderer) it is the slowest read the Usage view makes.
 * The owner asked for the numbers already recorded last time to paint
 * immediately, with a spinner while the read revalidates them. This file is that
 * "last time": a derived payload, rebuildable at any moment, never quota
 * history and never a source of truth.
 *
 * It carries only what the payload already carries — account keys, provider
 * ids, token stacks, model ids — so no credential, transcript text or account
 * label can reach it. A missing, unreadable or foreign file is simply no
 * retained payload; the read answers on its own.
 *
 * It also carries only the *window totals*, not the elementary intervals: a
 * week of polling is seventeen thousand intervals across the owner's cards (over
 * four megabytes), while the first paint needs one sum per window. Persisting
 * the sums keeps the file at a few kilobytes and the write cheap enough to run
 * on every enrichment read; per-step tooltip numbers arrive with the read that
 * certifies them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { addCostedTokens, emptyCostedTokens } from "../contracts/dashboard.js";
import type {
  UsageAccountActivity,
  UsageActivityIntervalTotals,
  UsageActivitySnapshot,
  UsageActivityWindowTotals,
  UsageRangeKey,
} from "../contracts/usage.js";
import { writeJsonAtomic } from "../lib/atomic-json.js";
import { getGuiPrivateStateDir } from "../lib/private-state-paths.js";

/** Bumped when the persisted shape changes; an older file is just ignored. */
export const USAGE_ACTIVITY_RETENTION_VERSION = 1 as const;
export const USAGE_ACTIVITY_RETENTION_FILE = "usage-activity.json";

export interface UsageActivityRetention {
  /** The last known snapshot for this range, if one was ever persisted. */
  read(range: UsageRangeKey): UsageActivitySnapshot | undefined;
  /**
   * Records a derived snapshot as the last known one. Resolves once the file is
   * in place, so a caller can finish its read knowing the next cold open is
   * served; it never rejects, because a failed write costs one slow open.
   */
  write(snapshot: UsageActivitySnapshot): Promise<void>;
}

export interface UsageActivityRetentionOptions {
  /** Persisted file path; defaults to this product's private state directory. */
  path?: string;
  /** Injectable clock for the saved-at stamp (tests pin it). */
  now?: () => number;
}

interface PersistedRange {
  savedAtMs: number;
  snapshot: UsageActivitySnapshot;
}

interface PersistedFile {
  version: number;
  ranges: Partial<Record<UsageRangeKey, PersistedRange>>;
}

/** True when the persisted payload is this product's own recorded-activity DTO. */
function isPersistedRange(value: unknown): value is PersistedRange {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.savedAtMs !== "number" || !Number.isFinite(record.savedAtMs)) return false;
  const snapshot = record.snapshot;
  if (typeof snapshot !== "object" || snapshot === null) return false;
  const payload = snapshot as Partial<UsageActivitySnapshot>;
  // The envelope this file is read for: a range, a moment and a card list. The
  // numbers inside are the payload's own and are re-derived on every read.
  return (
    typeof payload.range === "string" &&
    typeof payload.generatedAtMs === "number" &&
    Number.isFinite(payload.generatedAtMs) &&
    Array.isArray(payload.accounts)
  );
}

/**
 * One window's intervals collapsed into its own total: the sum the header prints
 * and the breakdown counts, over the window's own span. A retained window holds
 * one of these instead of every elementary interval.
 */
function windowTotals(window: UsageActivityWindowTotals): UsageActivityWindowTotals {
  if (window.intervals.length <= 1) return window;
  const tokens = emptyCostedTokens();
  let stepCount = 0;
  let incomplete = false;
  let unidentified = 0;
  let startMs = Number.POSITIVE_INFINITY;
  let endMs = Number.NEGATIVE_INFINITY;
  for (const interval of window.intervals) {
    addCostedTokens(tokens, interval.tokens);
    stepCount += interval.stepCount;
    incomplete ||= interval.incomplete;
    unidentified += interval.unidentifiedTokens ?? 0;
    startMs = Math.min(startMs, interval.startMs);
    endMs = Math.max(endMs, interval.endMs);
  }
  const total: UsageActivityIntervalTotals = {
    index: 0,
    startMs,
    endMs,
    tokens,
    stepCount,
    incomplete,
    ...(unidentified > 0 ? { unidentifiedTokens: unidentified } : {}),
  };
  // The pool is the window's identity, not its numbers: the retained first
  // paint groups it exactly as the read that wrote it did.
  return {
    rowId: window.rowId,
    ...(window.pool === undefined ? {} : { pool: window.pool }),
    intervals: [total],
  };
}

/** The persisted form of one payload: card totals and one sum per window. */
function summarize(snapshot: UsageActivitySnapshot): UsageActivitySnapshot {
  return {
    ...snapshot,
    accounts: snapshot.accounts.map((entry): UsageAccountActivity => {
      if (entry.state !== "recorded") return entry;
      // A running sync is a display state of this answer: the file keeps the
      // numbers, never the busy marker.
      const { syncing: _syncing, ...known } = entry;
      if (known.windows.length === 0) return known;
      return { ...known, windows: known.windows.map(windowTotals) };
    }),
  };
}

function decode(value: unknown): Partial<Record<UsageRangeKey, PersistedRange>> {
  if (typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>;
  if (record.version !== USAGE_ACTIVITY_RETENTION_VERSION) return {};
  const ranges = record.ranges;
  if (typeof ranges !== "object" || ranges === null) return {};
  const decoded: Partial<Record<UsageRangeKey, PersistedRange>> = {};
  for (const [range, entry] of Object.entries(ranges)) {
    if (!isPersistedRange(entry)) continue;
    // The file's own range key must agree with the payload it stores.
    if (entry.snapshot.range !== range) continue;
    decoded[range as UsageRangeKey] = entry;
  }
  return decoded;
}

/**
 * One lazily loaded file per instance: the first read or write resolves the path
 * and parses it, so constructing a retention store touches no disk and a host
 * that never opens Usage never creates the file.
 */
export function createUsageActivityRetention(
  options: UsageActivityRetentionOptions = {},
): UsageActivityRetention {
  const now = options.now ?? Date.now;
  let loaded = false;
  let ranges: Partial<Record<UsageRangeKey, PersistedRange>> = {};

  const path = (): string =>
    options.path ?? join(getGuiPrivateStateDir(), USAGE_ACTIVITY_RETENTION_FILE);

  function load(): void {
    if (loaded) return;
    loaded = true;
    try {
      ranges = decode(JSON.parse(readFileSync(path(), "utf8")));
    } catch {
      // Missing, unreadable, truncated or foreign: no retained payload.
      ranges = {};
    }
  }

  return {
    read(range) {
      load();
      return ranges[range]?.snapshot;
    },
    async write(snapshot) {
      load();
      // The `stale` marker belongs to a serve, never to the file: what is stored
      // is what a read once certified.
      const { stale: _marker, ...known } = snapshot;
      ranges = {
        ...ranges,
        [snapshot.range]: { savedAtMs: now(), snapshot: summarize(known) },
      };
      // Best effort: a failed write costs one slow cold open, never a read.
      try {
        await writeJsonAtomic(path(), {
          version: USAGE_ACTIVITY_RETENTION_VERSION,
          ranges,
        } satisfies PersistedFile);
      } catch {
        // The derived file is rebuildable; the read it came from still stands.
      }
    },
  };
}
