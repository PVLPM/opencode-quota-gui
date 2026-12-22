/**
 * The cache observation the dashboard relays, and the guards that admit it.
 *
 * The RPC contract owns this payload's shape, but the window that consumes it
 * runs in the host's own VM: it can load this module and nothing that reaches
 * the Node-side library. So the DTO and its guards live here, beside the other
 * browser-safe contracts, and `src/rpc.ts` re-exports them, which keeps the RPC
 * definition and every existing importer unchanged.
 *
 * The guards stay strict: exact key sets, bounded resource ids, and a payload
 * that carries none of the session's content. A malformed or unsafe observation
 * is dropped rather than repaired, because a window that guessed at one would
 * compare a model the server never observed.
 */

import { hasControlCharacters, hasExactKeys, hasOnlyKeys } from "./guards.js";

export type DashboardRpcCacheObserverEvent =
  | {
      type: "session.step.started";
      created: number;
      data: {
        sessionID: string;
        assistantMessageID: string;
        /** OpenCode's selected model identity, not the resolved HTTP request route. */
        model: { providerID: string; id: string; variant?: string };
        /** Captured before `llm.stream`; event.created is emitted at first output instead. */
        started?: number;
        connectionMethod?: "oauth" | "key" | "external";
      };
    }
  | {
      type: "session.step.ended";
      created: number;
      data: {
        sessionID: string;
        assistantMessageID: string;
        tokens: {
          input?: number;
          cache?: { read?: number; write?: number };
        };
      };
    }
  | {
      /**
       * One completed Claude Agent invocation in a session whose cache writes were all observed
       * as 1-hour-only.
       * Carries no transcript content, path or native id.
       */
      type: "session.cache.ttl";
      created: number;
      data: { sessionID: string; assistantMessageID: string; ttlMs: 3_600_000 };
    }
  | {
      type: "session.cache.warming";
      data: {
        sessionID: string;
        dispatchMs: number;
        evidence: "warming-inferred";
        /** The dispatched route; absent on older route-blind producers. */
        route?: { providerID: string; id: string; variant?: string };
      };
    }
  | {
      type: "session.created";
      data: { sessionID: string; parentID: string };
    }
  | {
      type: "session.forked";
      data: { sessionID: string; parentID?: string };
    }
  | {
      type: "session.compaction.ended" | "session.deleted";
      data: { sessionID: string };
    }
  | {
      /**
       * Authoritative session execution state, projected from the host's own
       * `session.status`, `session.idle` and `session.execution.*` events.
       * Carries no message, error or credential content.
       */
      type: "session.status";
      created: number;
      data: { sessionID: string; state: "busy" | "idle" };
    }
  | {
      /**
       * Narrow session-identity update, projected from the host's own
       * `session.renamed`, `session.agent.selected` and `session.model.selected`
       * events. Only display-identity fields are carried, and only those the
       * source event contains; `created` is the host timestamp that dates the
       * change for recency ordering.
       */
      type: "session.metadata";
      created: number;
      data: {
        sessionID: string;
        title?: string;
        agent?: string;
        model?: { providerID: string; id: string; variant?: string };
      };
    }
  | {
      type: "source.status";
      created: number;
      data: {
        state: "unverified" | "observed" | "unavailable" | "stopped";
        /** Present only on a source snapshot requested by an active watch attempt. */
        attemptNonce?: string;
        /** Opaque identity of the setup-owned host-event source that emitted this state. */
        sourceBinding?: string;
      };
    };

const MAX_RESOURCE_ID_LENGTH = 256;
/** Bounded relayed session titles; display layers truncate further. */
const SESSION_METADATA_TITLE_MAX_LENGTH = 200;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidResourceId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_RESOURCE_ID_LENGTH && !hasControlCharacters(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Bounded single-line text for a user-facing notification event. */
function isSafeNotificationText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !hasControlCharacters(value)
  );
}

