/**
 * Compact, versioned analytics snapshot persistence (schema v5).
 *
 * The worker owns the large in-memory analytics index. Persistence keeps one
 * compact fingerprint contribution dictionary (referenced by numeric index),
 * occurrence membership (message/session identity, revision watermark, recorded
 * reasoning effort), the stable source identity, the coverage extent/frontier,
 * the trusted source cursor and rare-repair wall time. The compact index
 * excludes raw message JSON, assistant agent strings, compaction markers, and
 * duplicate raw rows. A separate local presentation sidecar may carry bounded
 * Home/Project/Session DTO detail (including the DTO's agent fields and
 * compaction markers).
 */
import { existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { HomeSnapshot, ProjectSnapshot, SessionSnapshot } from "../contracts/dashboard.js";
import { isRangeKey, type RangeKey } from "../contracts/ranges.js";
import { getOpencodeRuntimeDirs } from "../lib/opencode-runtime-paths.js";
import {
  type OpenCodeProjectInfo,
  type OpenCodeRawAssistantRow,
  type OpenCodeSessionInfo,
  type OpenCodeSourceIdentity,
  rawAssistantRowFingerprint,
} from "../lib/opencode-storage.js";
import { getAnalyticsPricingFingerprint } from "./analytics-pricing-revision.js";
import { createGuiLogger, type GuiLogger } from "./log.js";

/** 4: compact fingerprints carry unknown-vs-zero cache telemetry (v3 files rebuild). */
/** 5: compact occurrences persist recorded reasoning effort (v4 files rebuild). */
export const ANALYTICS_SNAPSHOT_VERSION = 5;
export const ANALYTICS_SNAPSHOT_SCHEMA = "ocq-analytics-state";
/**
 * Warm DTO aggregation semantics. This is separate from the compact candidate
 * version because the presentation cache is disposable: a sidecar written
 * under older semantics (for example before zero-token rows were excluded from
 * usage rollups, or before exact historical temporal pricing) must be rebuilt,
 * not served as if it were current. 5 adds recorded-cost fallback provenance to
 * cost totals. 6 adds input-source markers to session steps; older payloads
 * would render without them. 7 places markers by assistant creation time or
 * explicit parent linkage, so 6 payloads can mark a step that was already
 * running when the input arrived. 8 adds project composition buckets and
 * Claude Agent alias pricing provenance; 7 payloads carry neither field.
 */
export const ANALYTICS_PRESENTATION_VERSION = 8;

export interface AnalyticsCoverage {
  /** Inclusive start; absent means the lifetime read reached the beginning. */
  sinceMs?: number;
  /** Inclusive end of the loaded completion window. */
  untilMs: number;
}

/** One compact contribution tuple: the ten upstream fingerprint fields. */
export type CompactFingerprint = [
  createdAtMs: number,
  completedAtMs: number,
  providerID: string | null,
  modelID: string | null,
  input: number,
  output: number,
  reasoning: number,
  cacheRead: number,
  cacheWrite: number,
  cost: number | null,
  /** Bit 1: cache-read counter was not stored; bit 2: cache-write. 0 = both observed. */
  cacheMissing: number,
];

/** One physical occurrence of a fingerprint contribution. */
export interface Occurrence {
  /** Index into `AnalyticsState.fingerprints`. */
  fingerprintIndex: number;
  sessionID: string;
  messageID: string;
  /** `session_message.time_updated`; null when unavailable/non-numeric. */
  updatedAtMs: number | null;
  /** In-memory only: never persisted, so detail-only agents stay transient. */
  agent?: string;
  /** In-memory only, like `agent`: the recorded reasoning effort for session detail. */
  variant?: string;
}

/**
 * In-memory newest session DTOs retained. The serialized sidecar can keep
 * fewer because its byte budget is a disk cap, not a heap bound.
 */
export const ANALYTICS_PRESENTATION_SESSION_LIMIT = 8;

export type PresentationSessionEntry = [sessionId: string, snapshot: SessionSnapshot];

/**
 * Bounded warm presentation cache. Home/project DTOs are compact (buckets and
 * roots, no steps), so a warm worker can answer the first useful view without
 * rebuilding ownership/rollups from every occurrence. Session DTOs are
 * sidecar-only and LRU-ordered; an absent `session` is equivalent to `[]`.
 */
export interface AnalyticsPresentation {
  home: Partial<Record<RangeKey, HomeSnapshot>>;
  /** LRU-ordered [projectId, range, snapshot] entries. */
  project: Array<[projectId: string, range: RangeKey, snapshot: ProjectSnapshot]>;
  /** LRU-ordered [sessionId, snapshot] entries; absent legacy means empty. */
  session?: PresentationSessionEntry[];
}

/**
 * A warm sidecar plus the source identity it was written for. The token is
 * optional only for legacy files; an absent/invalid token can never certify the
 * DTOs against a different database.
 */
export interface WarmAnalyticsPresentation extends AnalyticsPresentation {
  sourceIdentity?: OpenCodeSourceIdentity;
  /** Sidecar save time; legacy sidecars may omit it. */
  savedAtMs?: number;
  /** Wall time of the last successful refresh captured with these DTOs. */
  frontierAtMs?: number;
  /** Coverage captured with these DTOs; legacy sidecars may omit it. */
  coverage?: AnalyticsCoverage;
  /** Combined pricing/temporal fingerprint used to derive these DTOs. */
  pricingRevision?: string;
}

export interface AnalyticsState {
  sessions: Record<string, OpenCodeSessionInfo>;
  projects: Record<string, OpenCodeProjectInfo>;
  /** Compact contribution tuples. */
  fingerprints: CompactFingerprint[];
  /** fingerprint string -> index (in-memory; rebuilt on decode). */
  fingerprintIndex: Map<string, number>;
  /** rowKey -> occurrence. */
  occurrences: Map<string, Occurrence>;
  /** Historical extent of loaded global rows; frontier freshness is separate. */
  extent?: AnalyticsCoverage;
  /** Stable replacement identity from the core snapshot transaction. */
  sourceIdentity?: OpenCodeSourceIdentity;
  /** Wall time of the last successful refresh (frontier freshness). */
  frontierAtMs: number;
  /** Wall time the compact index file was saved (when decoded). */
  savedAtMs?: number;
  /**
   * Trusted source `time_updated` frontier, capped at the wall time observed
   * when it was established. Absent means a full source baseline is required;
   * it must never be inferred from `frontierAtMs` or cached occurrence times.
   */
  sourceCursorAtMs?: number;
  /** Wall time of the last completed full reconciliation (7-day repair). */
  lastFullRepairAtMs?: number;
  /**
   * Earliest completion time known to be in the future when the last global
   * projection ran. Once wall time reaches it, the signature gate must not skip
   * the read that can finally include the row.
   */
  futureCompletionAtMs?: number;
  /**
   * Cheap source-change signature observed before the read that produced this
   * state. A later refresh with the same signature can skip revision discovery.
   */
  sourceSignature?: string;
  presentation?: AnalyticsPresentation;
}

export function rowKey(sessionID: string, messageID: string): string {
  return `${sessionID}\u0000${messageID}`;
}

function cacheMissingBits(row: OpenCodeRawAssistantRow): number {
  return (row.cacheReadMissing ? 1 : 0) | (row.cacheWriteMissing ? 2 : 0);
}

/** Contribution identity: the upstream fingerprint plus unknown-vs-zero cache telemetry. */
export function fingerprintOf(row: OpenCodeRawAssistantRow): string {
  const bits = cacheMissingBits(row);
  return bits === 0
    ? rawAssistantRowFingerprint(row)
    : `${rawAssistantRowFingerprint(row)}|${bits}`;
}

/**
 * `fingerprintOf(rowFromFingerprint(fingerprint, …))` without building the row:
 * the same JSON array `rawAssistantRowFingerprint` serializes (absent provider,
 * model and cost are `null` in both) plus the same cache-missing suffix.
 */
export function compactFingerprintKey(fingerprint: CompactFingerprint): string {
  const base = JSON.stringify([
    fingerprint[0],
    fingerprint[1],
    fingerprint[2],
    fingerprint[3],
    fingerprint[4],
    fingerprint[5],
    fingerprint[6],
    fingerprint[7],
    fingerprint[8],
    fingerprint[9],
  ]);
  const bits = fingerprint[10] & 3;
  return bits === 0 ? base : `${base}|${bits}`;
}

export function compactFingerprintOf(row: OpenCodeRawAssistantRow): CompactFingerprint {
  return [
    row.createdAtMs,
    row.completedAtMs,
    row.providerID ?? null,
    row.modelID ?? null,
    row.tokens.input,
    row.tokens.output,
    row.tokens.reasoning,
    row.tokens.cacheRead,
    row.tokens.cacheWrite,
    row.cost ?? null,
    cacheMissingBits(row),
  ];
}

export function rowFromFingerprint(
  fingerprint: CompactFingerprint,
  occurrence: Pick<Occurrence, "sessionID" | "messageID" | "agent" | "variant">,
): OpenCodeRawAssistantRow {
  const row: OpenCodeRawAssistantRow = {
    sessionID: occurrence.sessionID,
    messageID: occurrence.messageID,
    createdAtMs: fingerprint[0],
    completedAtMs: fingerprint[1],
    tokens: {
      input: fingerprint[4],
      output: fingerprint[5],
      reasoning: fingerprint[6],
      cacheRead: fingerprint[7],
      cacheWrite: fingerprint[8],
    },
  };
  if (fingerprint[2] !== null) row.providerID = fingerprint[2];
  if (fingerprint[3] !== null) row.modelID = fingerprint[3];
  if (fingerprint[9] !== null) row.cost = fingerprint[9];
  if (fingerprint[10] & 1) row.cacheReadMissing = true;
  if (fingerprint[10] & 2) row.cacheWriteMissing = true;
  if (occurrence.agent !== undefined) row.agent = occurrence.agent;
  if (occurrence.variant !== undefined) row.variant = occurrence.variant;
  return row;
}

interface PersistedAnalyticsStateV3 {
  version: typeof ANALYTICS_SNAPSHOT_VERSION;
  schema: typeof ANALYTICS_SNAPSHOT_SCHEMA;
  savedAtMs: number;
  frontierAtMs: number;
  /** Additive v3 field: absent/null in legacy files means "baseline required". */
  sourceCursorAtMs: number | null;
  /** Additive v3 field: absent/null in legacy files means "repair due". */
  lastFullRepairAtMs: number | null;
  /** Additive v3 field: absent/null means a revision scan is required. */
  sourceSignature: string | null;
  /** Additive v3 field: earliest completion still in the future at projection time. */
  futureCompletionAtMs: number | null;
  sourceIdentity: SourceIdentityTuple | null;
  extent: { sinceMs: number | null; untilMs: number } | null;
  fingerprints: CompactFingerprint[];
  occurrences: Array<
    [
      fingerprintIndex: number,
      sessionID: string,
      messageID: string,
      updatedAtMs: number | null,
      /** Additive v5 field: recorded `model.variant`; absent = unknown. */
      variant?: string | null,
    ]
  >;
  sessions: Array<
    [
      id: string,
      title: string | null,
      parentID: string | null,
      projectID: string | null,
      directory: string | null,
      createdMs: number | null,
      updatedMs: number | null,
      agent?: string | null,
    ]
  >;
  projects: Array<[id: string, name: string | null, directories: string[], worktrees: string[]]>;
  presentation: {
    home: Partial<Record<RangeKey, HomeSnapshot>>;
    project: Array<[projectId: string, range: RangeKey, snapshot: ProjectSnapshot]>;
  } | null;
}

/** One session's persisted columns, shared by the JSON and SQLite encoders. */
export function sessionColumns(
  session: OpenCodeSessionInfo,
): PersistedAnalyticsStateV3["sessions"][number] {
  return [
    session.id,
    session.title ?? null,
    session.parentID ?? null,
    session.projectID ?? null,
    session.directory ?? null,
    session.time?.created ?? null,
    session.time?.updated ?? null,
    session.agent ?? null,
  ];
}

/** Stable fields only; size/mtime are informational and never persisted. */
export type SourceIdentityTuple = [
  dbPath: string,
  exists: boolean,
  status: "ok" | "missing" | "unreadable",
  realPath: string | null,
  device: string | null,
  inode: string | null,
  birthtimeMs: number | null,
  schemaToken: string | null,
];

export type PersistedAnalyticsState = PersistedAnalyticsStateV3;

export function encodeAnalyticsState(
  state: AnalyticsState,
  savedAtMs: number,
): PersistedAnalyticsStateV3 {
  const occurrences: PersistedAnalyticsStateV3["occurrences"] = [];
  for (const occurrence of state.occurrences.values()) {
    const tuple: PersistedAnalyticsStateV3["occurrences"][number] = [
      occurrence.fingerprintIndex,
      occurrence.sessionID,
      occurrence.messageID,
      occurrence.updatedAtMs,
    ];
    if (occurrence.variant !== undefined) tuple.push(occurrence.variant);
    occurrences.push(tuple);
  }

  const sessions: PersistedAnalyticsStateV3["sessions"] = Object.values(state.sessions)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(sessionColumns);

  const projects: PersistedAnalyticsStateV3["projects"] = Object.values(state.projects)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((project) => [
      project.id,
      project.name ?? null,
      [...project.directories],
      [...project.worktrees],
    ]);

  return {
    version: ANALYTICS_SNAPSHOT_VERSION,
    schema: ANALYTICS_SNAPSHOT_SCHEMA,
    savedAtMs,
    frontierAtMs: state.frontierAtMs,
    sourceCursorAtMs: state.sourceCursorAtMs ?? null,
    lastFullRepairAtMs: state.lastFullRepairAtMs ?? null,
    sourceSignature: state.sourceSignature ?? null,
    futureCompletionAtMs: state.futureCompletionAtMs ?? null,
    sourceIdentity: state.sourceIdentity ? identityToTuple(state.sourceIdentity) : null,
    extent:
      state.extent === undefined
        ? null
        : { sinceMs: state.extent.sinceMs ?? null, untilMs: state.extent.untilMs },
    fingerprints: state.fingerprints,
    occurrences,
    sessions,
    projects,
    // The warm presentation cache lives in its own small sidecar so the big
    // index can load lazily after the first useful view.
    presentation: null,
  };
}

export function identityToTuple(identity: OpenCodeSourceIdentity): SourceIdentityTuple {
  return [
    identity.dbPath,
    identity.exists,
    identity.status,
    identity.realPath ?? null,
    identity.device ?? null,
    identity.inode ?? null,
    identity.birthtimeMs ?? null,
    identity.schemaToken ?? null,
  ];
}

export function identityFromTuple(tuple: SourceIdentityTuple): OpenCodeSourceIdentity {
  const identity: OpenCodeSourceIdentity = {
    dbPath: tuple[0],
    exists: tuple[1],
    status: tuple[2],
  };
  if (tuple[3] !== null) identity.realPath = tuple[3];
  if (tuple[4] !== null) identity.device = tuple[4];
  if (tuple[5] !== null) identity.inode = tuple[5];
  if (tuple[6] !== null) identity.birthtimeMs = tuple[6];
  if (tuple[7] !== null) identity.schemaToken = tuple[7];
  return identity;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCompactFingerprint(value: unknown): value is CompactFingerprint {
  if (!Array.isArray(value) || value.length !== 11) return false;
  if (!isFiniteNumber(value[0]) || !isFiniteNumber(value[1])) return false;
  if (!isStringOrNull(value[2]) || !isStringOrNull(value[3])) return false;
  for (let index = 4; index <= 8; index += 1) {
    if (!isFiniteNumber(value[index])) return false;
  }
  if (value[9] !== null && !isFiniteNumber(value[9])) return false;
  return value[10] === 0 || value[10] === 1 || value[10] === 2 || value[10] === 3;
}

function isOccurrenceTuple(value: unknown, fingerprintCount: number): boolean {
  if (!Array.isArray(value) || (value.length !== 4 && value.length !== 5)) return false;
  if (!Number.isInteger(value[0]) || value[0] < 0 || value[0] >= fingerprintCount) return false;
  if (value.length === 5 && !isStringOrNull(value[4])) return false;
  return (
    typeof value[1] === "string" &&
    value[1].length > 0 &&
    typeof value[2] === "string" &&
    value[2].length > 0 &&
    (value[3] === null || isFiniteNumber(value[3]))
  );
}

function isCompactSession(value: unknown): boolean {
  if (!Array.isArray(value) || (value.length !== 7 && value.length !== 8)) return false;
  if (value.length === 8 && !isStringOrNull(value[7])) return false;
  if (typeof value[0] !== "string" || value[0].length === 0) return false;
  if (!isStringOrNull(value[1]) || !isStringOrNull(value[2])) return false;
  if (!isStringOrNull(value[3]) || !isStringOrNull(value[4])) return false;
  return (
    (value[5] === null || isFiniteNumber(value[5])) &&
    (value[6] === null || isFiniteNumber(value[6]))
  );
}

function isCompactProject(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 4) return false;
  return (
    typeof value[0] === "string" &&
    value[0].length > 0 &&
    isStringOrNull(value[1]) &&
    isStringArray(value[2]) &&
    isStringArray(value[3])
  );
}

export function isSourceIdentityTuple(value: unknown): value is SourceIdentityTuple {
  if (!Array.isArray(value) || value.length !== 8) return false;
  if (typeof value[0] !== "string" || typeof value[1] !== "boolean") return false;
  if (value[2] !== "ok" && value[2] !== "missing" && value[2] !== "unreadable") return false;
  for (let index = 3; index <= 5; index += 1) {
    if (!isStringOrNull(value[index])) return false;
  }
  if (value[6] !== null && !isFiniteNumber(value[6])) return false;
  return isStringOrNull(value[7]);
}

function isPresentation(value: unknown): value is PersistedAnalyticsStateV3["presentation"] {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const home = record.home;
  if (home !== null && typeof home !== "object") return false;
  if (home) {
    for (const [range, snapshot] of Object.entries(home as Record<string, unknown>)) {
      if (!isRangeKey(range)) return false;
      if (typeof snapshot !== "object" || snapshot === null) return false;
      const candidate = snapshot as Record<string, unknown>;
      if (!Array.isArray(candidate.projects)) return false;
      if (typeof candidate.usage !== "object" || candidate.usage === null) return false;
    }
  }
  const project = record.project;
  if (!Array.isArray(project)) return false;
  for (const entry of project) {
    if (!Array.isArray(entry) || entry.length !== 3) return false;
    if (typeof entry[0] !== "string" || !isRangeKey(entry[1])) return false;
    if (typeof entry[2] !== "object" || entry[2] === null) return false;
    const snapshot = entry[2] as Record<string, unknown>;
    if (!Array.isArray(snapshot.roots)) return false;
    if (typeof snapshot.usage !== "object" || snapshot.usage === null) return false;
  }
  return true;
}

/** Parse and validate a persisted snapshot; any mismatch returns `undefined`. */
export function decodeAnalyticsState(value: unknown): AnalyticsState | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== ANALYTICS_SNAPSHOT_VERSION) return undefined;
  if (record.schema !== ANALYTICS_SNAPSHOT_SCHEMA) return undefined;
  if (!isFiniteNumber(record.frontierAtMs)) return undefined;
  if (!isFiniteNumber(record.savedAtMs)) return undefined;

  // Additive fields. A missing value is the safe legacy state: it forces a full
  // source baseline instead of guessing a cursor from wall/cached timestamps.
  const cursorValue = record.sourceCursorAtMs;
  if (cursorValue !== undefined && cursorValue !== null && !isFiniteNumber(cursorValue)) {
    return undefined;
  }
  const repairValue = record.lastFullRepairAtMs;
  if (repairValue !== undefined && repairValue !== null && !isFiniteNumber(repairValue)) {
    return undefined;
  }
  const signatureValue = record.sourceSignature;
  if (
    signatureValue !== undefined &&
    signatureValue !== null &&
    (!isStringOrNull(signatureValue) || signatureValue.length === 0 || signatureValue.length > 512)
  ) {
    return undefined;
  }
  const futureValue = record.futureCompletionAtMs;
  if (futureValue !== undefined && futureValue !== null && !isFiniteNumber(futureValue)) {
    return undefined;
  }

  const identityValue = record.sourceIdentity;
  if (
    identityValue !== null &&
    identityValue !== undefined &&
    !isSourceIdentityTuple(identityValue)
  ) {
    return undefined;
  }

  const coverageValue = record.extent;
  let extent: AnalyticsCoverage | undefined;
  if (coverageValue !== null && coverageValue !== undefined) {
    if (typeof coverageValue !== "object" || coverageValue === null) return undefined;
    const coverageRecord = coverageValue as Record<string, unknown>;
    const sinceMs = coverageRecord.sinceMs;
    const untilMs = coverageRecord.untilMs;
    if (!isFiniteNumber(untilMs)) return undefined;
    if (sinceMs !== null && !isFiniteNumber(sinceMs)) return undefined;
    if (typeof sinceMs === "number" && sinceMs > untilMs) return undefined;
    extent = sinceMs === null ? { untilMs } : { sinceMs, untilMs };
  }

  const sessionsValue = record.sessions;
  const projectsValue = record.projects;
  const fingerprintsValue = record.fingerprints;
  const occurrencesValue = record.occurrences;
  if (!Array.isArray(sessionsValue) || !sessionsValue.every(isCompactSession)) return undefined;
  if (!Array.isArray(projectsValue) || !projectsValue.every(isCompactProject)) return undefined;
  if (!Array.isArray(fingerprintsValue) || !fingerprintsValue.every(isCompactFingerprint)) {
    return undefined;
  }
  if (
    !Array.isArray(occurrencesValue) ||
    !occurrencesValue.every((entry) => isOccurrenceTuple(entry, fingerprintsValue.length))
  ) {
    return undefined;
  }
  if (!isPresentation(record.presentation)) return undefined;

  const sessions: Record<string, OpenCodeSessionInfo> = {};
  for (const session of sessionsValue as PersistedAnalyticsStateV3["sessions"]) {
    const info: OpenCodeSessionInfo = { id: session[0] };
    if (session[1] !== null) info.title = session[1];
    if (session[2] !== null) info.parentID = session[2];
    if (session[3] !== null) info.projectID = session[3];
    if (session[4] !== null) info.directory = session[4];
    if (typeof session[7] === "string") info.agent = session[7];
    if (session[5] !== null || session[6] !== null) {
      info.time = {
        ...(session[5] === null ? {} : { created: session[5] }),
        ...(session[6] === null ? {} : { updated: session[6] }),
      };
    }
    sessions[info.id] = info;
  }

  const projects: Record<string, OpenCodeProjectInfo> = {};
  for (const project of projectsValue as PersistedAnalyticsStateV3["projects"]) {
    const info: OpenCodeProjectInfo = {
      id: project[0],
      directories: [...project[2]],
      worktrees: [...project[3]],
    };
    if (project[1] !== null) info.name = project[1];
    projects[info.id] = info;
  }

  const fingerprints = fingerprintsValue as CompactFingerprint[];
  const fingerprintIndex = new Map<string, number>();
  for (let index = 0; index < fingerprints.length; index += 1) {
    const fingerprint = fingerprints[index];
    if (!fingerprint) return undefined;
    // Keyed exactly like the engine's runtime `internFingerprint`, so a
    // cache-missing tuple is found again after a restart.
    fingerprintIndex.set(compactFingerprintKey(fingerprint), index);
  }

  const occurrences = new Map<string, Occurrence>();
  for (const tuple of occurrencesValue as PersistedAnalyticsStateV3["occurrences"]) {
    const key = tuple[2];
    if (occurrences.has(key)) return undefined;
    occurrences.set(key, {
      fingerprintIndex: tuple[0],
      sessionID: tuple[1],
      messageID: tuple[2],
      updatedAtMs: tuple[3],
      ...(tuple[4] === undefined || tuple[4] === null ? {} : { variant: tuple[4] }),
    });
  }

  const persistedPresentation = record.presentation as
    | PersistedAnalyticsStateV3["presentation"]
    | undefined;

  const state: AnalyticsState = {
    sessions,
    projects,
    fingerprints,
    fingerprintIndex,
    occurrences,
    ...(extent ? { extent } : {}),
    ...(identityValue === null || identityValue === undefined
      ? {}
      : { sourceIdentity: identityFromTuple(identityValue) }),
    frontierAtMs: record.frontierAtMs,
    savedAtMs: record.savedAtMs,
    ...(typeof cursorValue === "number" ? { sourceCursorAtMs: cursorValue } : {}),
    ...(typeof repairValue === "number" ? { lastFullRepairAtMs: repairValue } : {}),
    ...(persistedPresentation
      ? {
          presentation: {
            home: persistedPresentation.home,
            project: persistedPresentation.project.map(
              ([projectId, range, snapshot]) =>
                [projectId, range, snapshot] as [string, RangeKey, ProjectSnapshot],
            ),
            // Session DTOs are sidecar-only; never restore them from the
            // compact index even if a legacy file happens to contain them.
          },
        }
      : {}),
  };
  if (isStringOrNull(signatureValue) && signatureValue !== null) {
    state.sourceSignature = signatureValue;
  }
  if (isFiniteNumber(futureValue)) state.futureCompletionAtMs = futureValue;
  return state;
}

