/**
 * The cache observer's history read: one session, at most one invocation.
 *
 * 1.4.0 walked `message.list` newest first and stopped at the first eligible
 * assistant message or the first completed compaction, keeping at most one
 * (`src/native/cache-observer-runtime.ts` at 74e8fcfd:1169-1179). The host's
 * `session.context` read returns that same material in one array — the protocol
 * describes it as every message after the last compaction — so the same rule is
 * one reverse walk over message order: a completed compaction ends it, the
 * first message the projector can identify is the answer, and everything else
 * is skipped.
 *
 * The projection is content-free: `projectOpenCodeCacheObserverHistoryMessage`
 * reads the message identity, the selected route and the token counters only,
 * so no assistant text, tool payload or cost can reach a window through here.
 *
 * A host read failure is thrown, not answered with `{}`: an empty answer means
 * "no eligible request", and a window must be able to tell the two apart.
 */
import type { DashboardRpcCacheObserverHistoryOutput } from "../contracts/cache-observer.js";
import {
  isCompletedCacheObserverHistoryCompaction,
  projectOpenCodeCacheObserverHistoryMessage,
} from "../shared/cache-observer-ingestion.js";

/** The one host read this rule needs: a session's active context messages. */
export interface CacheObserverHistorySource {
  context(input: { sessionID: string }): Promise<readonly unknown[]>;
}

/**
 * The history answer for one session.
 *
 * `messages` is the host's active context in its own order (oldest first), so
 * the walk runs from the last element back to the first.
 */
async function readHistory(
  source: CacheObserverHistorySource,
  sessionId: string,
): Promise<DashboardRpcCacheObserverHistoryOutput> {
  const messages = await source.context({ sessionID: sessionId });
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // A completed compaction is the epoch boundary: nothing before it belongs
    // to the context this answer dates, so the walk stops here.
    if (isCompletedCacheObserverHistoryCompaction(message)) return {};
    const invocation = projectOpenCodeCacheObserverHistoryMessage(sessionId, message);
    if (invocation !== undefined) return { invocation };
  }
  return {};
}

/**
 * A bounded read seam over one history source: concurrent calls for a session
 * share one host read, and the entry is dropped as it settles so a later call
 * reads afresh. The host read is the expensive side — `session.context` loads
 * the session's messages — and two windows opening the same panel ask at once.
 */
export function createCacheObserverHistoryReader(
  source: CacheObserverHistorySource,
): (sessionId: string) => Promise<DashboardRpcCacheObserverHistoryOutput> {
  const inFlight = new Map<string, Promise<DashboardRpcCacheObserverHistoryOutput>>();
  return (sessionId) => {
    const joined = inFlight.get(sessionId);
    if (joined !== undefined) return joined;
    const pending = readHistory(source, sessionId).then(
      (output) => {
        inFlight.delete(sessionId);
        return output;
      },
      (error: unknown) => {
        inFlight.delete(sessionId);
        throw error;
      },
    );
    inFlight.set(sessionId, pending);
    return pending;
  };
}
