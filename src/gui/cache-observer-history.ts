/**
 * The cache observer's history read: one session, at most one invocation.
 *
 * 1.4.0 walked `message.list` newest first and stopped at the first eligible
 * assistant message or the first completed compaction, keeping at most one
 * (`src/native/cache-observer-runtime.ts` at 74e8fcfd:1169-1179). This read
 * asks the host for the same material as one array — `session.context`, the
 * active context messages for a session, all of them after the last compaction
 * — so 1.4.0's rule is a reverse walk over that array.
 *
 * The host fixes the direction, and it is oldest first: at anomalyco/opencode
 * v2.6.0 `session.context` handles to `Session.context`
 * (`packages/core/src/session.ts:498-501`), which resolves
 * `SessionStore.context` → `SessionHistory.load(db, sessionID, "latest")`
 * (`packages/core/src/session/store.ts:235`), which selects the rows from the
 * latest completed compaction on and orders them `asc(seq)`
 * (`packages/core/src/session/history.ts:249-259`). So a completed compaction
 * ends the walk, the newest message the projector can identify is the answer,
 * and everything else is skipped.
 *
 * Neither read filters staged reverts. `message.list` resolves
 * `SessionStore.messages` → `messageRows`, the session's rows by `seq` with no
 * revert condition (`packages/core/src/session/store.ts:128-161`, `225-229`),
 * and the history read above drops only system notices
 * (`packages/core/src/session/history.ts:286-292`), so a staged-reverted message
 * is in `context` exactly as 1.4.0 saw it in `message.list`.
 *
 * The projection is content-free: `projectOpenCodeCacheObserverHistoryMessage`
 * reads the message identity, the selected route and the token counters only,
 * so no assistant text, tool payload or cost can reach a window through here.
 *
 * A host read failure is thrown, not answered with `{}`: an empty answer means
 * "no eligible request", and a window must be able to tell the two apart.
 */
import {
  type DashboardRpcCacheObserverHistoryOutput,
  isDashboardRpcCacheObserverHistoryOutput,
} from "../contracts/cache-observer.js";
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
 * `messages` arrives in the host's own order, oldest first (see the module
 * note), so the walk runs from the last element back to the first.
 */
async function readHistory(
  source: CacheObserverHistorySource,
  sessionId: string,
): Promise<DashboardRpcCacheObserverHistoryOutput> {
  const reply: unknown = await source.context({ sessionID: sessionId });
  // A reply that is not the message array the route promises is a host fault,
  // not an empty history; 1.4.0 raised on the same shape from message.list.
  if (!Array.isArray(reply)) throw new TypeError("Invalid session.context response");
  const messages: readonly unknown[] = reply;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // A completed compaction is the epoch boundary: nothing before it belongs
    // to the context this answer dates, so the walk stops here.
    if (isCompletedCacheObserverHistoryCompaction(message)) return {};
    const invocation = projectOpenCodeCacheObserverHistoryMessage(sessionId, message);
    if (invocation === undefined) continue;
    // The newest eligible message is the only candidate: 1.4.0 asked
    // `message.list` for one message, newest first (`limit: 1`, `order: "desc"`,
    // 74e8fcfd:src/native/cache-observer-runtime.ts:1154-1180) and answered with
    // it or with nothing, so an older message never stands in for it. The
    // projection carries the message's own identity strings and the contract
    // bounds each of them (256 characters, no control characters), so an
    // identity the contract cannot carry is no history rather than an older
    // invocation — a response the output guard rejects is not an answer either.
    return isDashboardRpcCacheObserverHistoryOutput({ invocation }) ? { invocation } : {};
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