export function defaultAnalyticsSnapshotPath(): string {
  return join(getOpencodeRuntimeDirs().stateDir, "opencode-quota-gui", "analytics-v3.json");
}

export function defaultAnalyticsPresentationPath(snapshotPath: string): string {
  return `${snapshotPath}.presentation.json`;
}

export interface PersistedPresentationFile {
  version: typeof ANALYTICS_SNAPSHOT_VERSION;
  presentationVersion: typeof ANALYTICS_PRESENTATION_VERSION;
  savedAtMs: number;
  frontierAtMs: number;
  sourceIdentity: SourceIdentityTuple | null;
  coverage: { sinceMs: number | null; untilMs: number } | null;
  /** Combined pricing/temporal fingerprint the DTO costs were derived from. */
  pricingRevision: string;
  presentation: {
    home: Partial<Record<RangeKey, HomeSnapshot>>;
    project: Array<[projectId: string, range: RangeKey, snapshot: ProjectSnapshot]>;
    session?: PresentationSessionEntry[];
  } | null;
}

export function encodeAnalyticsPresentation(
  state: AnalyticsState,
  savedAtMs: number,
): PersistedPresentationFile {
  const session = (state.presentation?.session ?? [])
    .slice(-ANALYTICS_PRESENTATION_SESSION_LIMIT)
    .map(
      ([sessionId, snapshot]) =>
        [sessionId, snapshot] as [sessionId: string, snapshot: SessionSnapshot],
    );
  return {
    version: ANALYTICS_SNAPSHOT_VERSION,
    presentationVersion: ANALYTICS_PRESENTATION_VERSION,
    savedAtMs,
    frontierAtMs: state.frontierAtMs,
    sourceIdentity: state.sourceIdentity ? identityToTuple(state.sourceIdentity) : null,
    coverage: state.extent
      ? { sinceMs: state.extent.sinceMs ?? null, untilMs: state.extent.untilMs }
      : null,
    pricingRevision: getAnalyticsPricingFingerprint(),
    presentation: state.presentation
      ? {
          home: state.presentation.home,
          project: state.presentation.project.map(
            ([projectId, range, snapshot]) =>
              [projectId, range, snapshot] as [string, RangeKey, ProjectSnapshot],
          ),
          ...(session.length > 0 ? { session } : {}),
        }
      : null,
  };
}

