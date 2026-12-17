/**
 * The composer's cache pill, restored from v1.4.0.
 *
 * v1.4.0's pill sat above the composer and drew one thing: what the cache
 * observer knew about the session in front of the user — the estimated lifetime
 * left, the share of the last completed primary call that came from cache, the
 * reuse word that share falls in, and, while no step was in flight, whether
 * OpenCode had warmed the prefix. The window's pill shows the same, from the
 * same runtime: it reads `GuiData.cacheObserver`
 * (`src/psychoscript/data/index.ts:113-121`), which is 1.4.0's observer
 * (`src/shared/cache-observer-runtime.ts`), and derives no cache state of its
 * own.
 *
 * The pill this replaces cost the numbers nothing and the source everything: it
 * drew `cacheRead / (cacheRead + input)` over the session's cumulative totals,
 * a running average rather than the last completed call. The source is
 * `74e8fcfd:src/native/cache-composer-pill.tsx:196-272`; the observer's
 * `primaryCacheReadRatio` is `read / (fresh + read + write)` of the newest
 * eligible invocation (`src/shared/cache-observer.ts:369-391`).
 *
 * Three seams keep this module testable and free of host globals: the host
 * (`CachePillHost`, which `contributions.ts` builds from the surface), the
 * observer (a `CacheObserverRuntime`, narrowed to what the pill reads), and —
 * from the countdown on — the clock. The capsule is re-called only when the
 * window asks the host to (`Contribution.Refresh`, `opencode.d.ts:402-403`), so
 * every state change the pill sees ends in `host.fire()`.
 */
import type { CacheObserverClassification } from "../../shared/cache-observer.js";
import type {
  CacheObserverModelMismatch,
  CacheObserverRuntime,
  CacheObserverSessionStatus,
  CacheObserverTransport,
} from "../../shared/cache-observer-runtime.js";
import type { ZoneOffset } from "../../shared/date-format.js";
import {
  type CachePillPresentation,
  countdownDeadline,
  MISMATCH_DETAIL,
  nextCountdownBoundary,
  presentation,
  WARMING_SEGMENT,
} from "./cache-pill-model.js";

/** The part of the window's observer runtime the pill reads. */
export type CachePillObserver = Pick<
  CacheObserverRuntime,
  | "query"
  | "subscribe"
  | "status"
  | "metadata"
  | "modelMismatch"
  | "transport"
  | "subscribeChildren"
  | "bootstrapHistory"
>;

/**
 * The window seams the pill draws through.
 *
 * `contributions.ts` builds this from the one object the contributions share, so
 * the pill never reaches a service itself; a test hands it plain functions.
 */
export interface CachePillHost {
  /** The routed session's id, when the window routes one. */
  routed(): string | undefined;
  /**
   * The window's own offset from UTC at `ms`, in seconds: the zone v1.4.0 wrote
   * the pill's wall-clock times in (`System.UtcOffset`).
   */
  zoneOffset(): ZoneOffset;
  /** Asks the window to draw again, which re-calls `show`. */
  fire(): void;
  /** Opens a session and reveals the dashboard panel: a row's press. */
  openSession(sessionId: string): void;
}

/**
 * The clock the countdown runs on.
 *
 * The window's VM schedules frames with its own `setTimeout`/`clearTimeout` and
 * reads the wall clock with `Date`; both are handed in rather than reached for,
 * so a test drives the countdown with `vi.useFakeTimers` — or with a clock of
 * its own — and no test ever waits on a real second.
 */
