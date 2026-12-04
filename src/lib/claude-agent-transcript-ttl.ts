import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseClaudeConfigDirectoryCandidate } from "./anthropic.js";
import { extractTranscriptUsage, parseTranscriptTail } from "./claude-transcript-usage.js";
import { asRecord, readAppendedJsonLines } from "./usage-import.js";

/**
 * Observed-retention reader for one Claude Agent invocation. It stats/reads exactly one
 * computed transcript path (no directory listing), keeps only numeric cache counters, and
 * never returns, logs or stores transcript content, paths or ids.
 */

export type ClaudeObservedTtlResult = "1h" | "unchanged" | "retry";

export { parseTranscriptTail, type TranscriptUsage } from "./claude-transcript-usage.js";

/**
 * What one native session's transcript has proved about its cache writes so far.
 * `offset` is the byte just past the last complete record classified, so the session's
 * later steps extend this evidence instead of rescanning the file from the start.
 */
export interface ClaudeSessionEvidence {
  offset: number;
  /** Every classified record wrote 1-hour entries only; no 5-minute or unproven split. */
  oneHourOnly: boolean;
  /** At least one classified record wrote a 1-hour entry, so a cache read cannot predate it. */
  sawOneHourWrite: boolean;
}

export function createClaudeSessionEvidence(): ClaudeSessionEvidence {
  return { offset: 0, oneHourOnly: true, sawOneHourWrite: false };
}

/** One read's verdict plus the session evidence to keep for that session's later steps. */
export interface ClaudeObservedTtlOutcome {
  result: ClaudeObservedTtlResult;
  evidence: ClaudeSessionEvidence;
}