function isSessionSnapshot(value: unknown, sessionId: string): value is SessionSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.focusSessionId !== sessionId) return false;
  if (typeof record.projectId !== "string" || typeof record.projectName !== "string") return false;
  if (
    !Array.isArray(record.breadcrumbs) ||
    !Array.isArray(record.nodes) ||
    !Array.isArray(record.steps) ||
    !Array.isArray(record.compactionMarkers)
  ) {
    return false;
  }
  if (typeof record.ownSummary !== "object" || record.ownSummary === null) return false;
  if (typeof record.treeTotals !== "object" || record.treeTotals === null) return false;
  return typeof record.stepSemantics === "string";
}

/**
 * Legacy absence means empty. All present entries are validated before the
 * newest `ANALYTICS_PRESENTATION_SESSION_LIMIT` are retained; a malformed or
 * duplicate entry anywhere rejects the sidecar rather than trusting a
 * partially decoded cache.
 */
function decodePresentationSessions(value: unknown): PresentationSessionEntry[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const entries: PresentationSessionEntry[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) return undefined;
    const sessionId = entry[0];
    if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
    if (seen.has(sessionId)) return undefined;
    if (!isSessionSnapshot(entry[1], sessionId)) return undefined;
    seen.add(sessionId);
    entries.push([sessionId, entry[1]]);
  }
  return entries.slice(-ANALYTICS_PRESENTATION_SESSION_LIMIT);
}

