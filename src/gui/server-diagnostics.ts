/**
 * Server-side debug facts for "Copy diagnostics".
 *
 * The Desktop settings page is a webview: it has no `process`, no filesystem and
 * no store handle, so everything it knows about the server is what this read
 * returns. The payload is deliberately narrow — closed names, counts and bounded
 * literals — because the page pastes it into a bug report. There are no paths,
 * usernames, account labels, ids, hashes, tokens, prompts or session ids here;
 * the page keeps its own provider, quota and settings projection.
 *
 * The read is passive: it opens no network request, starts no poller, never
 * starts the analytics worker, and never writes to the usage store. A fact it
 * cannot prove is reported as absent, and the page prints `unknown` for it.
 */

import { release as readOsRelease } from "node:os";

import { BUILD_IDENTITY } from "../contracts/build-identity.js";
import {
  ANALYTICS_WORKER_STATES,
  type AnalyticsWorkerState,
  DASHBOARD_CONTRACT_VERSION,
  type DashboardServerFacts,
  type PluginLoadMode,
  USAGE_HISTORY_IMPORT_STATUSES,
  type UsageHistoryImportStatus,
} from "../contracts/dashboard.js";
import {
  type ServerFactTextKind,
  serverFactText,
  usageHistoryFacts,
} from "../contracts/server-facts.js";
import { isUsageImportHarness, type UsageImportHarness } from "../contracts/usage.js";
import { redactAbsolutePaths, sanitizeSingleLineDisplayText } from "../lib/display-sanitize.js";
import type { UsageHistoryFacts } from "../lib/usage-store.js";
import type { UsageImportStatus } from "./usage-import-service.js";

/** A resolved install lives under `node_modules`; a checkout does not. */
const PACKAGE_LOAD_PATTERN = /[\\/]node_modules[\\/]/u;

const MAX_IMPORT_ENTRIES = 8;
const IMPORT_STATUSES: ReadonlySet<unknown> = new Set<unknown>(USAGE_HISTORY_IMPORT_STATUSES);

/** The usage-recorder reads this collector is allowed to consult. */
export interface ServerDiagnosticsUsageFacts {
  historyFacts(): Promise<UsageHistoryFacts | undefined>;
  importStatus(): Promise<readonly UsageImportStatus[]>;
}

/** Process facts, injectable so a test never depends on the machine it runs on. */
export interface ServerDiagnosticsEnvironment {
  readonly platform?: string;
  readonly arch?: string;
  readonly release?: string;
  readonly nodeVersion?: string;
  readonly loadMode?: PluginLoadMode;
  /** The module URL the load mode is derived from; defaults to this module. */
  readonly moduleUrl?: string;
}

/** Every seam one diagnostics read may consult. All are optional by design. */
export interface ServerDiagnosticsSources {
  /** OpenCode host version this host already resolved at startup. */
  readonly hostVersion?: string;
  /** The host's usage recorder; absent on a host without one. */
  readonly usage?: Partial<ServerDiagnosticsUsageFacts>;
  /** Closed analytics worker state; must never start the worker to answer. */
  readonly analyticsState?: () => AnalyticsWorkerState;
  readonly environment?: ServerDiagnosticsEnvironment;
}

/**
 * The kind of load this server entry came from. Only the kind is ever reported:
 * a path would carry a username and a checkout location into a bug report.
 */
export function pluginLoadMode(moduleUrl: string | undefined): PluginLoadMode {
  if (typeof moduleUrl !== "string" || moduleUrl.length === 0) return "unknown";
  if (!moduleUrl.startsWith("file:")) return "unknown";
  return PACKAGE_LOAD_PATTERN.test(moduleUrl) ? "package" : "local";
}

function systemText(value: unknown, kind: ServerFactTextKind): string | undefined {
  if (typeof value !== "string") return undefined;
  // One sanitizer pipeline for every string: strip control characters and
  // escape sequences, rewrite anything path-shaped, then require the field's
  // own charset. A value that fails is reported as unknown, never sent raw.
  const cleaned = redactAbsolutePaths(sanitizeSingleLineDisplayText(value)).trim();
  return serverFactText(cleaned, kind);
}

function readingDate(atMs: number | undefined): string | undefined {
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs <= 0) return undefined;
  const iso = new Date(atMs).toISOString();
  return iso.slice(0, 10);
}

function importStatus(value: unknown): UsageHistoryImportStatus {
  return IMPORT_STATUSES.has(value) ? (value as UsageHistoryImportStatus) : "unknown";
}

