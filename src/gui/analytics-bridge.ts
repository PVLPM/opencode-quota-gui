/**
 * Host-side worker bridge: one lazy worker, request ids, timeout/close
 * containment, generation notifications, and bounded recovery.
 *
 * A timed-out or crashed worker is retired; the next request recreates it and
 * replays the stored init options. Recovery attempts are backoff-bounded and
 * capped so a deterministic failure (for example repeated OOM) cannot spin
 * forever. The worker heap limit is optional: by default the runtime manages
 * the heap.
 */

import { encodeAnalyticsGroupQueryKey } from "../contracts/analytics-entity.js";
import type { UsageActivityQuery, UsageActivityResult } from "../contracts/usage-activity.js";
import type {
  AnalyticsInitOptions,
  AnalyticsTransport,
  AnalyticsWorkerRequest,
  AnalyticsWorkerResponse,
} from "./analytics-protocol.js";
import { ANALYTICS_DEFAULT_REQUEST_TIMEOUT_MS, AnalyticsReadError } from "./analytics-protocol.js";
import { createGuiLogger, type GuiLogger } from "./log.js";

export interface AnalyticsWorkerLike {
  postMessage(message: unknown): void;
  terminate(): unknown;
  unref?(): void;
  on?(event: "message" | "error" | "exit", listener: (value: unknown) => void): unknown;
  addEventListener?(event: "message" | "error", listener: (value: unknown) => void): unknown;
  onmessage?: ((event: { data: unknown }) => void) | null;
  onerror?: ((event: unknown) => void) | null;
}

export interface AnalyticsBridgeOptions {
  createWorker?: () => AnalyticsWorkerLike | Promise<AnalyticsWorkerLike>;
  requestTimeoutMs?: number;
  logger?: GuiLogger;
  /** Optional worker heap ceiling; omit to let the runtime manage the heap. */
  workerHeapLimitMb?: number;
  /** Base delay for bounded recreation backoff (default 250 ms). */
  retryBaseMs?: number;
  /** Stop retrying after this many consecutive failures (default 5). */
  maxRecoveryAttempts?: number;
  /**
   * How long an idle worker is kept warm before it is retired (default 0 =
   * retire as soon as the queue drains). A short grace avoids re-loading the
   * compact index and re-hydrating the model across rapid tab switches.
   */
  idleRetireMs?: number;
}

export { ANALYTICS_DEFAULT_REQUEST_TIMEOUT_MS };
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_MAX_RECOVERY_ATTEMPTS = 5;
const MAX_RETRY_DELAY_MS = 5_000;
/**
 * Upper bound for worker-advertised pricing upkeep. It must outlive the 6 s
 * refresh timeout, but a lost "inactive" frame must not pin the worker forever.
 */
const DEFAULT_UPKEEP_MAX_WAIT_MS = 30_000;

/** Pure mapping for the optional Node worker heap limit. */
export function workerResourceLimits(
  limitMb: number | undefined,
): { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number } | undefined {
  if (limitMb === undefined || !Number.isFinite(limitMb) || limitMb <= 0) return undefined;
  const oldGeneration = Math.max(16, Math.floor(limitMb));
  return {
    maxOldGenerationSizeMb: oldGeneration,
    maxYoungGenerationSizeMb: Math.min(24, Math.max(8, Math.floor(oldGeneration / 8))),
  };
}

async function createDefaultWorker(
  workerHeapLimitMb: number | undefined,
): Promise<AnalyticsWorkerLike> {
  const url = new URL("./analytics-worker.js", import.meta.url);
  const globalWorker = (globalThis as { Worker?: unknown }).Worker;
  const bun = (globalThis as { Bun?: unknown }).Bun;
  if (bun !== undefined && typeof globalWorker === "function") {
    const ctor = globalWorker as new (
      script: string,
      options?: { type?: string },
    ) => AnalyticsWorkerLike;
    return new ctor(url.href, { type: "module" });
  }
  const { Worker } = await import("node:worker_threads");
  const limits = workerResourceLimits(workerHeapLimitMb);
  const worker =
    limits === undefined ? new Worker(url) : new Worker(url, { resourceLimits: limits });
  worker.unref();
  return worker as unknown as AnalyticsWorkerLike;
}