export function decodeAnalyticsPresentation(value: unknown): WarmAnalyticsPresentation | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== ANALYTICS_SNAPSHOT_VERSION) return undefined;
  // Legacy sidecars predate zero-token usage exclusion; their DTOs cannot be
  // certified against current aggregation semantics, so rebuild them from the
  // compact index instead of serving possibly inflated steps/rollups.
  if (record.presentationVersion !== ANALYTICS_PRESENTATION_VERSION) return undefined;
  // Derived costs are only certified against the combined pricing and temporal
  // fingerprint they were computed from. A missing token is a pre-fingerprint
  // sidecar and is rebuilt just like a mismatch.
  const pricingRevision = record.pricingRevision;
  if (typeof pricingRevision !== "string") return undefined;
  if (pricingRevision !== getAnalyticsPricingFingerprint()) return undefined;
  if (!isFiniteNumber(record.savedAtMs)) return undefined;
  const identityValue = record.sourceIdentity;
  // Absent/null token is a readable legacy sidecar but cannot be verified.
  if (
    identityValue !== undefined &&
    identityValue !== null &&
    !isSourceIdentityTuple(identityValue)
  ) {
    return undefined;
  }
  if (!isPresentation(record.presentation)) return undefined;
  const presentation = record.presentation;
  if (!presentation) return undefined;
  const session = decodePresentationSessions((presentation as { session?: unknown }).session);
  if (session === undefined) return undefined;
  const frontierValue = record.frontierAtMs;
  if (frontierValue !== undefined && frontierValue !== null && !isFiniteNumber(frontierValue)) {
    return undefined;
  }

  const coverageValue = record.coverage;
  let coverage: AnalyticsCoverage | undefined;
  if (coverageValue !== undefined && coverageValue !== null) {
    if (typeof coverageValue !== "object") return undefined;
    const coverageRecord = coverageValue as Record<string, unknown>;
    const sinceMs = coverageRecord.sinceMs;
    const untilMs = coverageRecord.untilMs;
    if (!isFiniteNumber(untilMs)) return undefined;
    if (sinceMs !== null && !isFiniteNumber(sinceMs)) return undefined;
    if (typeof sinceMs === "number" && sinceMs > untilMs) return undefined;
    coverage = sinceMs === null ? { untilMs } : { sinceMs, untilMs };
  }

  return {
    home: presentation.home,
    project: presentation.project.map(
      ([projectId, range, snapshot]) =>
        [projectId, range, snapshot] as [string, RangeKey, ProjectSnapshot],
    ),
    session,
    ...(coverage ? { coverage } : {}),
    savedAtMs: record.savedAtMs,
    ...(typeof frontierValue === "number" ? { frontierAtMs: frontierValue } : {}),
    pricingRevision,
    sourceIdentity:
      identityValue === undefined || identityValue === null
        ? undefined
        : identityFromTuple(identityValue),
  };
}

