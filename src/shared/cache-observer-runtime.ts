import type { DashboardRpcCacheObserverEvent } from "../contracts/cache-observer.js";
import type { CacheObserverClassification } from "./cache-observer.js";
import {
  CACHE_OBSERVER_MAX_SESSIONS,
  type CacheObserverHistoryInvocation,
  type CacheObserverListener,
  type CacheObserverTimerHandle,
  cacheObserverUpdateFromOpenCodeEvent,
  createCacheObserverIngestor,
} from "./cache-observer-ingestion.js";
import type { DashboardConnection } from "./connection-state.js";

export interface CacheObserverChildModel {
  providerID: string;
  id: string;
  variant?: string;
}

export interface CacheObserverChild {
  sessionId: string;
  label: string;
}

/**
 * Public session-identity metadata for any watched session (the selected
 * session and its children), from `session.get`/`session.list` records and
 * narrow `session.renamed`/`session.agent.selected`/`session.model.selected`
 * update events. Display data only; no message or credential content.
 */
export interface CacheObserverSessionMeta {
  title?: string;
  agent?: string;
  model?: CacheObserverChildModel;
  /** Public `time.created`; a recency fallback only, never a cache claim. */
  createdAtMs?: number;
  /** Maximum host timestamp observed for identity updates or session activity. */
  updatedAtMs?: number;
}

export interface CacheObserverChildrenSnapshot {
  status: "loading" | "ready" | "error";
  children: CacheObserverChild[];
}

export type CacheObserverHostEventState = "unverified" | "observed" | "unavailable" | "stopped";

/** RPC reachability and upstream host-event evidence are separate signals. */
export interface CacheObserverTransport {
  rpc: DashboardConnection;
  hostEvents: CacheObserverHostEventState;
  /** Timestamp of the most recent host event received, not a liveness lease. */
  lastHostEventAtMs?: number;
}

export type CacheObserverSessionStatus = "busy" | "idle" | "unknown";

export type CacheObserverModelMismatch =
  | { readonly status: "unknown" }
  | {
      readonly status: "matched" | "mismatched";
      readonly selectedModel: Readonly<CacheObserverChildModel>;
      readonly cacheRoute: Readonly<CacheObserverChildModel>;
    };

/** A live model-selection event that changed a known cache-route comparison. */
export interface CacheObserverModelMismatchTransition {
  readonly id: string;
  readonly sessionId: string;
  readonly atMs: number;
  readonly previous: CacheObserverModelMismatch;
  readonly current: CacheObserverModelMismatch;
}

export interface CacheObserver {
  query(sessionId: string): CacheObserverClassification | undefined;
  subscribe(sessionId: string, listener: CacheObserverListener): () => void;
  /**
   * The session's execution state from confirmed host evidence only: relayed
   * status/idle/execution events and `session.active` reconciliation.
   * `"unknown"` means no confirmed evidence has arrived yet.
   */
  status(sessionId: string): CacheObserverSessionStatus;
  /**
   * The session's public identity metadata (title, agent, model, activity
   * timestamps), kept current from records and update events. Undefined when
   * nothing authoritative has arrived for this session yet.
   */
  metadata(sessionId: string): CacheObserverSessionMeta | undefined;
  /** Read-only comparison with the last route observed for this exact session. */
  modelMismatch(sessionId: string): CacheObserverModelMismatch;
  /** Live model-selection transitions only; initial and reconnect record reads are baselines. */
  subscribeModelMismatchTransitions(
    listener: (transition: CacheObserverModelMismatchTransition) => void,
  ): () => void;
  /** Notifies exact sessions whose history was invalidated by an observation gap. */
  subscribeGaps(listener: (sessionId: string) => void): () => void;
  /**
   * Notifies exact watched sessions whose completed step can newly justify a
   * history read that was never loaded: no usable live observation exists yet.
   */
  subscribeHistoryEligibility(listener: (sessionId: string) => void): () => void;
  /** One-shot direct-child discovery; it does not start or retain a transport. */
  children(sessionId: string): Promise<CacheObserverChild[]>;
  /** Lazily reads selected session history; callers cancel with a signal on selection changes. */
  bootstrapHistory(sessionIds: readonly string[], signal?: AbortSignal): Promise<void>;
  /** Event-driven direct-child snapshot; refreshes after lifecycle events and reconnects. */
  subscribeChildren(
    sessionId: string,
    listener: (snapshot: CacheObserverChildrenSnapshot) => void,
  ): () => void;
  transport(): CacheObserverTransport;
  subscribeTransport(listener: (transport: CacheObserverTransport) => void): () => void;
}

export interface CacheObserverRuntime extends CacheObserver {
  dispose(): void;
}

/**
 * Fans observer interest into the host's existing cache-event subscription.
 *
 * Every source the runtime reads is injected: the events, the connection edges,
 * the session records, the clock, the timer and the deferral. Nothing here
 * reaches a global, which is what lets the window's VM — no DOM, no Node, no
 * timer table of its own — run the same runtime the server-side GUI does. The
 * four timing seams are required rather than defaulted for that reason: a
 * runtime that silently fell back to a host global would work in one half and
 * fail in the other.
 */