/** Strict runtime validation for the narrow, content-free cache observer event DTO. */
export function isDashboardRpcCacheObserverEvent(
  value: unknown,
): value is DashboardRpcCacheObserverEvent {
  if (!isObject(value) || typeof value.type !== "string") return false;

  if (value.type === "source.status") {
    return (
      hasExactKeys(value, ["type", "created", "data"]) &&
      Number.isFinite(value.created) &&
      isObject(value.data) &&
      hasOnlyKeys(value.data, ["state", "attemptNonce", "sourceBinding"]) &&
      (value.data.state === "unverified" ||
        value.data.state === "observed" ||
        value.data.state === "unavailable" ||
        value.data.state === "stopped") &&
      (value.data.attemptNonce === undefined ||
        (typeof value.data.attemptNonce === "string" &&
          isValidResourceId(value.data.attemptNonce))) &&
      (value.data.sourceBinding === undefined ||
        (typeof value.data.sourceBinding === "string" &&
          isValidResourceId(value.data.sourceBinding)))
    );
  }

  if (value.type === "session.step.started") {
    if (
      !hasExactKeys(value, ["type", "created", "data"]) ||
      !Number.isFinite(value.created) ||
      !isObject(value.data) ||
      !hasOnlyKeys(value.data, [
        "sessionID",
        "assistantMessageID",
        "model",
        "started",
        "connectionMethod",
      ]) ||
      (value.data.connectionMethod !== undefined &&
        value.data.connectionMethod !== "oauth" &&
        value.data.connectionMethod !== "key" &&
        value.data.connectionMethod !== "external") ||
      typeof value.data.sessionID !== "string" ||
      !isValidResourceId(value.data.sessionID) ||
      typeof value.data.assistantMessageID !== "string" ||
      !isValidResourceId(value.data.assistantMessageID) ||
      !isObject(value.data.model) ||
      !hasOnlyKeys(value.data.model, ["providerID", "id", "variant"]) ||
      typeof value.data.model.providerID !== "string" ||
      !isValidResourceId(value.data.model.providerID) ||
      typeof value.data.model.id !== "string" ||
      !isValidResourceId(value.data.model.id) ||
      (value.data.model.variant !== undefined &&
        (typeof value.data.model.variant !== "string" ||
          !isValidResourceId(value.data.model.variant))) ||
      (value.data.started !== undefined &&
        (typeof value.data.started !== "number" ||
          !Number.isFinite(value.data.started) ||
          value.data.started < 0))
    ) {
      return false;
    }
    return true;
  }

  if (value.type === "session.step.ended") {
    if (!hasExactKeys(value, ["type", "created", "data"]) || !isObject(value.data)) return false;
    if (
      !Number.isFinite(value.created) ||
      !hasExactKeys(value.data, ["sessionID", "assistantMessageID", "tokens"]) ||
      typeof value.data.sessionID !== "string" ||
      !isValidResourceId(value.data.sessionID) ||
      typeof value.data.assistantMessageID !== "string" ||
      !isValidResourceId(value.data.assistantMessageID) ||
      !isObject(value.data.tokens) ||
      !hasOnlyKeys(value.data.tokens, ["input", "cache"])
    ) {
      return false;
    }
    const tokens = value.data.tokens;
    if (
      tokens.input !== undefined &&
      (!Number.isFinite(tokens.input) || (tokens.input as number) < 0)
    ) {
      return false;
    }
    if (tokens.cache === undefined) return true;
    if (!isObject(tokens.cache) || !hasOnlyKeys(tokens.cache, ["read", "write"])) return false;
    return [tokens.cache.read, tokens.cache.write].every(
      (count) => count === undefined || (Number.isFinite(count) && (count as number) >= 0),
    );
  }

  if (value.type === "session.cache.warming") {
    if (
      !hasExactKeys(value, ["type", "data"]) ||
      !isObject(value.data) ||
      !hasOnlyKeys(value.data, ["sessionID", "dispatchMs", "evidence", "route"]) ||
      typeof value.data.sessionID !== "string" ||
      !isValidResourceId(value.data.sessionID) ||
      typeof value.data.dispatchMs !== "number" ||
      !Number.isFinite(value.data.dispatchMs) ||
      value.data.dispatchMs < 0 ||
      value.data.evidence !== "warming-inferred"
    ) {
      return false;
    }
    if (value.data.route === undefined) return true;
    return (
      isObject(value.data.route) &&
      hasOnlyKeys(value.data.route, ["providerID", "id", "variant"]) &&
      typeof value.data.route.providerID === "string" &&
      isValidResourceId(value.data.route.providerID) &&
      typeof value.data.route.id === "string" &&
      isValidResourceId(value.data.route.id) &&
      (value.data.route.variant === undefined ||
        (typeof value.data.route.variant === "string" &&
          isValidResourceId(value.data.route.variant)))
    );
  }

  if (value.type === "session.cache.ttl") {
    return (
      hasExactKeys(value, ["type", "created", "data"]) &&
      Number.isFinite(value.created) &&
      isObject(value.data) &&
      hasExactKeys(value.data, ["sessionID", "assistantMessageID", "ttlMs"]) &&
      typeof value.data.sessionID === "string" &&
      isValidResourceId(value.data.sessionID) &&
      typeof value.data.assistantMessageID === "string" &&
      isValidResourceId(value.data.assistantMessageID) &&
      value.data.ttlMs === 3_600_000
    );
  }

  if (value.type === "session.created") {
    return (
      hasExactKeys(value, ["type", "data"]) &&
      isObject(value.data) &&
      hasExactKeys(value.data, ["sessionID", "parentID"]) &&
      typeof value.data.sessionID === "string" &&
      isValidResourceId(value.data.sessionID) &&
      typeof value.data.parentID === "string" &&
      isValidResourceId(value.data.parentID)
    );
  }

  if (value.type === "session.forked") {
    return (
      hasExactKeys(value, ["type", "data"]) &&
      isObject(value.data) &&
      hasOnlyKeys(value.data, ["sessionID", "parentID"]) &&
      typeof value.data.sessionID === "string" &&
      isValidResourceId(value.data.sessionID) &&
      (value.data.parentID === undefined ||
        (typeof value.data.parentID === "string" && isValidResourceId(value.data.parentID)))
    );
  }

  if (value.type === "session.status") {
    return (
      hasExactKeys(value, ["type", "created", "data"]) &&
      Number.isFinite(value.created) &&
      isObject(value.data) &&
      hasExactKeys(value.data, ["sessionID", "state"]) &&
      typeof value.data.sessionID === "string" &&
      isValidResourceId(value.data.sessionID) &&
      (value.data.state === "busy" || value.data.state === "idle")
    );
  }

  if (value.type === "session.metadata") {
    if (
      !hasExactKeys(value, ["type", "created", "data"]) ||
      !Number.isFinite(value.created) ||
      !isObject(value.data) ||
      !hasOnlyKeys(value.data, ["sessionID", "title", "agent", "model"])
    ) {
      return false;
    }
    if (typeof value.data.sessionID !== "string" || !isValidResourceId(value.data.sessionID)) {
      return false;
    }
    if (
      value.data.title !== undefined &&
      !isSafeNotificationText(value.data.title, SESSION_METADATA_TITLE_MAX_LENGTH)
    ) {
      return false;
    }
    if (
      value.data.agent !== undefined &&
      (typeof value.data.agent !== "string" || !isValidResourceId(value.data.agent))
    ) {
      return false;
    }
    if (value.data.model !== undefined) {
      const model = value.data.model;
      if (
        !isObject(model) ||
        !hasOnlyKeys(model, ["providerID", "id", "variant"]) ||
        typeof model.providerID !== "string" ||
        !isValidResourceId(model.providerID) ||
        typeof model.id !== "string" ||
        !isValidResourceId(model.id) ||
        (model.variant !== undefined &&
          (typeof model.variant !== "string" || !isValidResourceId(model.variant)))
      ) {
        return false;
      }
    }
    return true;
  }

  if (value.type !== "session.compaction.ended" && value.type !== "session.deleted") return false;
  return (
    hasExactKeys(value, ["type", "data"]) &&
    isObject(value.data) &&
    hasExactKeys(value.data, ["sessionID"]) &&
    typeof value.data.sessionID === "string" &&
    isValidResourceId(value.data.sessionID)
  );
}