const PRESENTATION_SIDECAR_SUFFIX = ".presentation.json";
export const PRESENTATION_MAX_SIDECAR_BYTES = 4 * 1024 * 1024;

function compactSnapshotPathForPresentationPath(path: string): string | undefined {
  if (!path.endsWith(PRESENTATION_SIDECAR_SUFFIX)) return undefined;
  const snapshotPath = path.slice(0, -PRESENTATION_SIDECAR_SUFFIX.length);
  return snapshotPath.length > 0 ? snapshotPath : undefined;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function withoutPresentationSessions(payload: string): string {
  const candidate = JSON.parse(payload) as PersistedPresentationFile;
  if (candidate.presentation) delete candidate.presentation.session;
  return JSON.stringify(candidate);
}

/**
 * Evict LRU-oldest session DTOs until the sidecar fits the compact snapshot
 * budget. Home/project are never dropped: if they alone exceed the budget the
 * fitted payload is still written, but sessions cannot add growth.
 */
function fitPresentationSessions(payload: string, budget: number): string {
  if (byteLength(payload) <= budget) return payload;
  const candidate = JSON.parse(payload) as PersistedPresentationFile;
  const session = candidate.presentation?.session;
  if (!session || session.length === 0) return payload;

  let fitted = payload;
  while (session.length > 0 && byteLength(fitted) > budget) {
    session.shift();
    fitted = JSON.stringify(candidate);
  }
  return fitted;
}

/** Atomically replace the small warm presentation sidecar. */
export async function saveAnalyticsPresentation(
  path: string,
  state: AnalyticsState,
  savedAtMs: number,
  hooks: AtomicSaveHooks = {},
): Promise<boolean> {
  let payload: string;
  try {
    // Capture the generation before the first await so queued writes cannot
    // encode a newer state under an older generation's completion.
    payload = JSON.stringify(encodeAnalyticsPresentation(state, savedAtMs));
  } catch {
    return false;
  }

  try {
    const compactSnapshotPath = compactSnapshotPathForPresentationPath(path);
    if (compactSnapshotPath === undefined) {
      payload = withoutPresentationSessions(payload);
    } else {
      let budget: number | undefined;
      try {
        const compact = await stat(compactSnapshotPath);
        if (compact.isFile()) {
          budget = Math.min(PRESENTATION_MAX_SIDECAR_BYTES, compact.size);
        }
      } catch {
        // No known compact snapshot: keep home/project, omit sessions rather
        // than serializing the compact state into this sidecar.
      }
      payload =
        budget === undefined
          ? withoutPresentationSessions(payload)
          : fitPresentationSessions(payload, budget);
    }
  } catch {
    return false;
  }

  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (hooks.beforeRename) await hooks.beforeRename();
    await rename(temporary, path);
    return true;
  } catch {
    try {
      if (existsSync(temporary)) await unlink(temporary);
    } catch {
      // Best effort: a stale temp file never becomes the live sidecar.
    }
    return false;
  }
}