export interface ClaudeTranscriptQuery {
  /** The OpenCode session directory the SDK ran in (its `cwd`). */
  directory: string;
  /** Claude SDK session UUID (`native.sessionID`). */
  nativeSessionId: string;
  /** Transcript record `uuid` (`native.messageID`). */
  nativeMessageId: string;
  /** The step's reported tokens.input / cache.read / cache.write. */
  tokens: { input: number; read: number; write: number };
  /** Evidence from this native session's earlier steps; omitted on the first observed one. */
  evidence?: ClaudeSessionEvidence;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The record match only needs the tail; a flushed final record is always near the end. */
const TAIL_BYTES = 256 * 1024;
/**
 * shortcut: the SDK's long-path truncation/hash scheme could not be verified from source
 * (the SDK is not available locally), so longer encoded names yield no evidence; revisit
 * if the SDK's encoding becomes verifiable.
 */
const MAX_ENCODED_DIRECTORY_LENGTH = 200;

/**
 * The config directory named by `CLAUDE_CONFIG_DIR`, or the default `~/.claude`.
 * A present-but-invalid override (relative, padded, empty, UNC/network) is unresolved so
 * callers fail closed instead of reading another directory.
 */
export function resolveClaudeConfigDirectory(
  query: Pick<ClaudeTranscriptQuery, "env" | "home">,
): string | undefined {
  const env = query.env ?? process.env;
  if (env.CLAUDE_CONFIG_DIR !== undefined && /^(?:\\\\|\/\/)/.test(env.CLAUDE_CONFIG_DIR))
    return undefined;
  const configured = parseClaudeConfigDirectoryCandidate(env.CLAUDE_CONFIG_DIR);
  if (configured === null || (configured !== undefined && /^(?:\\\\|\/\/)/.test(configured))) {
    return undefined;
  }
  return configured ?? join(query.home ?? homedir(), ".claude");
}

/** The single candidate transcript path, or undefined when it cannot be computed safely. */
export function claudeTranscriptPath(
  query: Pick<ClaudeTranscriptQuery, "directory" | "nativeSessionId" | "env" | "home">,
): string | undefined {
  if (!UUID_PATTERN.test(query.nativeSessionId) || query.directory.length === 0) return undefined;
  const encoded = query.directory.replace(/[^a-zA-Z0-9]/g, "-");
  if (encoded.length > MAX_ENCODED_DIRECTORY_LENGTH) return undefined;
  const configDir = resolveClaudeConfigDirectory(query);
  if (configDir === undefined) return undefined;
  return join(configDir, "projects", encoded, `${query.nativeSessionId}.jsonl`);
}

/**
 * Applies one transcript record to the session's cache-write evidence. A 5-minute write, or
 * a write whose 1-hour split does not account for all of it, makes everything the session
 * reads afterwards unproven: the cache being read may hold that shorter-lived entry.
 */
function classifyRecord(evidence: ClaudeSessionEvidence, line: string): void {
  // Cheap prefilter: a record without a usage object cannot describe a cache write.
  if (!line.includes('"usage"')) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  const entry = asRecord(parsed);
  if (entry?.type !== "assistant") return;
  const usage = extractTranscriptUsage(asRecord(entry.message)?.usage);
  if ((usage.fiveMinute ?? 0) > 0) {
    evidence.oneHourOnly = false;
    return;
  }
  const writes = usage.write ?? 0;
  if (writes === 0) return;
  if (usage.oneHour !== writes || usage.fiveMinute !== 0) {
    evidence.oneHourOnly = false;
    return;
  }
  evidence.sawOneHourWrite = true;
}

/**
 * Classifies the cache writes of every assistant record appended since `previous.offset` and
 * returns the extended evidence. Only `message.usage` counters are read; no content, path or
 * id is retained.
 */
async function extendSessionEvidence(
  readLines: typeof readAppendedJsonLines,
  path: string,
  size: number,
  previous: ClaudeSessionEvidence,
): Promise<ClaudeSessionEvidence> {
  // A shortened file was rewritten, so its earlier records no longer prove anything.
  const evidence = previous.offset <= size ? { ...previous } : createClaudeSessionEvidence();
  if (evidence.offset >= size) return evidence;
  evidence.offset = await readLines(path, evidence.offset, size, (line) =>
    classifyRecord(evidence, line),
  );
  return evidence;
}

/** Tail text; a tail starting mid-file begins inside a record, so that cut line is dropped. */
async function readTailText(
  handle: Awaited<ReturnType<typeof open>>,
  size: number,
): Promise<string> {
  const start = Math.max(0, size - TAIL_BYTES);
  const buffer = Buffer.alloc(size - start);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
  const text = buffer.subarray(0, bytesRead).toString("utf8");
  return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
}

/**
 * "1h" only when the matched message's counters equal the step's exactly, its own writes are
 * 1-hour-only (or zero, for a fully cached step), and every cache write the session wrote so
 * far was 1-hour-only with at least one 1-hour write seen; "retry" when the file or record is
 * not (yet) there; "unchanged" for everything else.
 */
export async function readClaudeObservedTtl(
  query: ClaudeTranscriptQuery,
  deps: { open?: typeof open; readLines?: typeof readAppendedJsonLines } = {},
): Promise<ClaudeObservedTtlOutcome> {
  const prior = query.evidence ?? createClaudeSessionEvidence();
  const path = claudeTranscriptPath(query);
  if (path === undefined || !UUID_PATTERN.test(query.nativeMessageId)) {
    return { result: "unchanged", evidence: prior };
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // O_NONBLOCK keeps a FIFO from blocking the open on POSIX; it is undefined on Windows.
    handle = await (deps.open ?? open)(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stats = await handle.stat();
    if (!stats.isFile()) return { result: "unchanged", evidence: prior };
    const evidence = await extendSessionEvidence(
      deps.readLines ?? readAppendedJsonLines,
      path,
      stats.size,
      prior,
    );
    const usage = parseTranscriptTail(
      await readTailText(handle, stats.size),
      query.nativeMessageId,
    );
    if (usage === undefined) return { result: "retry", evidence };
    const { input, read, write } = query.tokens;
    if (usage.input !== input || usage.read !== read || usage.write !== write) {
      return { result: "unchanged", evidence };
    }
    // This record's own writes are 1-hour-only: a 1-hour count equal to the total writes,
    // which may be 0 on a fully cached step. A missing or inconsistent split is no proof.
    const recordOneHourOnly =
      usage.fiveMinute === 0 && usage.oneHour !== undefined && usage.oneHour === write;
    return {
      result:
        recordOneHourOnly && evidence.oneHourOnly && evidence.sawOneHourWrite ? "1h" : "unchanged",
      evidence,
    };
  } catch {
    return { result: "retry", evidence: prior };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