/**
 * One cache observation in the invalidation envelope the dashboard relays.
 *
 * The envelope is the invalidation event's own shape, narrowed to the
 * observation it carries: the topic names the kind of event, `at` is when the
 * server sent it, and the payload above is the observation itself.
 */
export type DashboardRpcCacheObserverEventData = {
  topic: "cache.observer";
  at: number;
  cacheObserverEvent: DashboardRpcCacheObserverEvent;
};

/**
 * Strict runtime validation for the envelope, beside the payload it wraps.
 *
 * Both guards live here for the same reason, and both are the strict reading:
 * the key set is exact, so an envelope carrying `scope` — a field the wider
 * `DashboardRpcEventData` allows and this topic never sent — is dropped rather
 * than read as an observation. A consumer that re-derived these two fields by
 * hand would admit what this rejects, and the two readings would drift apart.
 */
export function isDashboardRpcCacheObserverEventData(
  value: unknown,
): value is DashboardRpcCacheObserverEventData {
  return (
    isObject(value) &&
    hasExactKeys(value, ["topic", "at", "cacheObserverEvent"]) &&
    value.topic === "cache.observer" &&
    typeof value.at === "number" &&
    Number.isFinite(value.at) &&
    value.at >= 0 &&
    isDashboardRpcCacheObserverEvent(value.cacheObserverEvent)
  );
}