export async function loadAnalyticsPresentation(
  path: string,
): Promise<WarmAnalyticsPresentation | undefined> {
  try {
    if (!existsSync(path)) return undefined;
    const text = await readFile(path, "utf8");
    return decodeAnalyticsPresentation(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

export interface AtomicSaveHooks {
  /** Test seam: runs after the temp file is durable and before the rename. */
  beforeRename?: () => void | Promise<void>;
}

/** Atomically replace the snapshot; a crash leaves the previous file intact. */
export async function saveAnalyticsSnapshot(
  path: string,
  state: AnalyticsState,
  savedAtMs: number,
  hooks: AtomicSaveHooks = {},
): Promise<boolean> {
  let payload: string;
  try {
    payload = JSON.stringify(encodeAnalyticsState(state, savedAtMs));
  } catch {
    return false;
  }
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (hooks.beforeRename) await hooks.beforeRename();
    await rename(temporary, path);
    return true;
  } catch {
    try {
      if (existsSync(temporary)) await unlink(temporary);
    } catch {
      // Best effort: a stale temp file never becomes the live snapshot.
    }
    return false;
  }
}

/** Load a snapshot; missing, corrupt, or unsupported files are ignored. */
export async function loadAnalyticsSnapshot(path: string): Promise<AnalyticsState | undefined> {
  await removeOrphanedAnalyticsTemps(path);
  try {
    if (!existsSync(path)) return undefined;
    const text = await readFile(path, "utf8");
    return decodeAnalyticsState(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

const analyticsLogger: GuiLogger = createGuiLogger();

/**
 * Exactly this module's writer temp naming for the compact snapshot and its
 * presentation sidecar: `<base>.<pid>.<base36>.tmp`. The shared atomic helpers
 * in `src/lib/atomic-json.ts` use `.tmp-<pid>-<ts>-<hex>` and must never match.
 */
const ANALYTICS_TEMP_PATTERN = /^analytics-v3\.json(?:\.presentation\.json)?\.\d+\.[a-z0-9]+\.tmp$/;

/** A concurrent writer mid-save is never touched; only abandoned temps are. */
const ANALYTICS_TEMP_ORPHAN_MAX_AGE_MS = 3_600_000;

function errorCodeOf(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "unknown";
}

/**
 * Removes the legacy JSON index, its presentation sidecar and their abandoned
 * temps once the SQLite store holds a validated replacement. A temp younger
 * than the orphan age may belong to a still-running older writer and is kept.
 * Never throws and never touches any other file.
 */
export async function removeLegacyAnalyticsFiles(snapshotPath: string): Promise<number> {
  let removed = 0;
  for (const path of [snapshotPath, defaultAnalyticsPresentationPath(snapshotPath)]) {
    try {
      const stats = await lstat(path);
      if (!stats.isFile()) continue;
      await unlink(path);
      removed += 1;
    } catch {
      // Absent or busy: nothing to reclaim now.
    }
  }
  await removeOrphanedAnalyticsTemps(snapshotPath);
  return removed;
}

/**
 * Best-effort removal of this writer's orphaned temp files next to the compact
 * snapshot. A crash between temp write and rename leaves them behind forever;
 * load/startup is the one place they can be reclaimed. Never throws, never
 * logs paths, and never touches any other file.
 */
async function removeOrphanedAnalyticsTemps(snapshotPath: string): Promise<void> {
  try {
    const directory = dirname(snapshotPath);
    const entries = await readdir(directory, { withFileTypes: true });
    const cutoffMs = Date.now() - ANALYTICS_TEMP_ORPHAN_MAX_AGE_MS;
    let removed = 0;
    for (const entry of entries) {
      if (!ANALYTICS_TEMP_PATTERN.test(entry.name)) continue;
      const candidate = join(directory, entry.name);
      try {
        const stats = await lstat(candidate);
        if (!stats.isFile() || stats.mtimeMs > cutoffMs) continue;
        await unlink(candidate);
        removed += 1;
      } catch {
        // Best effort: the temp file survives until the next load.
      }
    }
    if (removed > 0) {
      analyticsLogger.info("analytics orphaned snapshot temps removed", String(removed));
    }
  } catch (error) {
    const code = errorCodeOf(error);
    // No state directory yet (first run): nothing to reclaim, nothing to report.
    if (code === "ENOENT") return;
    analyticsLogger.warn("analytics orphaned snapshot temp cleanup failed", code);
  }
}
