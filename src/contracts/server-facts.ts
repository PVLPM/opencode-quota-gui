/**
 * Accepted shapes for the bounded literals a diagnostics copy may carry.
 *
 * This list is the only place the shapes live: the transport guard, the server
 * collector and the copy formatter all validate through it, so a field accepted
 * in one place cannot be printed raw from another. Every pattern is a closed
 * charset — there is no free-form text field in a diagnostics payload.
 */

import type { DashboardServerFacts, UsageStoreEngine } from "./dashboard.js";

/** `win32`, `darwin`, `linux`, `freebsd`: a process platform name, never a path. */
const PLATFORM = /^[a-z][a-z0-9]{0,15}$/u;
/** `10.0.22631`, `6.8.0-45-generic`: a kernel release, never a device name. */
const RELEASE = /^[0-9][0-9A-Za-z._+-]{0,31}$/u;
/** `x64`, `arm64`, `ia32`, `ppc64`: a process architecture name. */
const ARCH = /^[a-z0-9][a-z0-9_]{0,15}$/u;
/** `v22.11.0`, `v20.0.0-rc.1`: a Node runtime version. */
const NODE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,20})?$/u;
/** `2.2.1`: the numeric core of the OpenCode host version. */
const HOST_VERSION = /^\d+\.\d+\.\d+$/u;
/** Mirrors `VERSION_PATTERN` in scripts/build-identity.mjs. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
/** Mirrors `BUILD_PATTERN` in scripts/build-identity.mjs: a short sha, `-dirty` allowed. */
const BUILD = /^[a-f0-9]{7,40}(?:-dirty)?$/u;
/** Date only (`YYYY-MM-DD`); a diagnostics copy never carries a clock time. */
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

const SERVER_FACT_PATTERNS = {
  platform: PLATFORM,
  release: RELEASE,
  arch: ARCH,
  node: NODE,
  hostVersion: HOST_VERSION,
  version: VERSION,
  build: BUILD,
  date: DATE,
} as const;

export type ServerFactTextKind = keyof typeof SERVER_FACT_PATTERNS;

/** A validated literal of one known kind, or `undefined`: never free-form text. */
export function serverFactText(value: unknown, kind: ServerFactTextKind): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return SERVER_FACT_PATTERNS[kind].test(value) ? value : undefined;
}

/**
 * One usage-history section, built the same way on both sides of the transport:
 * a part that is absent stays absent, so the copy prints `unknown` for it
 * instead of inventing a zero.
 */
export function usageHistoryFacts(parts: {
  engine: UsageStoreEngine;
  schemaVersion?: number | undefined;
  seriesCount?: number | undefined;
  oldestReadingDate?: string | undefined;
  newestReadingDate?: string | undefined;
}): NonNullable<DashboardServerFacts["usageHistory"]> {
  return {
    engine: parts.engine,
    ...(parts.schemaVersion !== undefined ? { schemaVersion: parts.schemaVersion } : {}),
    ...(parts.seriesCount !== undefined ? { seriesCount: parts.seriesCount } : {}),
    ...(parts.oldestReadingDate !== undefined
      ? { oldestReadingDate: parts.oldestReadingDate }
      : {}),
    ...(parts.newestReadingDate !== undefined
      ? { newestReadingDate: parts.newestReadingDate }
      : {}),
  };
}