/**
 * One completed cache invocation, projected from the host's own session
 * messages.
 *
 * The projection never carries message content, tools, cost or the host's
 * private ids: only the identity a window needs to date an observation, the
 * selected route with the evidence that established it, and the reported
 * token counts. Omitted fields mean the host did not report the category; a
 * reported zero is a real value.
 */
export interface DashboardRpcCacheObserverHistoryInvocation {
  sessionId: string;
  messageId: string;
  /** Physical assistant-message completion time; never a request start. */
  completedAtMs: number;
  /**
   * The host request-dispatch side (`time.created`), omitted when absent,
   * invalid, or later than completion. Never synthesized from completion.
   */
  dispatchAtMs?: number;
  /** The selected model identity and the evidence basis that named it. */
  route: {
    providerId: string;
    modelId: string;
    variantId?: string;
    basis: { source: string; reference: string };
  };
  counts: { fresh?: number; read?: number; write?: number };
}

/**
 * The `cacheObserverHistory` answer: at most one invocation, and none when the
 * session has no eligible request since its last completed compaction.
 */
export interface DashboardRpcCacheObserverHistoryOutput {
  invocation?: DashboardRpcCacheObserverHistoryInvocation;
}

function isDashboardRpcCacheObserverHistoryRoute(value: unknown): boolean {
  if (!isObject(value) || !hasOnlyKeys(value, ["providerId", "modelId", "variantId", "basis"])) {
    return false;
  }
  if (typeof value.providerId !== "string" || !isValidResourceId(value.providerId)) return false;
  if (typeof value.modelId !== "string" || !isValidResourceId(value.modelId)) return false;
  if (value.variantId !== undefined) {
    if (typeof value.variantId !== "string" || !isValidResourceId(value.variantId)) return false;
  }
  return (
    isObject(value.basis) &&
    hasExactKeys(value.basis, ["source", "reference"]) &&
    isSafeNotificationText(value.basis.source, MAX_RESOURCE_ID_LENGTH) &&
    isSafeNotificationText(value.basis.reference, MAX_RESOURCE_ID_LENGTH)
  );
}

function isDashboardRpcCacheObserverHistoryCounts(value: unknown): boolean {
  if (!isObject(value) || !hasOnlyKeys(value, ["fresh", "read", "write"])) return false;
  return [value.fresh, value.read, value.write].every(
    (count) => count === undefined || isNonNegativeFiniteNumber(count),
  );
}

function isDashboardRpcCacheObserverHistoryInvocation(
  value: unknown,
): value is DashboardRpcCacheObserverHistoryInvocation {
  if (
    !isObject(value) ||
    !hasOnlyKeys(value, [
      "sessionId",
      "messageId",
      "completedAtMs",
      "dispatchAtMs",
      "route",
      "counts",
    ])
  ) {
    return false;
  }
  if (typeof value.sessionId !== "string" || !isValidResourceId(value.sessionId)) return false;
  if (typeof value.messageId !== "string" || !isValidResourceId(value.messageId)) return false;
  if (!isNonNegativeFiniteNumber(value.completedAtMs)) return false;
  if (value.dispatchAtMs !== undefined && !isNonNegativeFiniteNumber(value.dispatchAtMs)) {
    return false;
  }
  return (
    isDashboardRpcCacheObserverHistoryRoute(value.route) &&
    isDashboardRpcCacheObserverHistoryCounts(value.counts)
  );
}

/**
 * Strict runtime validation for the history answer, beside the DTO it admits.
 *
 * Like the event guards above, the key sets are exact at every level, so a
 * response carrying a field this contract never declared — extra message
 * content, say — is dropped rather than read as an observation.
 */
export function isDashboardRpcCacheObserverHistoryOutput(
  value: unknown,
): value is DashboardRpcCacheObserverHistoryOutput {
  return (
    isObject(value) &&
    hasOnlyKeys(value, ["invocation"]) &&
    (value.invocation === undefined ||
      isDashboardRpcCacheObserverHistoryInvocation(value.invocation))
  );
}
