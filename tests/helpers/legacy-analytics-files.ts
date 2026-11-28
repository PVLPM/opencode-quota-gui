/**
 * The JSON Analytics persistence of v1.3.x (`analytics-v3.json` and its
 * `.presentation.json` sidecar), kept only to produce legacy files in tests.
 * Production code still reads and migrates these files but never writes them.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  ANALYTICS_SNAPSHOT_SCHEMA,
  ANALYTICS_SNAPSHOT_VERSION,
  type AnalyticsState,
  decodeAnalyticsPresentation,
  encodeAnalyticsPresentation,
  identityToTuple,
  type PersistedAnalyticsState,
  sessionColumns,
  type WarmAnalyticsPresentation,
} from "../../src/gui/analytics-state.js";

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The legacy compact index exactly as the JSON writer serialized it. */
export function encodeAnalyticsState(
  state: AnalyticsState,
  savedAtMs: number,
): PersistedAnalyticsState {
  const occurrences: PersistedAnalyticsState["occurrences"] = [];
  for (const occurrence of state.occurrences.values()) {
    const tuple: PersistedAnalyticsState["occurrences"][number] = [
      occurrence.fingerprintIndex,
      occurrence.sessionID,
      occurrence.messageID,
      occurrence.updatedAtMs,
    ];
    if (occurrence.variant !== undefined) tuple.push(occurrence.variant);
    occurrences.push(tuple);
  }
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
    sessions: Object.values(state.sessions)
      .sort((a, b) => compareIds(a.id, b.id))
      .map(sessionColumns),
    projects: Object.values(state.projects)
      .sort((a, b) => compareIds(a.id, b.id))
      .map((project) => [
        project.id,
        project.name ?? null,
        [...project.directories],
        [...project.worktrees],
      ]),
    // The legacy writer kept the warm presentation in its own sidecar.
    presentation: null,
  };
}

async function writeJson(path: string, value: unknown): Promise<boolean> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Write a legacy compact index (the payload is captured before any IO). */
export function writeLegacyAnalyticsSnapshot(
  path: string,
  state: AnalyticsState,
  savedAtMs: number,
): Promise<boolean> {
  return writeJson(path, encodeAnalyticsState(state, savedAtMs));
}

/** Write a legacy presentation sidecar with every session DTO kept. */
export function writeLegacyAnalyticsPresentation(
  path: string,
  state: AnalyticsState,
  savedAtMs: number,
): Promise<boolean> {
  return writeJson(path, encodeAnalyticsPresentation(state, savedAtMs));
}

export async function readLegacyAnalyticsPresentation(
  path: string,
): Promise<WarmAnalyticsPresentation | undefined> {
  try {
    if (!existsSync(path)) return undefined;
    return decodeAnalyticsPresentation(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch {
    return undefined;
  }
}