export interface CachePillClock {
  now(): number;
  /** Schedules `callback` after `delayMs`; the handle is opaque to the pill. */
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

/** The VM's own clock, read at call time so a faked timer table is honoured. */
export const SYSTEM_CLOCK: CachePillClock = {
  now: () => Date.now(),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (handle) => clearTimeout(handle as number),
};

export interface CachePill {
  /** What the capsule shows above one session's composer. */
  show(props: ComposerPillProps): ComposerPillView;
  /** Releases the observer's interest and stops the countdown. */
  dispose(): void;
}

/** The pill's id within the plugin, and its order among plugin pills. */
export const CACHE_PILL_ID = "cache";
export const CACHE_PILL_ORDER = 10;
/**
 * v1.4.0's icon pair: `server`, or `warning` when the history read failed
 * (`74e8fcfd:src/native/cache-composer-pill.tsx:834`). The host's catalog
 * publishes neither name — it has `archive` and `circle-exclamation` — and a
 * name it does not know draws the plus glyph, so the pair maps onto those.
 */
const ICON = "archive";
const ICON_FAILED = "circle-exclamation";

/** What the label shows in place of the share while the history read runs. */
const LOADING_LABEL = "Cache · Loading…";

export function createCachePill(
  host: CachePillHost,
  observer: CachePillObserver,
  clock: CachePillClock = SYSTEM_CLOCK,
): CachePill {
  /** The session whose observation the pill holds interest in. */
  let watched: string | undefined;
  let release: (() => void) | undefined;
  /** The history read 1.4.0 started for a session with no live observation yet. */
  let historyStatus: "idle" | "loading" | "ready" | "error" = "idle";
  const historyAsked = new Set<string>();
  let historyController: AbortController | undefined;
  /** The window's zone, asked for once: the seam is a function of the instant. */
  let windowZone: ZoneOffset | undefined;
  /** The one pending countdown timer and the boundary it was armed for. */
  let timerHandle: unknown;
  let timerAt: number | undefined;
  /**
   * The instant the last tick drew, when it is ahead of the clock.
   *
   * 1.4.0 re-seated its clock on the boundary it had just drawn, never on the
   * reading it happened to take (`74e8fcfd:src/native/cache-composer-pill.tsx:640-655`):
   * a frame timer that fires a millisecond early would otherwise compute the
   * same whole second, arm a zero-delay timer, and spin.
   */
  let floorMs: number | undefined;
  let disposed = false;

  /**
   * Keeps the observer's interest on the session the pill is drawn above.
   *
   * 1.4.0 held that interest on the routed session and released it when the
   * route moved (`74e8fcfd:src/native/cache-composer-pill.tsx:398-421`); here a
   * notification only asks for a frame, because the reading itself stays in
   * `view`.
   */
  function watch(sessionId: string): void {
    if (disposed || watched === sessionId) return;
    release?.();
    release = undefined;
    watched = sessionId;
    historyStatus = "idle";
    if (sessionId === "") return;
    try {
      release = observer.subscribe(sessionId, () => {
        host.fire();
      });
    } catch {
      // An observer that refuses the session leaves the next frame to retry.
      release = undefined;
    }
    ensureHistory(sessionId);
  }

  /**
   * The one-shot history read, as 1.4.0 made it: a session with no usable live
   * observation asks the server to walk its newest completed message
   * (`74e8fcfd:src/native/cache-composer-pill.tsx:523-600`). One request per
   * session — a session that answers nothing stays unknown instead of polling —
   * and the settle asks for the frame that draws the share it found.
   */
  function ensureHistory(sessionId: string): void {
    if (historyAsked.has(sessionId)) return;
    historyAsked.add(sessionId);
    if (observer.query(sessionId)?.primaryCacheReadRatio !== undefined) {
      historyStatus = "ready";
      return;
    }
    historyStatus = "loading";
    const controller = new AbortController();
    historyController?.abort();
    historyController = controller;
    const settle = (status: "ready" | "error") => () => {
      if (disposed || controller.signal.aborted) return;
      historyStatus = status;
      host.fire();
    };
    try {
      void observer
        .bootstrapHistory([sessionId], controller.signal)
        .then(settle("ready"), settle("error"));
    } catch {
      settle("error")();
    }
  }

  /**
   * Whether the pill's session is the one the window shows.
   *
   * v1.4.0 gated its reading on the routed session, on that session's server
   * being the app's own and being connected
   * (`74e8fcfd:src/native/cache-composer-pill.tsx:700-704`). A window session
   * carries no such flags — `Session` publishes `serverId`, `busy` and its
   * models, and nothing about the server's state
   * (`opencode.d.ts:6046-6079`) — and the observer is only fed by the server
   * this window answers from, so the route is the part of that gate the window
   * still has. A host with no `Sessions` service routes nothing, and the
   * composer the host asks about is by definition the one it shows.
   */
  function selected(sessionId: string): boolean {
    const routed = host.routed();
    return routed === undefined || routed === sessionId;
  }

  /**
   * One session's classification, as the pill judges it.
   *
   * The uncertain state is 1.4.0's own rule (`…:660-696`): a route the window
   * could not verify, telemetry that exists, a real positive share, a step in
   * flight, and a live event connection. Host-event coverage gates only that
   * state; it never downgrades a green estimate or hides its countdown.
   */
  function view(
    observed: CacheObserverClassification | undefined,
    sessionId: string,
    nowMs: number,
  ): CachePillPresentation {
    const source: CacheObserverTransport = observer.transport();
    const status: CacheObserverSessionStatus = observer.status(sessionId);
    const ratio = observed?.primaryCacheReadRatio;
    const reuseUncertain =
      observed?.color === "gray" &&
      observed.reason === "route-unverified" &&
      observed.primaryCacheReadTelemetry === "available" &&
      typeof ratio?.value === "number" &&
      Number.isFinite(ratio.value) &&
      ratio.value > 0 &&
      ratio.value <= 1 &&
      typeof ratio.observedAtMs === "number" &&
      Number.isFinite(ratio.observedAtMs) &&
      ratio.observedAtMs >= 0 &&
      status === "busy" &&
      source.rpc === "live" &&
      source.hostEvents === "observed";
    return presentation(observed, {
      reuseUncertain,
      busy: status === "busy",
      countdownAtMs: countdownDeadline(observed),
      nowMs,
      // Asked for on first use: a state with no wall-clock time in it never
      // touches the window's zone seam.
      offsetAt: (ms) => {
        if (windowZone === undefined) windowZone = host.zoneOffset();
        return windowZone(ms);
      },
    });
  }

  /** The session's model comparison, as the runtime reports it. */
  function mismatch(sessionId: string): CacheObserverModelMismatch {
    return observer.modelMismatch(sessionId);
  }

  /** The instant this frame draws, never behind the last boundary it drew. */
  function currentNow(): number {
    const value = clock.now();
    return floorMs === undefined ? value : Math.max(value, floorMs);
  }

  /** Cancels the pending tick, if there is one. */
  function stopCountdown(): void {
    if (timerHandle === undefined) return;
    clock.clearTimer(timerHandle);
    timerHandle = undefined;
    timerAt = undefined;
  }

  /**
   * Arms the one countdown timer, for the instant the displayed whole second
   * changes at.
   *
   * 1.4.0 derived that instant from every displayed deadline and kept exactly
   * one timer for the whole pill (`…:627-655`); a session with no estimate arms
   * nothing, so the timer exists exactly while a deadline does. The fire only
   * asks for a frame — `show` is what draws, and what arms the next second.
   */
  function armCountdown(deadlineMs: number | undefined, now: number): void {
    if (disposed || deadlineMs === undefined) {
      stopCountdown();
      return;
    }
    const boundary = nextCountdownBoundary(deadlineMs, now);
    if (timerHandle !== undefined && timerAt === boundary) return;
    stopCountdown();
    timerAt = boundary;
    timerHandle = clock.setTimer(
      () => {
        timerHandle = undefined;
        timerAt = undefined;
        floorMs = boundary;
        host.fire();
      },
      Math.max(0, boundary - now),
    );
  }

  return {
    show(props: ComposerPillProps): ComposerPillView {
      const sessionId = props.sessionId;
      watch(sessionId);
      const isSelected = selected(sessionId);
      // One reading, shared by the label and the countdown: a second `query`
      // could see an observation the label did not.
      const observed = isSelected ? observer.query(sessionId) : undefined;
      const result = view(observed, sessionId, currentNow());
      armCountdown(countdownDeadline(observed), currentNow());
      const mismatched = isSelected && mismatch(sessionId).status === "mismatched";
      const loading = isSelected && historyStatus === "loading" && result.percent === undefined;
      const hasError = isSelected && historyStatus === "error";
      // The composer truncates the pill; the title carries the whole state.
      const label = `${result.ttl.label} · ${
        loading ? LOADING_LABEL : result.cache.label
      }${result.warming ? WARMING_SEGMENT : ""}`;
      const tone = mismatched
        ? ("danger" as const)
        : (result.tone ?? (hasError ? ("warning" as const) : undefined));
      return {
        label,
        icon: hasError ? ICON_FAILED : ICON,
        ...(tone === undefined ? {} : { tone }),
        title: mismatched ? MISMATCH_DETAIL : label,
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      stopCountdown();
      historyController?.abort();
      historyController = undefined;
      release?.();
      release = undefined;
      watched = undefined;
    },
  };
}