/** A closed worker state, or `unknown`: a throwing seam is never a diagnostic. */
function readAnalyticsState(read: (() => AnalyticsWorkerState) | undefined): AnalyticsWorkerState {
  if (read === undefined) return "unknown";
  try {
    const state = read();
    return (ANALYTICS_WORKER_STATES as readonly unknown[]).includes(state) ? state : "unknown";
  } catch {
    return "unknown";
  }
}

/** A bounded integer the contract accepts, or nothing at all. */
function boundedCount(value: unknown, maximum: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum
    ? value
    : undefined;
}

async function readUsageHistory(
  usage: Partial<ServerDiagnosticsUsageFacts> | undefined,
): Promise<NonNullable<DashboardServerFacts["usageHistory"]>> {
  // No recorder on this host means no history to describe, so the engine itself
  // is unproven; a recorder always speaks the plugin's one engine.
  if (usage?.historyFacts === undefined) return { engine: "unknown" };
  const facts = await readHistoryFacts(usage);
  return usageHistoryFacts({
    engine: "sqlite",
    schemaVersion: boundedCount(facts?.schemaVersion, 9999),
    seriesCount: boundedCount(facts?.seriesCount, 1_000_000),
    oldestReadingDate: readingDate(facts?.oldestReadingMs),
    newestReadingDate: readingDate(facts?.newestReadingMs),
  });
}

async function readHistoryFacts(
  usage: Partial<ServerDiagnosticsUsageFacts> | undefined,
): Promise<UsageHistoryFacts | undefined> {
  if (usage?.historyFacts === undefined) return undefined;
  try {
    return await usage.historyFacts();
  } catch {
    // An unavailable store is a fact about this report, not a failure of it.
    return undefined;
  }
}

async function readImports(
  usage: Partial<ServerDiagnosticsUsageFacts> | undefined,
): Promise<NonNullable<DashboardServerFacts["imports"]>> {
  if (usage?.importStatus === undefined) return [];
  let statuses: readonly UsageImportStatus[];
  try {
    statuses = await usage.importStatus();
  } catch {
    return [];
  }
  if (!Array.isArray(statuses)) return [];

  const byHarness = new Map<
    UsageImportHarness,
    { harness: UsageImportHarness; enabled: boolean; status: UsageHistoryImportStatus }
  >();
  for (const entry of statuses.slice(0, MAX_IMPORT_ENTRIES)) {
    if (typeof entry !== "object" || entry === null) continue;
    const harness = (entry as { harness?: unknown }).harness;
    if (!isUsageImportHarness(harness)) continue;
    // A duplicate harness is ambiguous; report it as unknown rather than
    // guessing which scan's outcome is current.
    if (byHarness.has(harness)) {
      byHarness.set(harness, { harness, enabled: false, status: "unknown" });
      continue;
    }
    byHarness.set(harness, {
      harness,
      enabled: (entry as { enabled?: unknown }).enabled === true,
      status: importStatus((entry as { status?: unknown }).status),
    });
  }
  return [...byHarness.values()].sort((left, right) =>
    left.harness < right.harness ? -1 : left.harness > right.harness ? 1 : 0,
  );
}

/**
 * Collect the facts a maintainer needs to tell a stale webview from a stale
 * server, and to see why Usage history or the analytics worker misbehaves.
 * Never rejects: every optional read is guarded and resolves to an absent fact.
 */
export async function collectDashboardServerFacts(
  sources: ServerDiagnosticsSources = {},
): Promise<DashboardServerFacts> {
  const environment = sources.environment ?? {};
  const loadMode = environment.loadMode ?? pluginLoadMode(environment.moduleUrl ?? import.meta.url);
  const version = systemText(BUILD_IDENTITY.version, "version");
  const build = systemText(BUILD_IDENTITY.build, "build");
  const hostVersion = systemText(sources.hostVersion, "hostVersion");

  let release: string | undefined;
  try {
    release = systemText(environment.release ?? readOsRelease(), "release");
  } catch {
    release = undefined;
  }

  const runtime: NonNullable<DashboardServerFacts["runtime"]> = {
    platform: systemText(environment.platform ?? process.platform, "platform"),
    release,
    arch: systemText(environment.arch ?? process.arch, "arch"),
    node: systemText(environment.nodeVersion ?? process.version, "node"),
    ...(hostVersion !== undefined ? { hostVersion } : {}),
    loadMode,
  };

  return {
    app: "opencode-quota-gui",
    contractVersion: DASHBOARD_CONTRACT_VERSION,
    ...(version !== undefined ? { version } : {}),
    ...(build !== undefined ? { build } : {}),
    runtime,
    usageHistory: await readUsageHistory(sources.usage),
    imports: await readImports(sources.usage),
    analyticsWorker: readAnalyticsState(sources.analyticsState),
  };
}