export function createCacheObserverRuntime(options: {
  subscribeEvents: (listener: (event: DashboardRpcCacheObserverEvent) => void) => () => void;
  rpcConnection: () => DashboardConnection;
  subscribeRpcConnection?: (listener: (state: DashboardConnection) => void) => () => void;
  subscribeReconnect?: (listener: () => void) => () => void;
  subscribeEventStreamRetire?: (listener: () => void) => () => void;
  listChildren: (parentSessionId: string) => Promise<
    ReadonlyArray<{
      id: string;
      parentID?: string;
      title?: string;
      agent?: string;
      model?: CacheObserverChildModel;
      timeCreatedMs?: number;
      timeUpdatedMs?: number;
    }>
  >;
  /**
   * One-shot authoritative busy snapshot from the public `session.active` RPC,
   * used to reconcile status on (re)connect. Never polled.
   */
  listActiveSessions?: () => Promise<ReadonlyArray<string>>;
  /**
   * One-shot public `session.get` projection used to seed (on first interest)
   * and refresh (after reconnect) a watched session's identity metadata.
   */
  getSessionMetadata?: (
    sessionId: string,
    requestOptions: { signal: AbortSignal },
  ) => Promise<{
    title?: string;
    agent?: string;
    model?: CacheObserverChildModel;
    timeCreatedMs?: number;
    timeUpdatedMs?: number;
  }>;
  /**
   * One session's newest eligible history invocation, or nothing.
   *
   * The walk that 1.4.0 did here — page back through `message.list` until the
   * newest request or the last completed compaction — belongs to the server
   * now (`cacheObserverHistory`, `src/rpc.ts`), so this reads one answer
   * instead of driving a cursor. A host that does not know the method answers
   * nothing rather than failing: no history is the no-history path, and it
   * stays retryable because the answer never marks the session loaded.
   */
  readHistory: (sessionId: string) => Promise<CacheObserverHistoryInvocation | undefined>;
  /** The host's clock; the ingestor's estimate and structure timers read it. */
  now: () => number;
  /** Schedules one recheck on the host's timer table. */
  setTimer: (callback: () => void, delayMs: number) => CacheObserverTimerHandle;
  /** Cancels a handle from `setTimer`. */
  clearTimer: (handle: CacheObserverTimerHandle) => void;
  /**
   * Defers work to the end of the host's current handler or event batch. It is
   * a task, not a microtask; see `queueReconcile` for why that is safe here.
   */
  defer: (callback: () => void) => unknown;
}): CacheObserverRuntime {
  interface ChildWatcher {
    parentSessionId: string;
    listeners: Set<(snapshot: CacheObserverChildrenSnapshot) => void>;
    children: Map<string, CacheObserverChild>;
    pendingCreatedChildren: Map<string, CacheObserverChild>;
    deletedSessionIds: Set<string>;
    status: CacheObserverChildrenSnapshot["status"];
    refreshVersion: number;
  }

  type ModelMismatchLifecycle =
    | { state: "waiting" }
    | { state: "baselining"; generation: number }
    | { state: "armed" };

  const ingestor = createCacheObserverIngestor({
    now: options.now,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
  });
  const interestedSessions = new Map<string, number>();
  const historyInterestCounts = new Map<string, number>();
  const pendingObservationGaps = new Set<string>();
  const childWatchers = new Map<string, ChildWatcher>();
  /** Child ownership exists only while an exact parent has active child listeners. */
  const childOwners = new Map<string, string>();
  const transportListeners = new Set<(transport: CacheObserverTransport) => void>();
  const gapListeners = new Set<(sessionId: string) => void>();
  const historyEligibilityListeners = new Set<(sessionId: string) => void>();
  /**
   * Completions already notified in the current observation. Reset when the
   * session's history epoch is invalidated so a replayed completion can retry
   * against fresh evidence.
   */
  const historyEligibilityCompletions = new Map<string, Set<string>>();
  const modelMismatchListeners = new Set<
    (transition: CacheObserverModelMismatchTransition) => void
  >();
  const modelMismatchLifecycles = new Map<string, ModelMismatchLifecycle>();
  let nextModelMismatchLifecycleGeneration = 0;
  /** The cache listeners this runtime installed, so confirmed status changes reach them. */
  const ingestorListeners = new Map<string, Set<CacheObserverListener>>();
  /** Confirmed execution state, tracked only for sessions a consumer observes. */
  const sessionStatuses = new Map<string, Exclude<CacheObserverSessionStatus, "unknown">>();
  /**
   * Per-session clock of received status-affecting events. A reconciliation
   * snapshot captured at revision N may not overwrite a session whose clock
   * has moved past N: the live event is the newer evidence.
   */
  const statusEventRevisions = new Map<string, number>();
  /** Public identity metadata, tracked only for sessions a consumer observes. */
  const sessionMetas = new Map<string, CacheObserverSessionMeta>();
  type SessionMetaField = "title" | "agent" | "model";
  type SessionMetaFieldTimes = Partial<Record<SessionMetaField, number>>;
  type SessionMetaFieldRevisions = Record<SessionMetaField, number>;
  /** Identity-event ordering is tracked per field, independently of activity. */
  const sessionMetaFieldUpdatedAtMs = new Map<string, SessionMetaFieldTimes>();
  const sessionMetaFieldRevisions = new Map<string, SessionMetaFieldRevisions>();
  const historyLoadedSessions = new Set<string>();
  const historyEpochs = new Map<string, number>();
  let releaseEventListener: (() => void) | undefined;
  let activeHistoryController: AbortController | undefined;
  let activeHistorySessionIds = new Set<string>();
  let hostEventState: CacheObserverHostEventState = "unverified";
  let lastHostEventAtMs: number | undefined;
  let lastHostEventOrderAtMs: number | undefined;
  let hostEventConfidenceFenced = false;
  let disposed = false;

  function query(sessionId: string): CacheObserverClassification | undefined {
    return ingestor.query(sessionId);
  }

  function status(sessionId: string): CacheObserverSessionStatus {
    return sessionStatuses.get(sessionId) ?? "unknown";
  }

  function metadata(sessionId: string): CacheObserverSessionMeta | undefined {
    return sessionMetas.get(sessionId);
  }

  function modelMismatch(sessionId: string): CacheObserverModelMismatch {
    const selected = sessionMetas.get(sessionId)?.model;
    const observed = ingestor.route(sessionId);
    if (selected === undefined || observed === undefined) return { status: "unknown" };

    const providerID = safeMetaText(observed.providerId);
    const id = safeMetaText(observed.modelId);
    const variant = safeMetaText(observed.variantId);
    if (providerID === undefined || id === undefined) return { status: "unknown" };
    const cacheRoute = Object.freeze({
      providerID,
      id,
      ...(variant === undefined ? {} : { variant }),
    });
    const selectedModel = Object.freeze({ ...selected });
    return Object.freeze({
      status: sameModelIdentity(selectedModel, cacheRoute) ? "matched" : "mismatched",
      selectedModel,
      cacheRoute,
    });
  }

  function subscribeModelMismatchTransitions(
    listener: (transition: CacheObserverModelMismatchTransition) => void,
  ): () => void {
    if (disposed) return () => undefined;
    modelMismatchListeners.add(listener);
    return () => modelMismatchListeners.delete(listener);
  }

  function notifyModelMismatchTransition(
    sessionId: string,
    atMs: number,
    previous: CacheObserverModelMismatch,
    current: CacheObserverModelMismatch,
  ): void {
    if (
      disposed ||
      isModelMismatchSuppressed(sessionId) ||
      sameModelMismatch(previous, current) ||
      previous.status === "unknown" ||
      modelMismatchListeners.size === 0
    ) {
      return;
    }
    const selectedModel = current.status === "unknown" ? undefined : current.selectedModel;
    const transition: CacheObserverModelMismatchTransition = Object.freeze({
      id: modelMismatchTransitionId(sessionId, atMs, selectedModel),
      sessionId,
      atMs,
      previous,
      current,
    });
    for (const listener of Array.from(modelMismatchListeners)) {
      try {
        listener(transition);
      } catch {
        // A transition consumer cannot interrupt host metadata ingestion.
      }
    }
  }

  function isModelMismatchSuppressed(sessionId: string): boolean {
    const state = modelMismatchLifecycles.get(sessionId)?.state;
    return state === "waiting" || state === "baselining";
  }

  function beginModelMismatchBaseline(sessionId: string): number {
    const generation = ++nextModelMismatchLifecycleGeneration;
    modelMismatchLifecycles.set(sessionId, { state: "baselining", generation });
    return generation;
  }

  function settleModelMismatchBaseline(sessionId: string, generation: number | undefined): void {
    const lifecycle = modelMismatchLifecycles.get(sessionId);
    if (
      generation !== undefined &&
      lifecycle?.state === "baselining" &&
      lifecycle.generation === generation &&
      isWatched(sessionId)
    ) {
      modelMismatchLifecycles.set(sessionId, { state: "armed" });
    }
  }

  function sessionMetaRevisionSnapshot(sessionId: string): SessionMetaFieldRevisions {
    const current = sessionMetaFieldRevisions.get(sessionId);
    return {
      title: current?.title ?? 0,
      agent: current?.agent ?? 0,
      model: current?.model ?? 0,
    };
  }

  function noteSessionMetaFieldUpdate(
    sessionId: string,
    field: SessionMetaField,
    atMs: number | undefined,
  ): void {
    const revisions = sessionMetaFieldRevisions.get(sessionId) ?? {
      title: 0,
      agent: 0,
      model: 0,
    };
    revisions[field] += 1;
    sessionMetaFieldRevisions.set(sessionId, revisions);
    if (atMs === undefined) return;
    const times = sessionMetaFieldUpdatedAtMs.get(sessionId) ?? {};
    times[field] = Math.max(times[field] ?? atMs, atMs);
    sessionMetaFieldUpdatedAtMs.set(sessionId, times);
  }

  function clearSessionMetaFreshness(sessionId: string): void {
    sessionMetaFieldUpdatedAtMs.delete(sessionId);
    sessionMetaFieldRevisions.delete(sessionId);
  }

  /** The sessions this runtime currently observes at all. */
  function watchedSessions(): Set<string> {
    return new Set([...ingestorListeners.keys(), ...childWatchers.keys(), ...childOwners.keys()]);
  }

  function isWatched(sessionId: string): boolean {
    return (
      ingestorListeners.has(sessionId) || childWatchers.has(sessionId) || childOwners.has(sessionId)
    );
  }

  /**
   * Bumps the session's status-event clock: live evidence newer than any
   * reconciliation snapshot captured before this point.
   */
  function bumpStatusEventRevision(sessionId: string): void {
    statusEventRevisions.set(sessionId, (statusEventRevisions.get(sessionId) ?? 0) + 1);
  }

  /**
   * Notifies the exact session's consumers after a confirmed status or
   * metadata change. Consumers re-read `status()`/`metadata()`; the
   * notification only marks the change.
   */
  function notifyConsumers(sessionId: string): void {
    const sessionListeners = ingestorListeners.get(sessionId);
    if (sessionListeners === undefined || sessionListeners.size === 0) return;
    const snapshot = ingestor.query(sessionId);
    for (const listener of Array.from(sessionListeners)) {
      try {
        listener(snapshot);
      } catch {
        // A consumer failure cannot interrupt status tracking.
      }
    }
  }

  function setSessionStatus(
    sessionId: string,
    value: Exclude<CacheObserverSessionStatus, "unknown">,
  ): void {
    if (sessionStatuses.get(sessionId) === value) return;
    sessionStatuses.set(sessionId, value);
    notifyConsumers(sessionId);
  }

  /** A bounded, printable host identity string: control characters become spaces. */
  function safeMetaText(value: string | undefined): string | undefined {
    if (value === undefined || value.length === 0 || value.length > MAX_HOST_TEXT_CODEPOINTS) {
      return undefined;
    }
    const clean = Array.from(value.normalize("NFC"), (character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return " ";
      if (isSessionLabelFormatCharacter(codePoint)) return "";
      return character;
    })
      .join("")
      .replace(/\s+/gu, " ")
      .trim();
    return clean || undefined;
  }

  function safeMetaModel(
    model: CacheObserverChildModel | undefined,
  ): CacheObserverChildModel | undefined {
    if (model === undefined) return undefined;
    const providerID = safeMetaText(model.providerID);
    const id = safeMetaText(model.id);
    if (providerID === undefined || id === undefined) return undefined;
    const variant = safeMetaText(model.variant);
    return { providerID, id, ...(variant === undefined ? {} : { variant }) };
  }

  /**
   * Applies an authoritative record (`session.get`/`session.list`) field by
   * field. A field event that arrived after this read began wins; otherwise
   * each field is ordered against its own host timestamp, not activity.
   */
  function applySessionMetaRecord(
    sessionId: string,
    record: {
      title?: string;
      agent?: string;
      model?: CacheObserverChildModel;
      timeCreatedMs?: number;
      timeUpdatedMs?: number;
    },
    fieldRevisionsAtStart?: SessionMetaFieldRevisions,
  ): boolean {
    const existing = sessionMetas.get(sessionId);
    const atMs = isNonNegativeFinite(record.timeUpdatedMs) ? record.timeUpdatedMs : undefined;
    if (existing !== undefined) {
      // An unorderable record cannot be known to supersede stored evidence.
      if (atMs === undefined) return false;
    }
    const next: CacheObserverSessionMeta = {
      ...existing,
      ...(atMs === undefined ? {} : { updatedAtMs: Math.max(existing?.updatedAtMs ?? atMs, atMs) }),
    };
    if (isNonNegativeFinite(record.timeCreatedMs)) next.createdAtMs = record.timeCreatedMs;
    else delete next.createdAtMs;

    const fieldTimes = sessionMetaFieldUpdatedAtMs.get(sessionId);
    const fieldRevisions = sessionMetaRevisionSnapshot(sessionId);
    const canApplyField = (field: SessionMetaField): boolean => {
      if (
        fieldRevisionsAtStart !== undefined &&
        fieldRevisions[field] !== fieldRevisionsAtStart[field]
      ) {
        return false;
      }
      const fieldUpdatedAtMs = fieldTimes?.[field];
      return atMs === undefined
        ? fieldUpdatedAtMs === undefined
        : fieldUpdatedAtMs === undefined || atMs >= fieldUpdatedAtMs;
    };

    const title = safeMetaText(record.title);
    if (canApplyField("title")) {
      if (title === undefined) delete next.title;
      else next.title = title;
      noteSessionMetaFieldUpdate(sessionId, "title", atMs);
    }
    const agent = safeMetaText(record.agent);
    if (canApplyField("agent")) {
      if (agent === undefined) delete next.agent;
      else next.agent = agent;
      noteSessionMetaFieldUpdate(sessionId, "agent", atMs);
    }
    const model = safeMetaModel(record.model);
    if (canApplyField("model")) {
      if (model === undefined) delete next.model;
      else next.model = model;
      noteSessionMetaFieldUpdate(sessionId, "model", atMs);
    }
    const changed =
      existing === undefined ||
      existing.title !== next.title ||
      existing.agent !== next.agent ||
      existing.model?.providerID !== next.model?.providerID ||
      existing.model?.id !== next.model?.id ||
      existing.model?.variant !== next.model?.variant ||
      existing.createdAtMs !== next.createdAtMs ||
      existing.updatedAtMs !== next.updatedAtMs;
    sessionMetas.set(sessionId, next);
    return changed;
  }

  /**
   * Advances a watched session's activity recency from a host event timestamp.
   * Only existing identity is dated — an activity event never fabricates a
   * metadata entry (that would block the record seed) and never regresses.
   */
  function advanceSessionActivity(sessionId: string, atMs: number | undefined): void {
    if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0) return;
    const existing = sessionMetas.get(sessionId);
    if (existing === undefined) return;
    const current = existing.updatedAtMs;
    if (current !== undefined && atMs <= current) return;
    sessionMetas.set(sessionId, { ...existing, updatedAtMs: atMs });
    notifyConsumers(sessionId);
  }

  /**
   * Applies one narrow update event: only the fields it carries change, and
   * its host timestamp dates identity and activity. Staleness is checked per
   * field so an event for one field cannot block an unrelated field update.
   */
  function applySessionMetaPatch(
    sessionId: string,
    patch: { title?: string; agent?: string; model?: CacheObserverChildModel },
    atMs: number,
  ): boolean {
    if (!Number.isFinite(atMs) || atMs < 0) return false;
    const existing = sessionMetas.get(sessionId);
    const next: CacheObserverSessionMeta = {
      ...existing,
      updatedAtMs: Math.max(existing?.updatedAtMs ?? atMs, atMs),
    };
    const title = safeMetaText(patch.title);
    const fieldTimes = sessionMetaFieldUpdatedAtMs.get(sessionId);
    let changed = false;
    if (title !== undefined && (fieldTimes?.title === undefined || atMs >= fieldTimes.title)) {
      next.title = title;
      noteSessionMetaFieldUpdate(sessionId, "title", atMs);
      changed = true;
    }
    const agent = safeMetaText(patch.agent);
    if (agent !== undefined && (fieldTimes?.agent === undefined || atMs >= fieldTimes.agent)) {
      next.agent = agent;
      noteSessionMetaFieldUpdate(sessionId, "agent", atMs);
      changed = true;
    }
    const model = safeMetaModel(patch.model);
    if (model !== undefined && (fieldTimes?.model === undefined || atMs >= fieldTimes.model)) {
      next.model = model;
      noteSessionMetaFieldUpdate(sessionId, "model", atMs);
      changed = true;
    }
    if (!changed) return false;
    sessionMetas.set(sessionId, next);
    return true;
  }

  function notifyChildren(watcher: ChildWatcher): void {
    const snapshot: CacheObserverChildrenSnapshot = {
      status: watcher.status,
      // Reuse the stored child objects: keyed row rendering must not remount a
      // row just because the list was re-published.
      children: [...watcher.children.values()],
    };
    for (const listener of Array.from(watcher.listeners)) {
      try {
        listener(snapshot);
      } catch {
        // A child-list consumer cannot interrupt lifecycle-event ingestion.
      }
    }
  }

  function setWatcherChildren(
    watcher: ChildWatcher,
    nextChildren: Map<string, CacheObserverChild>,
  ): boolean {
    const ownedChildren = new Map<string, CacheObserverChild>();
    for (const [sessionId, child] of nextChildren) {
      const owner = childOwners.get(sessionId);
      if (owner !== undefined && owner !== watcher.parentSessionId) continue;
      const previous = watcher.children.get(sessionId);
      ownedChildren.set(
        sessionId,
        previous !== undefined && previous.label === child.label ? previous : child,
      );
    }

    let changed = watcher.children.size !== ownedChildren.size;
    for (const [sessionId, oldChild] of watcher.children) {
      const nextChild = ownedChildren.get(sessionId);
      if (nextChild !== undefined && nextChild.label === oldChild.label) continue;
      changed = true;
      if (nextChild === undefined && childOwners.get(sessionId) === watcher.parentSessionId) {
        childOwners.delete(sessionId);
        markObservationGapIfUnobserved(sessionId);
        if (!isWatched(sessionId)) forgetSessionMetadata(sessionId);
      }
    }
    for (const [sessionId, child] of ownedChildren) {
      if (watcher.children.get(sessionId)?.label !== child.label) changed = true;
      childOwners.set(sessionId, watcher.parentSessionId);
    }
    watcher.children = new Map(
      [...ownedChildren.entries()].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
    return changed;
  }

  /** A watched child's snapshot label follows a relayed rename. */
  function renameWatchedChild(sessionId: string, title: string): void {
    const ownerSessionId = childOwners.get(sessionId);
    if (ownerSessionId === undefined) return;
    const watcher = childWatchers.get(ownerSessionId);
    const child = watcher?.children.get(sessionId);
    if (watcher === undefined || child === undefined) return;
    updateWatcherChild(watcher, sessionId, { ...child, label: safeChildLabel(title) });
  }

  function projectChildren(
    parentSessionId: string,
    records: ReadonlyArray<{
      id: string;
      parentID?: string;
      title?: string;
      agent?: string;
      model?: CacheObserverChildModel;
      timeCreatedMs?: number;
      timeUpdatedMs?: number;
    }>,
  ): { children: Map<string, CacheObserverChild>; changedMetas: string[] } {
    const result = new Map<string, CacheObserverChild>();
    const changedMetas: string[] = [];
    for (const record of records) {
      if (record.parentID !== parentSessionId || !isSafeSessionId(record.id)) continue;
      // The record is the session's state at its time.updated; it seeds the
      // per-session metadata store, with freshness tracked per identity field.
      if (applySessionMetaRecord(record.id, record)) changedMetas.push(record.id);
      result.set(record.id, {
        sessionId: record.id,
        label: safeChildLabel(record.title),
      });
    }
    return {
      children: new Map(
        [...result.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      ),
      changedMetas,
    };
  }

  function watcherIsCurrent(watcher: ChildWatcher, version: number): boolean {
    return (
      !disposed &&
      childWatchers.get(watcher.parentSessionId) === watcher &&
      watcher.refreshVersion === version
    );
  }

  async function refreshChildren(
    watcher: ChildWatcher,
    refreshOptions: { reconcilePendingCreates?: boolean } = {},
  ): Promise<void> {
    const version = ++watcher.refreshVersion;
    watcher.status = "loading";
    notifyChildren(watcher);
    try {
      const records = await options.listChildren(watcher.parentSessionId);
      if (!watcherIsCurrent(watcher, version)) return;

      const projection = projectChildren(watcher.parentSessionId, records);
      const children = projection.children;
      const seenIds = new Set(children.keys());
      for (const sessionId of watcher.deletedSessionIds) {
        if (seenIds.has(sessionId)) children.delete(sessionId);
        else watcher.deletedSessionIds.delete(sessionId);
      }
      for (const [sessionId, child] of watcher.pendingCreatedChildren) {
        if (children.has(sessionId)) {
          watcher.pendingCreatedChildren.delete(sessionId);
          continue;
        }
        if (refreshOptions.reconcilePendingCreates) {
          watcher.pendingCreatedChildren.delete(sessionId);
          continue;
        }
        if (!watcher.deletedSessionIds.has(sessionId)) children.set(sessionId, child);
      }

      setWatcherChildren(watcher, children);
      watcher.status = "ready";
      notifyChildren(watcher);
      // Identity changes discovered by the refresh reach the session's own
      // consumers (labels, recency) after the snapshot is consistent.
      for (const sessionId of projection.changedMetas) notifyConsumers(sessionId);
    } catch {
      if (!watcherIsCurrent(watcher, version)) return;
      watcher.status = "error";
      notifyChildren(watcher);
    }
  }

  function updateWatcherChild(
    watcher: ChildWatcher,
    sessionId: string,
    child: CacheObserverChild | undefined,
  ): void {
    const nextChildren = new Map(watcher.children);
    if (child === undefined) nextChildren.delete(sessionId);
    else nextChildren.set(sessionId, child);
    if (setWatcherChildren(watcher, nextChildren)) notifyChildren(watcher);
  }

  function handleChildCreated(sessionId: string, parentSessionId: string | undefined): boolean {
    const knownParent = childOwners.get(sessionId);
    const ownerSessionId = parentSessionId ?? knownParent;
    if (ownerSessionId === undefined) return false;
    const watcher = childWatchers.get(ownerSessionId);
    if (watcher === undefined || !isSafeSessionId(sessionId)) return false;
    if (knownParent !== undefined && knownParent !== ownerSessionId) return false;

    watcher.deletedSessionIds.delete(sessionId);
    const isNewChild = !watcher.children.has(sessionId);
    if (isNewChild) {
      const child = {
        sessionId,
        label: safeChildLabel(undefined),
      };
      watcher.pendingCreatedChildren.set(sessionId, child);
      updateWatcherChild(watcher, sessionId, child);
      void refreshChildren(watcher);
    }
    return true;
  }

  function handleSessionDeleted(sessionId: string): boolean {
    let wasOwnedChild = childOwners.has(sessionId);
    for (const watcher of childWatchers.values()) {
      watcher.pendingCreatedChildren.delete(sessionId);
      // Keep in-flight list responses from resurrecting a just-deleted child.
      if (watcher.parentSessionId !== sessionId && watcher.status === "loading") {
        watcher.deletedSessionIds.add(sessionId);
        if (watcher.deletedSessionIds.size > MAX_CHILD_DELETION_TOMBSTONES) {
          watcher.deletedSessionIds.clear();
          watcher.refreshVersion += 1;
          void refreshChildren(watcher);
        }
      }
      if (watcher.children.has(sessionId)) {
        updateWatcherChild(watcher, sessionId, undefined);
        wasOwnedChild = true;
      }
      if (watcher.parentSessionId === sessionId) {
        watcher.refreshVersion += 1;
        watcher.pendingCreatedChildren.clear();
        setWatcherChildren(watcher, new Map());
        watcher.status = "ready";
        notifyChildren(watcher);
      }
    }
    cancelSessionMetadataRequest(sessionId);
    if (!ingestorListeners.has(sessionId)) {
      // No direct consumer remains: a deleted session keeps no tracked state.
      sessionStatuses.delete(sessionId);
      statusEventRevisions.delete(sessionId);
      sessionMetas.delete(sessionId);
      modelMismatchLifecycles.delete(sessionId);
    }
    clearSessionMetaFreshness(sessionId);
    return wasOwnedChild;
  }

  function transport(): CacheObserverTransport {
    return {
      rpc: options.rpcConnection(),
      hostEvents: hostEventState,
      ...(lastHostEventAtMs === undefined ? {} : { lastHostEventAtMs }),
    };
  }

  function notifyTransport(): void {
    if (transportListeners.size === 0) return;
    const current = transport();
    for (const listener of Array.from(transportListeners)) {
      try {
        listener(current);
      } catch {
        // A transport observer cannot break cache-event delivery.
      }
    }
  }

  function markObservationGapIfUnobserved(sessionId: string): void {
    if (childOwners.has(sessionId)) return;
    const historyCount = historyInterestCounts.get(sessionId) ?? 0;
    const interestCount = interestedSessions.get(sessionId) ?? 0;
    if (historyCount > 0 && interestCount <= historyCount) {
      pendingObservationGaps.add(sessionId);
      return;
    }
    if (interestCount === 0) markObservationGap(sessionId);
  }

  function markObservationGap(sessionId: string): void {
    cancelSessionMetadataRequest(sessionId);
    bumpHistoryEpoch(sessionId, true);
    ingestor.markObservationGap(sessionId);
    if (activeHistorySessionIds.has(sessionId)) activeHistoryController?.abort();
    for (const listener of Array.from(gapListeners)) {
      try {
        listener(sessionId);
      } catch {
        /* A consumer cannot interrupt invalidation. */
      }
    }
  }

  function notifyHistoryEligibility(sessionId: string): void {
    for (const listener of Array.from(historyEligibilityListeners)) {
      try {
        listener(sessionId);
      } catch {
        /* A consumer cannot interrupt ingestion. */
      }
    }
  }

  /** True only for a completion that has not already produced a notification. */
  function noteHistoryEligibilityCompletion(sessionId: string, completionId: string): boolean {
    let seen = historyEligibilityCompletions.get(sessionId);
    if (seen === undefined) {
      seen = new Set();
      historyEligibilityCompletions.set(sessionId, seen);
    }
    if (seen.has(completionId)) return false;
    seen.add(completionId);
    if (seen.size > MAX_NOTIFIED_COMPLETIONS_PER_SESSION) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
    while (historyEligibilityCompletions.size > CACHE_OBSERVER_MAX_SESSIONS) {
      const oldestSessionId = historyEligibilityCompletions.keys().next().value;
      if (oldestSessionId === undefined) break;
      historyEligibilityCompletions.delete(oldestSessionId);
    }
    return true;
  }

  function markActiveObservationGaps(): void {
    const sessionIds = watchedSessions();
    // Put every watched session into the gap state before invalidating any
    // request: an abort completion must never re-arm a pre-gap generation.
    for (const sessionId of sessionIds)
      modelMismatchLifecycles.set(sessionId, { state: "waiting" });
    // Invalidate in-flight reconciliation and metadata reads first: their
    // results may predate the gap.
    reconcileVersion += 1;
    metadataGapEpoch += 1;
    cancelAllMetadataRequests();
    // Drop confirmed status BEFORE any notification so no listener re-render
    // can observe the stale value.
    const clearedStatuses = [...sessionIds].filter((sessionId) =>
      sessionStatuses.delete(sessionId),
    );
    for (const sessionId of sessionIds) markObservationGap(sessionId);
    // The per-session gap notification only fires where retained ingestor
    // state exists; every session whose status actually cleared re-renders.
    for (const sessionId of clearedStatuses) notifyConsumers(sessionId);
  }

  let reconcileVersion = 0;
  let reconcileQueued = false;
  /**
   * Reconcile confirmed execution state from the public `session.active`
   * snapshot. Coalesced per tick and run on (re)connect — never polled — so a
   * missed idle/busy transition self-corrects from the authoritative source.
   * A failed snapshot leaves every status untouched; unknown stays unknown.
   *
   * 1.4.0 deferred this with `queueMicrotask`, which drains before the host's
   * next task. The window schedules with `task.defer` instead — a *task*: "runs
   * a function at the end of the current handler or event batch, before the
   * frame commits" (`api.md:52`). So the reconcile can start later than before,
   * and later is safe on both paths that consume it:
   *
   * - The snapshot is relative, not absolute. `reconcileActive` captures
   *   `reconcileVersion` and every watched session's `statusEventRevisions`
   *   clock when it starts, and it refuses to overwrite a session whose clock
   *   moved while the read was in flight. A later start captures a *newer*
   *   clock, so at worst it reconciles against evidence it already has instead
   *   of evidence from a moment ago — a stale answer can never win.
   * - A gap is a version bump, and a queued callback holds no version of its
   *   own: `reconcileActive` assigns `version = ++reconcileVersion` when it
   *   starts. So a callback queued before `markActiveObservationGaps` bumped
   *   the version and run after it starts on the post-gap version and
   *   reconciles against post-gap evidence. Only a read already in flight at
   *   the bump is dropped, at its own `version !== reconcileVersion` check: the
   *   snapshot it would have applied predates the gap.
   *
   * The generation path is untouched: `modelMismatchLifecycles` moves only
   * through `beginModelMismatchBaseline`/`settleModelMismatchBaseline`, both
   * synchronous on the metadata read's own continuations, and no deferred
   * callback settles a baseline. Coalescing also gets *stronger* with a task:
   * `reconcileQueued` stays set for the rest of the batch, so several
   * subscribes in one batch still cost one read of the whole watched set.
   */
  function queueReconcile(): void {
    if (reconcileQueued || disposed || options.listActiveSessions === undefined) return;
    reconcileQueued = true;
    try {
      options.defer(() => {
        reconcileQueued = false;
        void reconcileActive();
      });
    } catch {
      // A host that refuses the deferral must not wedge reconciliation: clear
      // the flag so the next transition queues again, and swallow the fault —
      // a scheduling failure is not evidence about any session's status.
      reconcileQueued = false;
    }
  }

  async function reconcileActive(): Promise<void> {
    if (disposed || options.listActiveSessions === undefined) return;
    const version = ++reconcileVersion;
    const observed = [...watchedSessions()];
    // Capture each session's event clock at snapshot start: a status event
    // that arrives while the snapshot is in flight is newer evidence and must
    // not be overwritten by the older snapshot.
    const startRevisions = new Map(
      observed.map((sessionId) => [sessionId, statusEventRevisions.get(sessionId) ?? 0]),
    );
    try {
      const activeIds = await options.listActiveSessions();
      if (disposed || version !== reconcileVersion) return;
      const active = new Set(activeIds);
      for (const sessionId of observed) {
        if ((statusEventRevisions.get(sessionId) ?? 0) !== (startRevisions.get(sessionId) ?? 0)) {
          continue;
        }
        recoverWaitingModelMismatchBaselines(sessionId);
        setSessionStatus(sessionId, active.has(sessionId) ? "busy" : "idle");
      }
    } catch {
      // An unavailable snapshot is not evidence; statuses keep their last
      // confirmed value and unknown stays unknown.
    }
  }

  const metadataRequests = new Map<
    string,
    {
      controller: AbortController;
      gapEpoch: number;
      fieldRevisionsAtStart: SessionMetaFieldRevisions;
      lifecycleGeneration?: number;
    }
  >();
  let metadataGapEpoch = 0;
  function cancelSessionMetadataRequest(sessionId: string): void {
    const request = metadataRequests.get(sessionId);
    if (request === undefined) return;
    // Remove ownership before aborting: an abort listener can settle the read
    // synchronously, but its continuation must not affect a later request.
    metadataRequests.delete(sessionId);
    request.controller.abort();
  }

  function cancelAllMetadataRequests(): void {
    for (const sessionId of metadataRequests.keys()) cancelSessionMetadataRequest(sessionId);
  }

  function forgetSessionMetadata(sessionId: string): void {
    cancelSessionMetadataRequest(sessionId);
    sessionMetas.delete(sessionId);
    modelMismatchLifecycles.delete(sessionId);
    clearSessionMetaFreshness(sessionId);
  }

  /**
   * One public `session.get` per request, arbitrated per session: a request
   * that adds nothing (identity already known) never issues a read nor
   * disturbs another session's in-flight read. A newer request supersedes an
   * older one; identity events protect their fields while the read completes.
   * Release, gap, and disposal cancel outstanding reads.
   */
  function requestSessionMetadata(sessionId: string, lifecycleGeneration?: number): void {
    if (disposed || options.getSessionMetadata === undefined) {
      settleModelMismatchBaseline(sessionId, lifecycleGeneration);
      return;
    }
    if (!isSafeSessionId(sessionId) || !isWatched(sessionId)) {
      settleModelMismatchBaseline(sessionId, lifecycleGeneration);
      return;
    }
    cancelSessionMetadataRequest(sessionId);
    const request = {
      controller: new AbortController(),
      gapEpoch: metadataGapEpoch,
      fieldRevisionsAtStart: sessionMetaRevisionSnapshot(sessionId),
      lifecycleGeneration,
    };
    metadataRequests.set(sessionId, request);
    const getSessionMetadata = options.getSessionMetadata;
    void (async () => {
      try {
        const record = await awaitWithAbort(
          Promise.resolve().then(() => {
            if (request.controller.signal.aborted) throw abortError();
            return getSessionMetadata(sessionId, { signal: request.controller.signal });
          }),
          request.controller.signal,
        );
        if (disposed || metadataGapEpoch !== request.gapEpoch) return;
        if (metadataRequests.get(sessionId) !== request) return;
        if (!isWatched(sessionId)) return;
        if (applySessionMetaRecord(sessionId, record, request.fieldRevisionsAtStart)) {
          notifyConsumers(sessionId);
        }
      } catch {
        // An unavailable or cancelled read keeps stored identity; a later
        // trigger (reconnect, re-subscribe) retries. No polling. The owning
        // reconnect generation still settles in finally below.
      } finally {
        if (metadataRequests.get(sessionId) === request) {
          metadataRequests.delete(sessionId);
          settleModelMismatchBaseline(sessionId, request.lifecycleGeneration);
        }
      }
    })();
  }

  function recoverWaitingModelMismatchBaselines(sessionId?: string): void {
    const candidates = sessionId === undefined ? watchedSessions() : new Set([sessionId]);
    for (const candidate of candidates) {
      if (!isWatched(candidate) || modelMismatchLifecycles.get(candidate)?.state !== "waiting") {
        continue;
      }
      const generation = beginModelMismatchBaseline(candidate);
      requestSessionMetadata(candidate, generation);
    }
  }

  function waitForModelMismatchReconnectBaselines(): void {
    for (const sessionId of watchedSessions()) {
      const state = modelMismatchLifecycles.get(sessionId)?.state;
      // Connection/source gap notifications may already have put the session
      // into a wait or started its baseline. Reconnect is not a new generation.
      if (state === "waiting" || state === "baselining") continue;
      modelMismatchLifecycles.set(sessionId, { state: "waiting" });
    }
  }

  function historyEpoch(sessionId: string): number {
    return historyEpochs.get(sessionId) ?? 0;
  }

  function bumpHistoryEpoch(sessionId: string, invalidateLoadedHistory = false): void {
    historyEpochs.set(sessionId, historyEpoch(sessionId) + 1);
    if (invalidateLoadedHistory) {
      historyLoadedSessions.delete(sessionId);
      // A new observation epoch: a replayed completion may retry again.
      historyEligibilityCompletions.delete(sessionId);
    }
    trimHistoryEpochs();
  }

  function trimHistoryEpochs(): void {
    while (historyEpochs.size > CACHE_OBSERVER_MAX_SESSIONS) {
      const oldestSessionId = [...historyEpochs.keys()].find(
        (candidate) =>
          !interestedSessions.has(candidate) &&
          !childWatchers.has(candidate) &&
          !childOwners.has(candidate),
      );
      if (oldestSessionId === undefined) break;
      historyEpochs.delete(oldestSessionId);
    }
  }

  function markHistoryLoaded(sessionId: string): void {
    historyLoadedSessions.delete(sessionId);
    historyLoadedSessions.add(sessionId);
    while (historyLoadedSessions.size > CACHE_OBSERVER_MAX_SESSIONS) {
      const oldestSessionId = historyLoadedSessions.values().next().value;
      if (oldestSessionId === undefined) break;
      historyLoadedSessions.delete(oldestSessionId);
    }
  }

  function releaseHistoryInterests(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      const count = interestedSessions.get(sessionId) ?? 0;
      if (count <= 1) interestedSessions.delete(sessionId);
      else interestedSessions.set(sessionId, count - 1);

      const historyCount = historyInterestCounts.get(sessionId) ?? 0;
      if (historyCount <= 1) historyInterestCounts.delete(sessionId);
      else historyInterestCounts.set(sessionId, historyCount - 1);

      if (historyCount <= 1 && pendingObservationGaps.delete(sessionId)) {
        markObservationGapIfUnobserved(sessionId);
      }
    }
    if (interestedSessions.size === 0 && childWatchers.size === 0) {
      releaseEventListener?.();
      releaseEventListener = undefined;
    }
    trimHistoryEpochs();
  }

  async function bootstrapHistory(
    requestedSessionIds: readonly string[],
    callerSignal?: AbortSignal,
  ): Promise<void> {
    if (disposed) throw new Error("Cache observer runtime is closed");
    const sessionIds = [...new Set(requestedSessionIds)];
    for (const sessionId of sessionIds) {
      if (!isSafeSessionId(sessionId)) throw new TypeError("Invalid session id");
    }
    activeHistoryController?.abort();
    if (sessionIds.length === 0) return;
    const controller = new AbortController();
    activeHistoryController = controller;
    activeHistorySessionIds = new Set(sessionIds);
    const abortForCaller = () => controller.abort();
    if (callerSignal?.aborted) controller.abort();
    else callerSignal?.addEventListener("abort", abortForCaller, { once: true });

    for (const sessionId of sessionIds) {
      interestedSessions.set(sessionId, (interestedSessions.get(sessionId) ?? 0) + 1);
      historyInterestCounts.set(sessionId, (historyInterestCounts.get(sessionId) ?? 0) + 1);
    }
    attachEventListener();
    const initialEpochs = new Map(
      sessionIds.map((sessionId) => [sessionId, historyEpoch(sessionId)]),
    );

    try {
      for (const sessionId of sessionIds) {
        throwIfAborted(controller.signal);
        const expectedEpoch = initialEpochs.get(sessionId) ?? 0;
        if (
          historyLoadedSessions.has(sessionId) ||
          historyEpoch(sessionId) !== expectedEpoch ||
          ingestor.hasUsableLiveObservation(sessionId)
        ) {
          continue;
        }
        const invocation = await awaitWithAbort(options.readHistory(sessionId), controller.signal);
        throwIfAborted(controller.signal);
        if (historyEpoch(sessionId) !== expectedEpoch) continue;
        if (ingestor.hasUsableLiveObservation(sessionId)) continue;

        // No invocation and an invocation fenced by newer live evidence both
        // stay retryable: only an applied or retained one is load-once.
        const ingested = invocation === undefined ? false : ingestor.ingestHistory([invocation]);
        throwIfAborted(controller.signal);
        if (historyEpoch(sessionId) !== expectedEpoch) continue;
        // An empty or fenced read can gain eligible evidence later, so it must
        // stay retryable rather than load-once.
        if (ingested) markHistoryLoaded(sessionId);
      }
    } finally {
      callerSignal?.removeEventListener("abort", abortForCaller);
      releaseHistoryInterests(sessionIds);
      if (activeHistoryController === controller) {
        activeHistoryController = undefined;
        activeHistorySessionIds.clear();
      }
    }
  }

  function hostEventTimestamp(atMs: number | undefined): number | undefined {
    return typeof atMs === "number" && Number.isFinite(atMs) && atMs >= 0 ? atMs : undefined;
  }

  function canSetHostEventState(
    state: CacheObserverHostEventState,
    atMs?: number,
    validatedSourceStatus = false,
  ): boolean {
    const timestamp = hostEventTimestamp(atMs);
    // The client-validated source binding (with the optional matching watch
    // nonce when present) proves that this snapshot crossed the relay cutover.
    // Ordinary lifecycle events cannot clear a source-state or stream-gap fence.
    if (hostEventConfidenceFenced && state === "observed" && !validatedSourceStatus) return false;
    const conservativeFencedState =
      hostEventConfidenceFenced && (state === "unavailable" || state === "stopped");
    if (
      !validatedSourceStatus &&
      !conservativeFencedState &&
      timestamp !== undefined &&
      lastHostEventOrderAtMs !== undefined &&
      timestamp < lastHostEventOrderAtMs
    ) {
      return false;
    }
    return true;
  }

  function setHostEventState(
    state: CacheObserverHostEventState,
    atMs?: number,
    validatedSourceStatus = false,
  ): boolean {
    if (!canSetHostEventState(state, atMs, validatedSourceStatus)) return false;
    if (state !== "observed") hostEventConfidenceFenced = true;
    else if (validatedSourceStatus) hostEventConfidenceFenced = false;
    const timestamp = hostEventTimestamp(atMs);
    const nextAt =
      state === "observed" && timestamp !== undefined
        ? Math.max(lastHostEventAtMs ?? timestamp, timestamp)
        : lastHostEventAtMs;
    if (timestamp !== undefined) {
      lastHostEventOrderAtMs = Math.max(lastHostEventOrderAtMs ?? timestamp, timestamp);
    }
    if (hostEventState === state && lastHostEventAtMs === nextAt) return true;
    hostEventState = state;
    lastHostEventAtMs = nextAt;
    notifyTransport();
    return true;
  }

  function markRpcEventStreamGap(): void {
    hostEventConfidenceFenced = true;
    // Keep the last timestamp as history, but don't treat pre-gap host evidence
    // as current after the invalidation stream may have dropped source changes.
    setHostEventState("unverified");
    markActiveObservationGaps();
  }

  let initialTransportReady = options.rpcConnection() === "live";
  const releaseRpcConnection = options.subscribeRpcConnection?.((state) => {
    if (state === "reconnecting" || state === "closed") markRpcEventStreamGap();
    if (state === "live") recoverWaitingModelMismatchBaselines();
    notifyTransport();
    if (state !== "live" || initialTransportReady) return;
    initialTransportReady = true;
    for (const watcher of childWatchers.values()) void refreshChildren(watcher);
    queueReconcile();
  });
  const releaseReconnect = options.subscribeReconnect?.(() => {
    waitForModelMismatchReconnectBaselines();
    recoverWaitingModelMismatchBaselines();
    for (const watcher of childWatchers.values()) {
      void refreshChildren(watcher, { reconcilePendingCreates: true });
    }
    queueReconcile();
  });
  const releaseEventStreamRetire = options.subscribeEventStreamRetire?.(markRpcEventStreamGap);

  async function children(sessionId: string): Promise<CacheObserverChild[]> {
    if (disposed) throw new Error("Cache observer runtime is closed");
    if (!isSafeSessionId(sessionId)) throw new TypeError("Invalid parent session id");

    const records = await options.listChildren(sessionId);
    return [...projectChildren(sessionId, records).children.values()];
  }

  function subscribeChildren(
    sessionId: string,
    listener: (snapshot: CacheObserverChildrenSnapshot) => void,
  ): () => void {
    if (disposed) return () => undefined;
    if (!isSafeSessionId(sessionId)) throw new TypeError("Invalid parent session id");

    let watcher = childWatchers.get(sessionId);
    const isNewWatcher = watcher === undefined;
    if (watcher === undefined) {
      watcher = {
        parentSessionId: sessionId,
        listeners: new Set(),
        children: new Map(),
        pendingCreatedChildren: new Map(),
        deletedSessionIds: new Set(),
        status: "loading",
        refreshVersion: 0,
      };
      childWatchers.set(sessionId, watcher);
    }
    watcher.listeners.add(listener);
    if (!isNewWatcher) {
      try {
        listener({
          status: watcher.status,
          children: [...watcher.children.values()].map((child) => ({ ...child })),
        });
      } catch {
        // A child-list consumer cannot interrupt discovery.
      }
    }
    if (isNewWatcher) {
      attachEventListener();
      void refreshChildren(watcher);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      watcher?.listeners.delete(listener);
      if (watcher?.listeners.size !== 0) return;
      watcher.refreshVersion += 1;
      childWatchers.delete(sessionId);
      markObservationGapIfUnobserved(sessionId);
      for (const childSessionId of watcher.children.keys()) {
        if (childOwners.get(childSessionId) === sessionId) {
          childOwners.delete(childSessionId);
          markObservationGapIfUnobserved(childSessionId);
          if ((ingestorListeners.get(childSessionId)?.size ?? 0) === 0) {
            sessionStatuses.delete(childSessionId);
            statusEventRevisions.delete(childSessionId);
            sessionMetas.delete(childSessionId);
            clearSessionMetaFreshness(childSessionId);
          }
          if (!isWatched(childSessionId)) {
            cancelSessionMetadataRequest(childSessionId);
            modelMismatchLifecycles.delete(childSessionId);
          }
        }
      }
      watcher.children.clear();
      watcher.pendingCreatedChildren.clear();
      if (!isWatched(sessionId)) {
        cancelSessionMetadataRequest(sessionId);
        modelMismatchLifecycles.delete(sessionId);
      }
      if (interestedSessions.size === 0 && childWatchers.size === 0) {
        releaseEventListener?.();
        releaseEventListener = undefined;
      }
    };
  }

  function attachEventListener(): void {
    if (
      disposed ||
      releaseEventListener !== undefined ||
      (interestedSessions.size === 0 && childWatchers.size === 0)
    ) {
      return;
    }
    releaseEventListener = options.subscribeEvents((event) => {
      if (event.type === "source.status") {
        // The relay validates the source binding and, when present, the attempt
        // nonce. The nonce stays optional for legacy compatibility.
        const validatedSourceStatus = event.data.sourceBinding !== undefined;
        if (!canSetHostEventState(event.data.state, event.created, validatedSourceStatus)) return;
        if (event.data.state !== "observed") markActiveObservationGaps();
        else recoverWaitingModelMismatchBaselines();
        setHostEventState(event.data.state, event.created, validatedSourceStatus);
        return;
      }
      if (event.type === "session.status") {
        setHostEventState("observed", event.created);
        const sessionId = event.data.sessionID;
        if (isWatched(sessionId)) {
          recoverWaitingModelMismatchBaselines(sessionId);
          bumpStatusEventRevision(sessionId);
          setSessionStatus(sessionId, event.data.state);
          // The transition itself dates the session's activity.
          advanceSessionActivity(sessionId, event.created);
        }
        return;
      }
      if (event.type === "session.metadata") {
        setHostEventState("observed", event.created);
        const sessionId = event.data.sessionID;
        if (isWatched(sessionId)) {
          const wasArmedAtEventEntry = modelMismatchLifecycles.get(sessionId)?.state === "armed";
          const previousMismatch = modelMismatch(sessionId);
          const previousModel = sessionMetas.get(sessionId)?.model;
          recoverWaitingModelMismatchBaselines(sessionId);
          const patch = {
            title: event.data.title,
            agent: event.data.agent,
            model: event.data.model,
          };
          if (applySessionMetaPatch(sessionId, patch, event.created)) {
            const currentModel = sessionMetas.get(sessionId)?.model;
            if (
              wasArmedAtEventEntry &&
              patch.model !== undefined &&
              !sameModelIdentity(previousModel, currentModel)
            ) {
              notifyModelMismatchTransition(
                sessionId,
                event.created,
                previousMismatch,
                modelMismatch(sessionId),
              );
            }
            if (patch.title !== undefined) renameWatchedChild(sessionId, patch.title);
            notifyConsumers(sessionId);
          }
        }
        return;
      }
      if (event.type === "session.cache.ttl" || event.type === "session.cache.warming") {
        const sessionId = event.data.sessionID;
        if (interestedSessions.has(sessionId) || childOwners.has(sessionId)) ingestor.ingest(event);
        return;
      }
      const update = cacheObserverUpdateFromOpenCodeEvent(event);
      const startedSessionId =
        event.type === "session.step.started" ? event.data.sessionID : undefined;
      const startedEventAtMs = event.type === "session.step.started" ? event.created : undefined;
      const eventSessionId =
        startedSessionId ??
        (update === undefined
          ? undefined
          : update.kind === "invocation"
            ? update.observation.sessionId
            : update.sessionId);
      if (update !== undefined || startedSessionId !== undefined) {
        const timestamp = "created" in event ? event.created : undefined;
        setHostEventState("observed", timestamp);
      }
      if (eventSessionId !== undefined && isWatched(eventSessionId)) {
        recoverWaitingModelMismatchBaselines(eventSessionId);
      }
      if (startedSessionId !== undefined) {
        bumpHistoryEpoch(startedSessionId);
        // A host-published started step is confirmed execution evidence.
        if (isWatched(startedSessionId)) {
          bumpStatusEventRevision(startedSessionId);
          setSessionStatus(startedSessionId, "busy");
          advanceSessionActivity(startedSessionId, startedEventAtMs);
        }
      }
      if (update?.kind === "invocation") {
        bumpHistoryEpoch(update.observation.sessionId);
      } else if (update?.kind === "compaction" || update?.kind === "deleted") {
        bumpHistoryEpoch(update.sessionId, true);
        if (update.kind === "deleted") sessionStatuses.delete(update.sessionId);
      }
      if (update === undefined) {
        if (startedSessionId === undefined) return;
        if (!interestedSessions.has(startedSessionId) && !childOwners.has(startedSessionId)) return;
        ingestor.ingest(event);
        // Current settings read after Started cannot establish dispatch settings.
        return;
      }

      let isOwnedChild = false;
      if (update.kind === "created") {
        isOwnedChild = handleChildCreated(update.sessionId, update.parentSessionId);
      } else if (update.kind === "forked") {
        isOwnedChild = handleChildCreated(update.sessionId, update.parentSessionId);
      } else if (update.kind === "deleted") {
        isOwnedChild = handleSessionDeleted(update.sessionId);
      }

      const sessionId =
        update.kind === "invocation" ? update.observation.sessionId : update.sessionId;
      if (!interestedSessions.has(sessionId) && !childOwners.has(sessionId) && !isOwnedChild)
        return;
      ingestor.ingest(event);
      // A completion can make history newly readable while the live evidence
      // stays unusable. The consumer's retained batch identity would otherwise
      // suppress the retry; loaded history or usable live evidence needs none.
      if (
        update.kind === "invocation" &&
        !historyLoadedSessions.has(sessionId) &&
        !ingestor.hasUsableLiveObservation(sessionId) &&
        noteHistoryEligibilityCompletion(
          sessionId,
          `${update.observation.order.completedAtMs}\u0000${update.observation.order.messageId}`,
        )
      ) {
        notifyHistoryEligibility(sessionId);
      }
    });
  }

  function subscribe(sessionId: string, listener: CacheObserverListener): () => void {
    if (disposed || !sessionId.trim()) return () => undefined;

    interestedSessions.set(sessionId, (interestedSessions.get(sessionId) ?? 0) + 1);
    let sessionListeners = ingestorListeners.get(sessionId);
    const isFirstInterest = sessionListeners === undefined;
    let initialLifecycleGeneration: number | undefined;
    let initialMetadataReadStarted = false;
    if (isFirstInterest) {
      const lifecycle = modelMismatchLifecycles.get(sessionId);
      if (lifecycle?.state === "waiting") {
        initialLifecycleGeneration = beginModelMismatchBaseline(sessionId);
        initialMetadataReadStarted = options.getSessionMetadata !== undefined;
      } else if (lifecycle?.state === "baselining") {
        initialLifecycleGeneration = lifecycle.generation;
      } else {
        initialLifecycleGeneration = beginModelMismatchBaseline(sessionId);
        initialMetadataReadStarted =
          !sessionMetas.has(sessionId) && options.getSessionMetadata !== undefined;
      }
      if (metadataRequests.has(sessionId)) initialMetadataReadStarted = true;
    }
    if (sessionListeners === undefined) {
      sessionListeners = new Set();
      ingestorListeners.set(sessionId, sessionListeners);
    }
    sessionListeners.add(listener);
    const releaseIngestor = ingestor.subscribe(sessionId, listener);
    if (initialMetadataReadStarted && !metadataRequests.has(sessionId)) {
      // Start the authoritative baseline before attaching to a stream that can
      // synchronously replay buffered model events.
      requestSessionMetadata(sessionId, initialLifecycleGeneration);
    }
    attachEventListener();
    queueReconcile();
    if (
      isFirstInterest &&
      !metadataRequests.has(sessionId) &&
      initialLifecycleGeneration !== undefined
    ) {
      // Existing identity or no metadata RPC is available; keep replayed
      // events baselined through listener attachment, then re-arm notifications.
      settleModelMismatchBaseline(sessionId, initialLifecycleGeneration);
    }
    let released = false;

    return () => {
      if (released) return;
      released = true;
      releaseIngestor();
      sessionListeners?.delete(listener);
      if (sessionListeners?.size === 0) {
        ingestorListeners.delete(sessionId);
        sessionStatuses.delete(sessionId);
        statusEventRevisions.delete(sessionId);
        if (!childOwners.has(sessionId)) {
          sessionMetas.delete(sessionId);
          clearSessionMetaFreshness(sessionId);
        }
      }
      const count = interestedSessions.get(sessionId) ?? 0;
      if (count <= 1) interestedSessions.delete(sessionId);
      else interestedSessions.set(sessionId, count - 1);
      const historyCount = historyInterestCounts.get(sessionId) ?? 0;
      if (childOwners.has(sessionId)) {
        pendingObservationGaps.delete(sessionId);
      } else if (historyCount > 0 && (interestedSessions.get(sessionId) ?? 0) <= historyCount) {
        pendingObservationGaps.add(sessionId);
      } else {
        markObservationGapIfUnobserved(sessionId);
      }
      if (!isWatched(sessionId)) {
        cancelSessionMetadataRequest(sessionId);
        modelMismatchLifecycles.delete(sessionId);
      }
      if (interestedSessions.size === 0 && childWatchers.size === 0) {
        releaseEventListener?.();
        releaseEventListener = undefined;
      }
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    cancelAllMetadataRequests();
    activeHistoryController?.abort();
    activeHistoryController = undefined;
    activeHistorySessionIds.clear();
    releaseEventListener?.();
    releaseEventListener = undefined;
    interestedSessions.clear();
    historyInterestCounts.clear();
    pendingObservationGaps.clear();
    childWatchers.clear();
    childOwners.clear();
    ingestorListeners.clear();
    sessionStatuses.clear();
    statusEventRevisions.clear();
    sessionMetas.clear();
    modelMismatchLifecycles.clear();
    sessionMetaFieldUpdatedAtMs.clear();
    sessionMetaFieldRevisions.clear();
    historyLoadedSessions.clear();
    historyEpochs.clear();
    transportListeners.clear();
    gapListeners.clear();
    historyEligibilityListeners.clear();
    historyEligibilityCompletions.clear();
    modelMismatchListeners.clear();
    releaseRpcConnection?.();
    releaseReconnect?.();
    releaseEventStreamRetire?.();
    ingestor.dispose();
  }

  function subscribeTransport(listener: (transport: CacheObserverTransport) => void): () => void {
    if (disposed) return () => undefined;
    transportListeners.add(listener);
    try {
      listener(transport());
    } catch {
      // A transport observer cannot break cache-event delivery.
    }
    return () => transportListeners.delete(listener);
  }

  return {
    query,
    subscribe,
    status,
    metadata,
    modelMismatch,
    subscribeModelMismatchTransitions,
    subscribeGaps(listener) {
      if (disposed) return () => {};
      gapListeners.add(listener);
      return () => gapListeners.delete(listener);
    },
    subscribeHistoryEligibility(listener) {
      if (disposed) return () => {};
      historyEligibilityListeners.add(listener);
      return () => historyEligibilityListeners.delete(listener);
    },
    children,
    bootstrapHistory,
    subscribeChildren,
    transport,
    subscribeTransport,
    dispose,
  };
}

function abortError(): Error {
  const error = new Error("Historical cache observer request was aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError();
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

const MAX_SESSION_LABEL_CODEPOINTS = 80;
const MAX_CHILD_DELETION_TOMBSTONES = 128;
const MAX_HOST_TEXT_CODEPOINTS = 128;
/** Duplicate deliveries only replay recent completions; keep the set small. */
const MAX_NOTIFIED_COMPLETIONS_PER_SESSION = 8;

function isNonNegativeFinite(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizedModelVariant(variant: string | undefined): string | undefined {
  return variant === "default" ? undefined : variant;
}

function sameModelIdentity(
  left: Pick<CacheObserverChildModel, "providerID" | "id" | "variant"> | undefined,
  right: Pick<CacheObserverChildModel, "providerID" | "id" | "variant"> | undefined,
): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.providerID === right.providerID &&
    left.id === right.id &&
    normalizedModelVariant(left.variant) === normalizedModelVariant(right.variant)
  );
}

function sameModelMismatch(
  left: CacheObserverModelMismatch,
  right: CacheObserverModelMismatch,
): boolean {
  if (left.status !== right.status) return false;
  if (left.status === "unknown" || right.status === "unknown") return true;
  return (
    sameModelIdentity(left.selectedModel, right.selectedModel) &&
    sameModelIdentity(left.cacheRoute, right.cacheRoute)
  );
}

/** Stable across windows, compact, and contains no displayable session/model text. */
function modelMismatchTransitionId(
  sessionId: string,
  atMs: number,
  model: Readonly<CacheObserverChildModel> | undefined,
): string {
  const input = `${sessionId}\0${atMs}\0${model?.providerID ?? ""}\0${model?.id ?? ""}\0${model?.variant ?? ""}`;
  let hash = 2_166_136_261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `model-mismatch:${atMs.toString(36)}:${(hash >>> 0).toString(36)}`;
}

function isSafeSessionId(value: string): boolean {
  if (value.length === 0 || value.length > 256) return false;
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) return false;
  }
  return true;
}

function isSessionLabelFormatCharacter(codePoint: number): boolean {
  return (
    codePoint === 0x00ad ||
    codePoint === 0x061c ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    codePoint === 0xfeff
  );
}

function safeChildLabel(title: string | undefined): string {
  const normalized = Array.from((title ?? "").normalize("NFC"), (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return " ";
    if (isSessionLabelFormatCharacter(codePoint)) return "";
    return character;
  })
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
  if (!normalized) return "Untitled child session";
  const codepoints = Array.from(normalized);
  return codepoints.length > MAX_SESSION_LABEL_CODEPOINTS
    ? `${codepoints.slice(0, MAX_SESSION_LABEL_CODEPOINTS - 1).join("")}…`
    : normalized;
}