interface PendingRequest {
  resolve: (response: AnalyticsWorkerResponse) => void;
  reject: (error: AnalyticsReadError) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Restarts the budget: the worker just proved it is alive and syncing. */
  rearm?: () => void;
}

/**
 * Identity for a read that any number of callers can share while it is in
 * flight. Only pure, id-and-range-addressed reads qualify. `stats`, `gc`,
 * `init`, and `close` are diagnostics/lifecycle commands and must stay
 * one-per-call.
 */
function coalescedCommandKey(command: AnalyticsWorkerRequest["command"]): string | undefined {
  switch (command.kind) {
    case "home":
      return `home\u0000${command.range}\u0000${command.exact === true}`;
    case "project":
      return `project\u0000${command.projectId}\u0000${command.range}`;
    case "session":
      return `session\u0000${command.sessionId}`;
    case "groups":
      return `groups\u0000${encodeAnalyticsGroupQueryKey(command.query)}`;
    case "activity":
      return `activity\u0000${JSON.stringify(command.query)}`;
    case "refresh":
      return `refresh\u0000${command.range ?? ""}`;
    default:
      return undefined;
  }
}

export function createAnalyticsBridge(options: AnalyticsBridgeOptions = {}): AnalyticsTransport {
  const logger = options.logger ?? createGuiLogger();
  const createWorker =
    options.createWorker ?? (() => createDefaultWorker(options.workerHeapLimitMb));
  const requestTimeoutMs =
    options.requestTimeoutMs !== undefined &&
    Number.isFinite(options.requestTimeoutMs) &&
    options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : ANALYTICS_DEFAULT_REQUEST_TIMEOUT_MS;
  const retryBaseMs =
    options.retryBaseMs !== undefined &&
    Number.isFinite(options.retryBaseMs) &&
    options.retryBaseMs >= 0
      ? options.retryBaseMs
      : DEFAULT_RETRY_BASE_MS;
  const maxRecoveryAttempts =
    options.maxRecoveryAttempts !== undefined &&
    Number.isFinite(options.maxRecoveryAttempts) &&
    options.maxRecoveryAttempts > 0
      ? Math.floor(options.maxRecoveryAttempts)
      : DEFAULT_MAX_RECOVERY_ATTEMPTS;
  const idleRetireMs =
    options.idleRetireMs !== undefined &&
    Number.isFinite(options.idleRetireMs) &&
    options.idleRetireMs >= 0
      ? Math.floor(options.idleRetireMs)
      : 0;

  let worker: AnalyticsWorkerLike | undefined;
  let workerPromise: Promise<AnalyticsWorkerLike> | undefined;
  let draining: Promise<void> | undefined;
  let idleRetireTimer: ReturnType<typeof setTimeout> | undefined;
  let initOptions: AnalyticsInitOptions = {};
  let closed = false;
  let broken = false;
  let failures = 0;
  let nextRetryAtMs = 0;
  let nextRequestId = 1;
  let upkeepActive = 0;
  let upkeepWaitTimer: ReturnType<typeof setTimeout> | undefined;
  let syncing = false;
  let syncingWaitTimer: ReturnType<typeof setTimeout> | undefined;
  /** Forced refreshes not yet settled; they run beside the queue. */
  let refreshesOut = 0;
  const pending = new Map<number, PendingRequest>();
  /**
   * In-flight reads keyed by command identity. Identical reads from reconnect
   * replays or duplicate viewers join this promise instead of posting another
   * worker frame. This shares compatible work; it does not abort the running
   * job (the protocol has no cancel command), so a shared read still finishes
   * even if every original caller has gone away.
   */
  const inFlightReads = new Map<string, Promise<unknown>>();
  const queue: Array<{
    key?: string;
    background: boolean;
    run: () => Promise<void>;
    reject: (error: AnalyticsReadError) => void;
  }> = [];
  let running = false;
  const listeners = new Set<() => void>();
  const retiredInstances = new WeakSet<AnalyticsWorkerLike>();

  function failPending(code: "unavailable" | "closed"): void {
    const error = new AnalyticsReadError(code);
    // A failure retires every read belonging to this worker. Drop the shared
    // entries first so even a synchronous retry cannot join a settled promise.
    inFlightReads.clear();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function notifyListeners(): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // A subscriber failure never breaks the bridge.
      }
    }
  }

  function backoffMs(): number {
    const exponent = Math.max(0, failures - 1);
    return Math.min(MAX_RETRY_DELAY_MS, retryBaseMs * 2 ** exponent);
  }

  function registerFailure(): void {
    failures += 1;
    nextRetryAtMs = Date.now() + backoffMs();
    if (failures >= maxRecoveryAttempts) {
      broken = true;
      logger.warn("analytics worker recovery exhausted", "worker-unavailable");
    } else {
      logger.warn("analytics worker unavailable", "worker-unavailable");
    }
  }

  function retire(instance: AnalyticsWorkerLike | undefined, code: "unavailable" | "closed"): void {
    cancelIdleRetire();
    resetUpkeep();
    resetSyncing();
    if (instance !== undefined) {
      retiredInstances.add(instance);
      if (worker === instance) {
        worker = undefined;
        workerPromise = undefined;
      }
      try {
        instance.terminate();
      } catch {
        // Termination is best effort.
      }
    }
    failPending(code);
    if (code === "unavailable" && !closed) registerFailure();
  }

  function onWorkerFailure(instance: AnalyticsWorkerLike): void {
    if (closed) return;
    if (retiredInstances.has(instance)) return;
    if (worker !== instance) return;
    retire(instance, "unavailable");
  }

  function attach(instance: AnalyticsWorkerLike): void {
    // A retired instance's late events must never affect its successor. During
    // close the current worker has already been detached from `worker`, so a
    // close reply from the instance being closed is still accepted.
    const isInactive = (): boolean =>
      retiredInstances.has(instance) || (worker !== undefined && worker !== instance);
    const onMessage = (value: unknown): void => {
      if (isInactive()) return;
      if (typeof value !== "object" || value === null) return;
      const record = value as Record<string, unknown>;
      if (record.type === "analytics-generation") {
        notifyListeners();
        return;
      }
      if (record.type === "analytics-upkeep") {
        setUpkeepActive(record.active === true);
        return;
      }
      if (record.type === "analytics-syncing") {
        // A long healthy sync announces every batch. Whatever is out, the
        // refresh or a read waiting on it, is bounded per batch, not in total.
        for (const entry of pending.values()) entry.rearm?.();
        setSyncingActive(record.active === true);
        return;
      }
      const response = value as AnalyticsWorkerResponse;
      if (typeof response.id !== "number") return;
      const entry = pending.get(response.id);
      if (!entry) return;
      pending.delete(response.id);
      clearTimeout(entry.timer);
      entry.resolve(response);
    };
    const onFailure = (): void => onWorkerFailure(instance);

    if (typeof instance.on === "function") {
      instance.on("message", onMessage);
      instance.on("error", onFailure);
      instance.on("exit", onFailure);
      return;
    }
    if (typeof instance.addEventListener === "function") {
      instance.addEventListener("message", (event) => {
        if (typeof event === "object" && event !== null && "data" in event) {
          onMessage((event as { data: unknown }).data);
        }
      });
      instance.addEventListener("error", onFailure);
      return;
    }
    instance.onmessage = (event) => onMessage(event.data);
    instance.onerror = onFailure;
  }

  function send(
    instance: AnalyticsWorkerLike,
    command: AnalyticsWorkerRequest["command"],
    graceful = false,
  ): Promise<AnalyticsWorkerResponse> {
    const id = nextRequestId;
    nextRequestId += 1;
    return new Promise<AnalyticsWorkerResponse>((resolve, reject) => {
      const arm = (): ReturnType<typeof setTimeout> => {
        const timer = setTimeout(
          () => {
            pending.delete(id);
            // A timed-out worker may still be alive but stuck (for example a
            // deterministic OOM loop). Retire it so the next call starts clean.
            if (!graceful) retire(instance, "unavailable");
            reject(new AnalyticsReadError("timeout"));
          },
          graceful ? 2_500 : requestTimeoutMs,
        );
        const unref = (timer as { unref?: () => void }).unref;
        if (typeof unref === "function") unref.call(timer);
        return timer;
      };
      const entry: PendingRequest = { resolve, reject, timer: arm() };
      if (!graceful) {
        entry.rearm = () => {
          clearTimeout(entry.timer);
          entry.timer = arm();
        };
      }
      pending.set(id, entry);
      try {
        instance.postMessage({ id, command } satisfies AnalyticsWorkerRequest);
      } catch {
        pending.delete(id);
        clearTimeout(entry.timer);
        if (!graceful) retire(instance, "unavailable");
        reject(new AnalyticsReadError("unavailable"));
      }
    });
  }

  async function ensureWorker(): Promise<AnalyticsWorkerLike> {
    if (closed) throw new AnalyticsReadError("closed");
    if (broken) throw new AnalyticsReadError("unavailable");
    if (draining) await draining;
    if (closed) throw new AnalyticsReadError("closed");
    if (worker) return worker;
    if (workerPromise) return await workerPromise;
    if (Date.now() < nextRetryAtMs) throw new AnalyticsReadError("unavailable");

    const creation = (async () => {
      let instance: AnalyticsWorkerLike | undefined;
      try {
        instance = await createWorker();
        if (closed) {
          instance.terminate();
          throw new AnalyticsReadError("closed");
        }
        // Publish the instance before attaching so a synchronously delivered
        // failure is recognized as the current worker rather than a stale one.
        worker = instance;
        attach(instance);
        try {
          instance.unref?.();
        } catch {
          // Best effort.
        }
        const response = await send(instance, { kind: "init", options: initOptions });
        if (!response.ok) throw new AnalyticsReadError(response.error.code);
        failures = 0;
        nextRetryAtMs = 0;
        return instance;
      } catch (error: unknown) {
        const wasRetired = instance !== undefined && retiredInstances.has(instance);
        if (instance !== undefined) {
          // Even an init-failure instance gets no further event handling.
          retiredInstances.add(instance);
          if (worker === instance) {
            worker = undefined;
            workerPromise = undefined;
          }
          try {
            instance.terminate();
          } catch {
            // Best effort.
          }
        }
        if (closed) throw new AnalyticsReadError("closed");
        if (error instanceof AnalyticsReadError && error.code === "closed") throw error;
        if (instance === undefined || !wasRetired) registerFailure();
        throw new AnalyticsReadError("unavailable");
      }
    })().finally(() => {
      if (workerPromise === creation) workerPromise = undefined;
    });
    workerPromise = creation;
    return await creation;
  }

  async function retireGracefully(instance: AnalyticsWorkerLike): Promise<void> {
    cancelIdleRetire();
    try {
      await send(instance, { kind: "close" }, true);
    } catch {
      // Shutdown is best effort and must not affect recovery backoff.
    } finally {
      retiredInstances.add(instance);
      if (worker === instance) worker = undefined;
      try {
        await instance.terminate();
      } catch {
        // Best effort.
      }
    }
  }

  function drainIdleWorker(instance: AnalyticsWorkerLike): void {
    const done = retireGracefully(instance);
    draining = done.finally(() => {
      draining = undefined;
      pump();
    });
  }

  function cancelIdleRetire(): void {
    if (idleRetireTimer === undefined) return;
    clearTimeout(idleRetireTimer);
    idleRetireTimer = undefined;
  }

  function clearUpkeepWait(): void {
    if (upkeepWaitTimer === undefined) return;
    clearTimeout(upkeepWaitTimer);
    upkeepWaitTimer = undefined;
  }

  function resetUpkeep(): void {
    clearUpkeepWait();
    upkeepActive = 0;
  }

  /**
   * Track pricing upkeep the worker started after its last reply. Idle
   * retirement waits for the matching "inactive" frame (or the safety cap), so
   * a 6 s models.dev request is not cut off by the shorter idle grace.
   */
  function setUpkeepActive(active: boolean): void {
    if (active) {
      upkeepActive += 1;
      if (upkeepActive === 1 && upkeepWaitTimer === undefined) {
        upkeepWaitTimer = setTimeout(() => {
          upkeepWaitTimer = undefined;
          upkeepActive = 0;
          pump();
        }, DEFAULT_UPKEEP_MAX_WAIT_MS);
        // SAFETY: the host Node timer owns `unref`; the browser/DOM timer shape
        // simply omits it, which the optional call tolerates.
        (upkeepWaitTimer as { unref?: () => void }).unref?.();
      }
      return;
    }
    upkeepActive = Math.max(0, upkeepActive - 1);
    if (upkeepActive > 0) return;
    clearUpkeepWait();
    pump();
  }

  function clearSyncingWait(): void {
    if (syncingWaitTimer === undefined) return;
    clearTimeout(syncingWaitTimer);
    syncingWaitTimer = undefined;
  }

  function resetSyncing(): void {
    clearSyncingWait();
    syncing = false;
  }

  /**
   * Track a running index sync. Its synchronous SQLite reads block the worker
   * thread, so idle retirement (and the shorter upkeep cap) must not end it
   * while it runs. The request budget bounds a sync that never reports back:
   * that worker is retired as unavailable, and the usual backoff applies.
   */
  function setSyncingActive(active: boolean): void {
    if (active) {
      syncing = true;
      cancelIdleRetire();
      // Every batch announcement re-arms the same cap: one slow batch is
      // bounded, while a healthy multi-batch drain is not mistaken for a hang.
      clearSyncingWait();
      const instance = worker;
      syncingWaitTimer = setTimeout(() => {
        syncingWaitTimer = undefined;
        syncing = false;
        if (instance !== undefined && worker === instance) {
          retire(instance, "unavailable");
          // The terminated worker cannot send the engine's failed-batch
          // signal, so imitate that single generation notification: a card
          // waiting on the sync re-derives once, and the backoff bounds it.
          notifyListeners();
          // Like a request timeout, a capped sync frees queued work for the
          // next worker instead of leaving it waiting for another caller.
          pump();
        }
      }, requestTimeoutMs);
      // SAFETY: the host Node timer owns `unref`; the browser/DOM timer shape
      // simply omits it, which the optional call tolerates.
      (syncingWaitTimer as { unref?: () => void }).unref?.();
      return;
    }
    syncing = false;
    clearSyncingWait();
    pump();
  }

  function retireWhenIdle(instance: AnalyticsWorkerLike): void {
    if (syncing) return;
    if (upkeepActive > 0) return;
    if (idleRetireMs === 0) {
      drainIdleWorker(instance);
      return;
    }
    if (idleRetireTimer !== undefined) return;
    idleRetireTimer = setTimeout(() => {
      idleRetireTimer = undefined;
      if (
        closed ||
        running ||
        queue.length > 0 ||
        pending.size > 0 ||
        syncing ||
        upkeepActive > 0 ||
        refreshesOut > 0 ||
        draining ||
        worker !== instance
      ) {
        return;
      }
      drainIdleWorker(instance);
    }, idleRetireMs);
    // SAFETY: the host Node timer owns `unref`; the browser/DOM timer shape
    // simply omits it, which the optional call tolerates.
    (idleRetireTimer as { unref?: () => void }).unref?.();
  }

  function pump(): void {
    if (running || closed) return;
    if (queue.length === 0) {
      const instance = worker;
      // `refreshesOut` covers a refresh still waiting for its worker.
      if (instance && !draining && pending.size === 0 && refreshesOut === 0) {
        retireWhenIdle(instance);
      }
      return;
    }
    cancelIdleRetire();
    const foreground = queue.findIndex((job) => !job.background);
    const [job] = queue.splice(foreground < 0 ? 0 : foreground, 1);
    if (!job) return;
    running = true;
    void job.run().finally(() => {
      running = false;
      if (queue.length > 0) pump();
      else setImmediate(pump);
    });
  }

  async function exchange<TResult>(command: AnalyticsWorkerRequest["command"]): Promise<TResult> {
    const instance = await ensureWorker();
    if (closed) throw new AnalyticsReadError("closed");
    if (retiredInstances.has(instance)) throw new AnalyticsReadError("unavailable");
    const response = await send(instance, command);
    if (!response.ok) throw new AnalyticsReadError(response.error.code);
    return response.result as TResult;
  }

  /**
   * A forced refresh can take minutes and the engine answers reads meanwhile, so
   * it is sent at once instead of holding the one-job queue.
   */
  async function besideQueue<TResult>(
    command: AnalyticsWorkerRequest["command"],
  ): Promise<TResult> {
    refreshesOut += 1;
    try {
      return await exchange<TResult>(command);
    } finally {
      refreshesOut -= 1;
      if (!closed) setImmediate(pump);
    }
  }

  async function call<TResult>(
    command: AnalyticsWorkerRequest["command"],
    background = false,
  ): Promise<TResult> {
    if (closed) throw new AnalyticsReadError("closed");
    cancelIdleRetire();
    const key = coalescedCommandKey(command);
    if (key !== undefined) {
      const existing = inFlightReads.get(key);
      // SAFETY: the key covers every input of the command, and all callers of
      // that key request the same result type.
      if (existing !== undefined) {
        if (!background) {
          const queued = queue.find((job) => job.key === key);
          if (queued) queued.background = false;
        }
        return existing as Promise<TResult>;
      }
    }

    const request =
      command.kind === "refresh"
        ? besideQueue<TResult>(command)
        : new Promise<TResult>((resolve, reject) => {
            queue.push({
              key,
              background,
              reject,
              run: () => exchange<TResult>(command).then(resolve, reject),
            });
            queueMicrotask(pump);
          });

    if (key !== undefined) {
      inFlightReads.set(key, request);
      const clear = (): void => {
        if (inFlightReads.get(key) === request) inFlightReads.delete(key);
      };
      // Registered before any joiner awaits the promise, so a settled entry is
      // gone before a rejection reaches caller code: a retry always re-posts.
      void request.then(clear, clear);
    }
    return request;
  }

  return {
    async init(nextOptions: AnalyticsInitOptions) {
      if (closed) throw new AnalyticsReadError("closed");
      initOptions = nextOptions;
      await ensureWorker();
      queueMicrotask(pump);
    },
    home: (range, exact, background) =>
      call({ kind: "home", range, ...(exact ? { exact } : {}) }, background),
    project: (projectId, range) => call({ kind: "project", projectId, range }),
    session: (sessionId) => call({ kind: "session", sessionId }),
    groups: (query) => call({ kind: "groups", query }),
    activity: (query: UsageActivityQuery): Promise<UsageActivityResult> =>
      call({ kind: "activity", query }),
    refresh: (range) => call<void>({ kind: "refresh", ...(range ? { range } : {}) }),
    stats: () => call({ kind: "stats" }),
    gc: () => call({ kind: "gc" }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      cancelIdleRetire();
      resetUpkeep();
      resetSyncing();
      for (const job of queue.splice(0)) job.reject(new AnalyticsReadError("closed"));
      if (draining) await draining;
      const instance = worker;
      worker = undefined;
      workerPromise = undefined;
      listeners.clear();
      failPending("closed");
      if (instance) {
        await retireGracefully(instance);
        failPending("closed");
      }
    },
  };
}
