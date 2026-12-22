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
 * observer (a `CacheObserverRuntime`, narrowed to what the pill reads), and the
 * clock. The capsule is re-called only when the window asks the host to
 * (`Contribution.Refresh`, `opencode.d.ts:402-403`), and the popover is not
 * re-called by that request at all, so every state the pill sees ends in
 * `host.fire()` and moves the menu memo's version with it.
 *
 * The popover is 1.4.0's own content (`…:891-1152`): the heading with its `(i)`
 * legend, one row per watched session — the selected one last, under a divider,
 * its child sessions above it oldest first. Each row keeps 1.4.0's hover
 * bubble, as two host tooltips: the dot carries the state, expiry, basis and
 * share source, and the figures carry their full labels. What is *not* ported is
 * the bubble's own anchoring: it placed itself on measured DOM rectangles,
 * which this contract's nodes cannot give a plugin, and the host places a
 * tooltip on the node it wraps.
 */
import type { CacheObserverClassification } from "../../shared/cache-observer.js";
import type {
  CacheObserverChildrenSnapshot,
  CacheObserverModelMismatch,
  CacheObserverModelMismatchTransition,
  CacheObserverRuntime,
  CacheObserverSessionStatus,
  CacheObserverTransport,
} from "../../shared/cache-observer-runtime.js";
import type { ZoneOffset } from "../../shared/date-format.js";
import {
  type CachePillPresentation,
  compareChildActivity,
  countdownDeadline,
  LEGEND_LABEL,
  LEGEND_LINES,
  MENU_HEADING,
  MISMATCH_DETAIL,
  modelIdentity,
  nextCountdownBoundary,
  presentation,
  safeSegment,
  safeTitle,
  WARMING_SEGMENT,
  WARMING_SPOKEN,
} from "./cache-pill-model.js";
import { HINT, LABEL, NOTE, TITLE, VALUE_LINE } from "./design.js";
import { providerMark } from "./provider-mark.js";

const ui: UiLibrary = require("@opencode/ui");

/** The part of the window's observer runtime the pill reads. */
export type CachePillObserver = Pick<
  CacheObserverRuntime,
  | "query"
  | "subscribe"
  | "status"
  | "metadata"
  | "modelMismatch"
  | "transport"
  | "subscribeTransport"
  | "subscribeGaps"
  | "subscribeModelMismatchTransitions"
  | "subscribeHistoryEligibility"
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
  /**
   * The window's effective reduced-motion preference, read at the instant a
   * mismatch arrives: `App.ReducedMotion()` follows the system preference, the
   * app setting and the command-line flag
   * (`node_modules/@opencode/plugin/gui-experimental/opencode.d.ts:10191-10194`).
   * The capsule's own `show` receives no `View` — only a render callback does
   * (`opencode.d.ts:426-429`) — so the preference comes through this seam
   * instead. `contributions.ts` reads it from the app service.
   */
  reducedMotion(): boolean;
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
  /** The popover the capsule opens. */
  renderMenu(view: View, props: ComposerPillProps): UiNode | null;
  /** Releases the observer's interest and stops the countdown. */
  dispose(): void;
}

/** The pill's id within the plugin, and its order among plugin pills. */
export const CACHE_PILL_ID = "cache";
export const CACHE_PILL_ORDER = 10;
/**
 * v1.4.0's icon pair: `server`, or `warning` when the history read failed
 * (`74e8fcfd:src/native/cache-composer-pill.tsx:712`). Both names are in the
 * installed host catalog (`@opencode/ui`'s `additionalIcons`), so no icon file
 * is shipped beside the plugin: a name the catalog lacked would draw the plus
 * glyph instead.
 */
const ICON = "server";
const ICON_FAILED = "warning";

/**
 * v1.4.0's attention flash on a model mismatch: the capsule's tone turns
 * `warning` for 180 ms (`74e8fcfd:src/native/cache-composer-pill.tsx:25,367-375`)
 * after a beat, so the change reads as new rather than as a state that was
 * always there.
 */
const MISMATCH_FLASH_DELAY_MS = 100;
const MISMATCH_FLASH_MS = 180;

/** What the label shows in place of the share while the history read runs. */
const LOADING_LABEL = "Cache · Loading…";
/** The main row's title until the observer knows the session's own. */
const LOADING_SESSION = "Loading session…";
/** A child row's title until its label arrives. */
const UNTITLED_CHILD = "Untitled child session";
/** The legend's own name, which v1.4.0 put on its fieldset. */
const LEGEND_GROUP = "Cache status legend";

/* The menu's own layout: 1.4.0's popover, in the host's nodes. ------------- */

/**
 * The popover's column: the width the host gives the frame, never one of its
 * own. `ComposerPillSpec.renderMenu` says the host owns the popover's frame
 * (its width, a 4 pt inset), about 322 px live, so a fixed 380 drew the figures
 * and the (i) outside it. v1.4.0's `.qg-cache-menu` was `width: 100%` too.
 */
const MENU: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, w: "full", minW: 0 });
/** The heading row: the title, then the `(i)` that opens the legend. */
const HEADING: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  align: "center",
  w: "full",
  minW: 0,
});
/** The legend: one weak line per caveat, inset from the heading. */
const LEGEND: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  pad: 6,
  radius: 6,
  fill: "surface-1",
});
/**
 * The child rows' column, above the divider: the menu's one scrolling part, at
 * v1.4.0's height (`.qg-cache-children`, `max-height: 15rem`), so the selected
 * session's row stays in view under it however many children there are.
 */
const CHILDREN: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  w: "full",
  minW: 0,
  maxH: 240,
  scrollY: true,
});
/** One row: its dot, then its body. */
const ROW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, align: "center", minW: 0 });
/**
 * The press target: the identity and the figures, as v1.4.0's
 * `<button class="qg-cache-identity">` held both (`…:957-1026`). The dot is
 * outside it, because it explains the row rather than opening it.
 */
const ROW_BODY: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  align: "center",
  grow: 1,
  minW: 0,
  pad: 2,
  radius: 5,
  cursor: "pointer",
  hover: "surface-hover",
  press: "surface-press",
});
/** The identity column: the name line, then its model under it. */
const ROW_TEXT: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 2, grow: 1, minW: 0 });
/** The row's name line: agent, title. */
const ROW_NAME: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, align: "center", minW: 0 });
/**
 * The agent's chip: v1.4.0's bordered tag (`.qg-cache-agent`,
 * `74e8fcfd:src/native/native.css`: 1 px border, 4 px radius, 1/6 padding).
 */
const AGENT_CHIP: UiBoxProps = Object.freeze<UiBoxProps>({
  px: 6,
  py: 1,
  radius: 4,
  border: "border-weak",
  align: "center",
});
/** The chip's text: 10 px, the base ink, one ellipsised line. */
const AGENT_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 10,
  color: "text-base",
  truncate: true,
  noWrap: true,
});
/**
 * The row's figures: `TTL ~4:30 · 98.70% · Hit`, at the row's right end as
 * v1.4.0 had them (`.qg-cache-metrics`, `text-align: right`, `max-width: 50%`):
 * half of the host's popover, so a long countdown never covers the identity.
 */
const ROW_METRICS: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 0,
  align: "center",
  shrink: true,
  minW: 0,
  maxW: 160,
});
/** The countdown gives way before the share; the figures' tooltip has it whole. */
const TTL_FIT: UiTextProps = Object.freeze<UiTextProps>({ minW: 0, shrink: true, truncate: true });
/** A tooltip's body: v1.4.0's 320 px bubble, in the host's floating surface. */
const TOOLTIP: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, maxW: 320 });
/**
 * A row's model: the provider's mark, then `model#effort`
 * (`74e8fcfd:src/ui/components/model-identity.tsx:26-38`).
 */
const MODEL_IDENTITY: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, align: "center", minW: 0 });
/** The provider mark's size beside the model text, as v1.4.0's identity mark drew it. */
const MODEL_MARK_SIZE = 12;
/**
 * A child row's busy slot: v1.4.0 reserved it on every child row so the row
 * stayed aligned when the session's state changed, and drew the ring in it only
 * while the session was busy (`74e8fcfd:src/native/native.css:189-227`).
 */
const BUSY_SLOT: UiBoxProps = Object.freeze<UiBoxProps>({ w: 10, h: 10, shrink: true });
const BUSY_MARK: UiBoxProps = Object.freeze<UiBoxProps>({ w: 10, h: 10, shrink: true });

/** The dot's own box: v1.4.0's 8 px status mark. */
const DOT: UiBoxProps = Object.freeze<UiBoxProps>({ w: 8, h: 8, radius: 4, shrink: true });

/** The ink a tone fills the dot with: the theme's status scale, never a literal. */
function toneInk(tone: Tone | undefined): Color {
  if (tone === "danger") return "status-danger";
  if (tone === "warning") return "status-warning";
  if (tone === "success") return "status-success";
  return "text-weaker";
}

export function createCachePill(
  host: CachePillHost,
  observer: CachePillObserver,
  clock: CachePillClock = SYSTEM_CLOCK,
): CachePill {
  /** The session whose observation the pill holds interest in. */
  let watched: string | undefined;
  let release: (() => void) | undefined;
  /** The session whose children are listed, and the list as it last arrived. */
  let childrenSession: string | undefined;
  let releaseChildren: (() => void) | undefined;
  let children: CacheObserverChildrenSnapshot | undefined;
  /** The history read 1.4.0 started for a session with no live observation yet. */
  let historyStatus: "idle" | "loading" | "ready" | "error" = "idle";
  /** The observer notifications 1.4.0's setup subscribed to once, and their releases. */
  let releases: (() => void)[] | undefined;
  /** The sessions the last frame found in demand, for the completion queue. */
  let demand: readonly string[] = [];
  /** The batch identity of the history read in flight, as 1.4.0 keyed it. */
  let historyBatch: string | undefined;
  let historyController: AbortController | undefined;
  /** Sessions a stream gap invalidated, and the epoch its gaps count. */
  const historyGaps = new Set<string>();
  let gapEpoch = 0;
  /** Demanded completions waiting for the active read to settle or abort. */
  const pendingRetry = new Set<string>();
  /**
   * Whether a frame may start a history read.
   *
   * v1.4.0's coordinator re-ran on events — a new observation, a child list, a
   * gap, a transport edge, a queued completion — and never merely because a
   * frame was drawn (`74e8fcfd:src/native/cache-composer-pill.tsx:562-600`).
   * The distinction is load-bearing here: a failed batch is retryable, so a
   * frame that started it again would start it for ever.
   */
  let historyTriggered = true;
  /** The window's zone, asked for once: the seam is a function of the instant. */
  let windowZone: ZoneOffset | undefined;
  /** The one pending countdown timer and the boundary it was armed for. */
  let timerHandle: unknown;
  let timerAt: number | undefined;
  /**
   * The instant the last tick drew, when it is ahead of the clock.
   *
   * 1.4.0 re-seated its clock on the boundary it had just drawn, never on the
   * reading it happened to take (`74e8fcfd:src/native/cache-composer-pill.tsx:640-652`):
   * a frame timer that fires a millisecond early would otherwise compute the
   * same whole second, arm a zero-delay timer, and spin.
   */
  let floorMs: number | undefined;
  /** The session whose capsule is drawing the mismatch flash, and its timer. */
  let flashKey: string | undefined;
  let flashTimer: unknown;
  /** Whether the heading's `(i)` legend is open. */
  let legendOpen = false;
  /**
   * Whether a subscription is being made.
   *
   * Both `subscribe` and `subscribeChildren` can notify synchronously while they
   * attach — a buffered model event, or the snapshot a watcher already holds
   * (`src/shared/cache-observer-runtime.ts:1318-1327`) — and a frame asked for
   * from inside the frame that is drawing is a re-entry, not a redraw.
   */
  let subscribing = false;
  let disposed = false;

  /**
   * Keeps the observer's interest on the session the pill is drawn above.
   *
   * 1.4.0 held that interest on the routed session and released it when the
   * route moved (`74e8fcfd:src/native/cache-composer-pill.tsx:398-421`); a
   * notification only asks for a frame, because the reading itself stays in
   * `readingOf`.
   */
  function watch(sessionId: string): void {
    if (disposed || watched === sessionId) return;
    release?.();
    release = undefined;
    clearFlash();
    watched = sessionId;
    historyStatus = "idle";
    historyTriggered = true;
    if (sessionId === "") return;
    subscribing = true;
    try {
      release = observer.subscribe(sessionId, () => {
        historyTriggered = true;
        if (!subscribing) host.fire();
      });
    } catch {
      // An observer that refuses the session leaves the next frame to retry.
      release = undefined;
    } finally {
      subscribing = false;
    }
    watchChildren(sessionId);
  }

  /**
   * Keeps the child list of the same session, as 1.4.0 did: discovery lives
   * with the selection, so closing the popover neither drops the list nor
   * rediscovers it on the next open (`…:436-476`).
   */
  function watchChildren(sessionId: string): void {
    if (disposed || childrenSession === sessionId) return;
    releaseChildren?.();
    releaseChildren = undefined;
    childrenSession = sessionId;
    children = undefined;
    if (sessionId === "") return;
    subscribing = true;
    try {
      releaseChildren = observer.subscribeChildren(sessionId, (snapshot) => {
        children = snapshot;
        historyTriggered = true;
        if (!subscribing) host.fire();
      });
    } catch {
      releaseChildren = undefined;
    } finally {
      subscribing = false;
    }
  }

  /** Drops the flash and its timer, if either is live. */
  function clearFlash(): void {
    if (flashTimer !== undefined) clock.clearTimer(flashTimer);
    flashTimer = undefined;
    flashKey = undefined;
  }

  /**
   * Draws v1.4.0's 180 ms attention flash on a live model mismatch.
   *
   * Its `subscribeModelMismatchTransitions` listener took the transition for the
   * selected session alone, cleared any flash in flight, and — for a mismatch
   * the user can act on — turned the tone `warning` after 100 ms and back to
   * `danger` 180 ms later (`74e8fcfd:src/native/cache-composer-pill.tsx:355-378,712-719`).
   * A window that asks for reduced motion gets the steady `danger` tone and no
   * flash at all.
   */
  function flashOnMismatch(transition: CacheObserverModelMismatchTransition): void {
    if (disposed || transition.sessionId !== watched) return;
    clearFlash();
    if (transition.current.status !== "mismatched" || host.reducedMotion()) return;
    const sessionId = transition.sessionId;
    flashTimer = clock.setTimer(() => {
      flashKey = sessionId;
      host.fire();
      flashTimer = clock.setTimer(() => {
        clearFlash();
        host.fire();
      }, MISMATCH_FLASH_MS);
    }, MISMATCH_FLASH_DELAY_MS);
  }

  /**
   * The observer notifications the coordinator reads, subscribed once.
   *
   * 1.4.0's setup attached these for the life of the pill
   * (`74e8fcfd:src/native/cache-composer-pill.tsx:386-420`): transport edges,
   * stream gaps, and the completions that can newly justify a read. They are
   * attached on the first frame instead, because a pill that never draws holds
   * no interest at all, and released with the pill.
   */
  function attach(): void {
    if (releases !== undefined || disposed) return;
    const attached: (() => void)[] = [];
    releases = attached;
    /** Every one of these is an event: it may start or settle a read. */
    const note = (consume: () => boolean): void => {
      if (subscribing) return;
      if (consume()) historyTriggered = true;
      host.fire();
    };
    try {
      attached.push(
        observer.subscribeTransport(() => {
          note(() => true);
        }),
      );
    } catch {
      // An observer without transport edges leaves the read to the frames its
      // own notifications ask for.
    }
    try {
      attached.push(observer.subscribeModelMismatchTransitions(flashOnMismatch));
    } catch {
      // No transition source: a mismatch still draws its danger tone, without
      // the beat that marks the change.
    }
    try {
      attached.push(
        observer.subscribeGaps((sessionId) => {
          note(() => claimGap(sessionId));
        }),
      );
    } catch {
      // No gap source: a recovered stream is still re-asked by the next
      // observation, which is the event that carries the new evidence.
    }
    try {
      attached.push(
        observer.subscribeHistoryEligibility((sessionId) => {
          note(() => {
            // Queue a demanded completion even while its own read is active:
            // the read may have started before the completion was persisted.
            // The active read is never aborted from here; its settlement drains
            // the queue (`…:406-420`).
            if (!demand.includes(sessionId)) return false;
            if (pendingRetry.has(sessionId)) return false;
            pendingRetry.add(sessionId);
            return true;
          });
        }),
      );
    } catch {
      // No eligibility source: the session's next observation re-asks on its
      // own, because a completed step moves it.
    }
  }

  /**
   * Records one gap on a session the pill draws, and counts it.
   *
   * 1.4.0 kept a gap only for the selected session and the children it lists,
   * and counted it so an identical demand after a gap re-bootstraps while an
   * ordinary event does not (`74e8fcfd:src/native/cache-composer-pill.tsx:390-405,570-580`).
   */
  function claimGap(sessionId: string): boolean {
    const listed =
      sessionId === watched ||
      (children?.children ?? []).some((child) => child.sessionId === sessionId);
    if (!listed) return false;
    historyGaps.add(sessionId);
    gapEpoch += 1;
    return true;
  }

  /**
   * One step of 1.4.0's history coordinator, run on the frame that follows an
   * event (`74e8fcfd:src/native/cache-composer-pill.tsx:500-621`).
   *
   * The demand is every watched session with no usable share, plus any session
   * a stream gap invalidated (`…:490-503`). With no transport to read through
   * the coordinator starts nothing and forgets an unfinished batch
   * (`…:562-570`); with no demand it writes `ready`, which is also what clears a
   * failed read's warning (`…:600-605`); otherwise it starts one read for the
   * whole demand, unless that exact batch is already in flight — a failed one
   * stays retryable on the next event (`…:570-600`).
   */
  function syncHistory(sessionId: string): void {
    const live = observer.transport().rpc === "live";
    const ids =
      selected(sessionId) && sessionId !== ""
        ? [...new Set([sessionId, ...(children?.children ?? []).map((child) => child.sessionId)])]
        : [];
    const missing = ids.filter(
      (id) => historyGaps.has(id) || observer.query(id)?.primaryCacheReadRatio === undefined,
    );
    demand = missing;
    if (live && missing.length === 0) {
      historyBatch = undefined;
      pendingRetry.clear();
      if (historyStatus !== "ready") {
        historyStatus = "ready";
      }
      return;
    }
    if (ids.length === 0 || !live) {
      historyBatch = undefined;
      pendingRetry.clear();
      if (historyStatus === "loading") historyStatus = "idle";
      return;
    }
    if (!historyTriggered) return;
    historyTriggered = false;
    // A completion queued behind an active read retries only for sessions still
    // in demand, and only once the full demand is already covered. A new demand
    // identity — a gap, a selection, a recovery — instead reads everything
    // missing, so it cannot be starved by a child-only retry (`…:570-590`).
    const queued = [...pendingRetry].filter((id) => missing.includes(id));
    pendingRetry.clear();
    // The gap epoch is part of the batch identity: an identical missing set
    // after a gap must re-bootstrap, while ordinary events that do not change
    // the demand must not restart — or abort — the read in flight.
    const batch = `${gapEpoch}|${sessionId}|${missing.join(",")}`;
    if (batch === historyBatch) {
      if (queued.length > 0) startHistoryRead(queued, batch);
      return;
    }
    historyBatch = batch;
    startHistoryRead(missing, batch);
  }

  /**
   * Starts one history read, as 1.4.0's `startHistoryRead` did (`…:505-560`).
   *
   * `bootstrapHistory` is load-once per session — a read that applied something
   * is not repeated, and one that applied nothing stays retryable
   * (`src/shared/cache-observer-runtime.ts:1147-1200`) — so re-asking after a gap
   * or a queued completion costs a no-op for the sessions that already answered.
   */
  function startHistoryRead(sessionIds: readonly string[], batch: string): void {
    const controller = new AbortController();
    historyController?.abort();
    historyController = controller;
    if (historyStatus !== "loading") {
      historyStatus = "loading";
    }
    const settle = (status: "ready" | "error") => () => {
      if (disposed || controller.signal.aborted) return;
      if (status === "ready") {
        for (const id of sessionIds) historyGaps.delete(id);
      } else if (historyBatch === batch) {
        // A failed batch stays retryable on the next triggering event.
        historyBatch = undefined;
      }
      historyStatus = status;
      host.fire();
    };
    try {
      void observer
        .bootstrapHistory(sessionIds, controller.signal)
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
  function readingOf(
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
   * The earliest instant one of the pill's drawn deadlines changes its whole
   * second at.
   *
   * 1.4.0 derived it from every deadline it displayed — the selected session
   * and the children the popover lists — and kept one timer for all of them
   * (`74e8fcfd:src/native/cache-composer-pill.tsx:627-640`): a child that
   * outlives its parent still ticks the menu drawn above it.
   */
  function countdownBoundary(sessionId: string, nowMs: number): number | undefined {
    if (!selected(sessionId)) return undefined;
    const ids = [sessionId, ...(children?.children ?? []).map((child) => child.sessionId)];
    let next: number | undefined;
    for (const id of new Set(ids)) {
      const deadline = countdownDeadline(observer.query(id));
      if (deadline === undefined) continue;
      const boundary = nextCountdownBoundary(deadline, nowMs);
      if (next === undefined || boundary < next) next = boundary;
    }
    return next;
  }

  /**
   * Arms the one countdown timer, for the instant the displayed whole second
   * changes at.
   *
   * The boundary is the earliest of every deadline the pill draws
   * (`…:627-655`); with none there is nothing to arm, so the timer exists
   * exactly while a deadline does. The fire only asks for a frame — `show` is
   * what draws, and what arms the next second.
   */
  function armCountdown(boundary: number | undefined, now: number): void {
    if (disposed || boundary === undefined) {
      stopCountdown();
      return;
    }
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

  /**
   * One row of the popover.
   *
   * v1.4.0 drew a status dot, the session's agent, title and model, its figures,
   * and the state, expiry, basis and share lines in the hover bubble the dot and
   * the figures shared (`…:891-1052`). Here each bubble is a `ui.tooltip` on
   * the node it explained: the dot carries the state lines, the figures their
   * full labels.
   */
  function rowNode(view: View, sessionId: string, child: boolean, fallback: string): UiNode {
    const nowMs = currentNow();
    const observed = observer.query(sessionId);
    const result = readingOf(observed, sessionId, nowMs);
    const mainMismatch =
      !child && selected(sessionId) && mismatch(sessionId).status === "mismatched";
    const meta = observer.metadata(sessionId);
    const title = safeTitle(meta?.title, fallback);
    const agent = safeSegment(meta?.agent);
    const identity = modelIdentity(meta);
    const model = identity?.full;
    const busy = child && observer.status(sessionId) === "busy";
    const detail = mainMismatch ? MISMATCH_DETAIL : result.detail;
    // v1.4.0 drew the state and the expiry as the bubble's primary lines, and
    // the basis and the share beneath them as notes (`…:1122-1131`).
    const primary = [detail, result.expiry].filter((line): line is string => line !== undefined);
    const notes = [result.basis, result.source].filter(
      (line): line is string => line !== undefined,
    );
    // v1.4.0's hidden description, as the row's accessible name: who, what
    // model, whether it is running, the state, then the spoken figures.
    const spoken: string[] = [];
    if (agent !== undefined) spoken.push(`Agent: ${agent}.`);
    if (model !== undefined) spoken.push(`Model: ${model}.`);
    if (busy) spoken.push("Running.");
    spoken.push(detail === undefined ? "Cache observation unknown." : `${detail}.`);
    spoken.push(
      `${result.ttl.spoken}. ${result.cache.spoken}${result.warming ? WARMING_SPOKEN : ""}.`,
    );
    const tone = mainMismatch ? ("danger" as const) : result.tone;
    const name: (UiNode | null)[] = [
      agent === undefined
        ? null
        : ui.box({ ...AGENT_CHIP, key: `agent-${sessionId}` }, [
            ui.text(agent, AGENT_TEXT, { key: `agent-name-${sessionId}` }),
          ]),
      ui.text(title, LABEL, {
        key: `title-${sessionId}`,
        grow: 1,
        minW: 0,
        truncate: true,
      }),
    ];
    const dot = ui.box({
      ...DOT,
      key: `dot-${sessionId}`,
      fill: toneInk(tone),
      role: "img",
      label: detail === undefined ? "Cache observation unknown" : `Cache details for ${title}`,
    });
    // v1.4.0's bubble under the dot: the state and expiry lead, the basis and
    // the share source follow (`…:1122-1151`). Nothing to explain draws no
    // tooltip, as its plain span had none.
    const dotNode =
      primary.length === 0 && notes.length === 0
        ? dot
        : ui.tooltip({ key: `dot-tip-${sessionId}`, side: "bottom", align: "start" }, [
            dot,
            ui.col(TOOLTIP, [
              ...primary.map((line, index) =>
                ui.text(line, LABEL, { key: `line-${index}-${sessionId}`, wrap: true }),
              ),
              ...notes.map((line, index) =>
                ui.text(line, NOTE, { key: `note-${index}-${sessionId}`, wrap: true }),
              ),
            ]),
          ]);
    const metrics = ui.row(ROW_METRICS, { key: `metrics-${sessionId}` }, [
      ui.text(
        result.ttl.short,
        { ...(result.ttl.expired ? HINT : VALUE_LINE), ...TTL_FIT },
        { key: `ttl-${sessionId}` },
      ),
      ui.text(` · ${result.cache.short}${result.warming ? WARMING_SEGMENT : ""}`, VALUE_LINE, {
        key: `share-${sessionId}`,
      }),
    ]);
    // The metrics line has no native title in 1.4.0 (a value that changes every
    // tick makes the browser hide and re-show its tooltip): its bubble is the
    // full labels, opened from the figures themselves (`…:880-886`).
    const metricsNode = ui.tooltip(
      { key: `metrics-tip-${sessionId}`, side: "bottom", align: "end" },
      [
        metrics,
        ui.col(TOOLTIP, [
          ui.text(
            `${result.ttl.label} · ${result.cache.label}${result.warming ? WARMING_SEGMENT : ""}`,
            LABEL,
            { key: `metrics-tip-text-${sessionId}`, wrap: true },
          ),
        ]),
      ],
    );
    return ui.row(ROW, { key: `row-${sessionId}` }, [
      // A child row carries the busy slot v1.4.0 reserved for its ring
      // (`…:928-932`); the selected session never shows one.
      child
        ? busy
          ? ui.loader({ ...BUSY_MARK, key: `busy-${sessionId}`, role: "img", label: "Running" })
          : ui.box({ ...BUSY_SLOT, key: `busy-${sessionId}` })
        : null,
      dotNode,
      ui.row(
        ROW_BODY,
        {
          key: `body-${sessionId}`,
          role: "button",
          // 1.4.0 opened the session from a `<button class="qg-cache-identity">`
          // (`74e8fcfd:src/native/cache-composer-pill.tsx:957-982`), so Tab
          // reached it; focus is opt-in here (`opencode.d.ts:929-930`).
          focusable: true,
          label: spoken.join(" "),
          onPress: view.Handler(() => {
            host.openSession(sessionId);
          }),
        },
        [
          ui.col(ROW_TEXT, [
            ui.row(ROW_NAME, { key: `name-${sessionId}` }, name),
            identity === undefined
              ? null
              : ui.row(
                  MODEL_IDENTITY,
                  {
                    key: `model-${sessionId}`,
                    // 1.4.0 named the mark, and left a provider it has no mark
                    // for to say its own name in text (`…:1027-1031`).
                    ...(identity.hasMark ? { role: "img" as const, label: identity.spoken } : {}),
                    help: identity.full,
                  },
                  [
                    identity.hasMark
                      ? providerMark(identity.logoKey, MODEL_MARK_SIZE, `mark-${sessionId}`)
                      : null,
                    ui.text(
                      identity.hasMark ? identity.short : identity.full,
                      { ...HINT, grow: 1, minW: 0, truncate: true },
                      { key: `model-text-${sessionId}` },
                    ),
                  ],
                ),
          ]),
          metricsNode,
        ],
      ),
    ]);
  }

  /** The popover's body: 1.4.0's heading, rows and read notices. */
  function menuBody(view: View, props: ComposerPillProps): UiNode {
    const sessionId = props.sessionId;
    const isSelected = selected(sessionId);
    const main = readingOf(
      isSelected ? observer.query(sessionId) : undefined,
      sessionId,
      currentNow(),
    );
    const historyLoading = isSelected && historyStatus === "loading" && main.percent === undefined;
    const historyError = isSelected && historyStatus === "error";
    const snapshot = isSelected ? children : undefined;
    const activityOf = (id: string) => {
      const meta = observer.metadata(id);
      return meta?.updatedAtMs ?? meta?.createdAtMs ?? 0;
    };
    const childRows = [...(snapshot?.children ?? [])]
      .filter((child) => child.sessionId !== sessionId)
      .sort((left, right) => compareChildActivity(left, right, activityOf));
    const notices: UiNode[] = [];
    if (snapshot?.status === "loading" && snapshot.children.length === 0) {
      notices.push(ui.text("Loading child sessions…", NOTE, { key: "children-loading" }));
    }
    if (snapshot?.status === "error") {
      notices.push(ui.text("Could not load child sessions.", NOTE, { key: "children-error" }));
    }
    const tail: UiNode[] = [];
    if (historyLoading) {
      tail.push(ui.text("Loading cache history…", NOTE, { key: "history-loading" }));
    }
    if (historyError) {
      tail.push(ui.text("Could not load cache history.", NOTE, { key: "history-error" }));
    }
    return ui.col(MENU, { key: "cache-pill-menu" }, [
      ui.row(HEADING, { key: "cache-pill-heading" }, [
        // The title gives way first: the (i) keeps its place at the row's end.
        ui.text(
          MENU_HEADING,
          { ...TITLE, grow: 1, minW: 0, truncate: true },
          {
            key: "cache-pill-heading-title",
          },
        ),
        ui.button({
          key: "cache-pill-legend-toggle",
          icon: "info",
          label: LEGEND_LABEL,
          variant: "ghost",
          size: "small",
          pressed: legendOpen,
          onPress: view.Handler(() => {
            legendOpen = !legendOpen;
            host.fire();
          }),
        }),
      ]),
      legendOpen
        ? ui.col(
            LEGEND,
            { key: "cache-pill-legend", role: "group", label: LEGEND_GROUP },
            LEGEND_LINES.map((line, index) =>
              ui.text(line, NOTE, { key: `legend-${index}`, wrap: true }),
            ),
          )
        : null,
      ui.col(CHILDREN, { key: "cache-pill-children" }, [
        ...notices,
        ...childRows.map((child) =>
          rowNode(view, child.sessionId, true, safeTitle(child.label, UNTITLED_CHILD)),
        ),
      ]),
      ui.divider({ key: "cache-pill-divider" }),
      rowNode(view, sessionId, false, LOADING_SESSION),
      ...tail,
    ]);
  }

  return {
    show(props: ComposerPillProps): ComposerPillView {
      const sessionId = props.sessionId;
      watch(sessionId);
      attach();
      syncHistory(sessionId);
      // One instant and one reading for the whole frame: the clock is read once
      // (`…:609,:612`), and a second `query` could see an observation the label
      // did not.
      const nowMs = currentNow();
      const isSelected = selected(sessionId);
      const observed = isSelected ? observer.query(sessionId) : undefined;
      const result = readingOf(observed, sessionId, nowMs);
      armCountdown(countdownBoundary(sessionId, nowMs), nowMs);
      const mismatched = isSelected && mismatch(sessionId).status === "mismatched";
      const loading = isSelected && historyStatus === "loading" && result.percent === undefined;
      const hasError = isSelected && historyStatus === "error";
      // The composer truncates the pill; the title carries the whole state.
      const label = `${result.ttl.label} · ${
        loading ? LOADING_LABEL : result.cache.label
      }${result.warming ? WARMING_SEGMENT : ""}`;
      const tone = mismatched
        ? flashKey === sessionId
          ? ("warning" as const)
          : ("danger" as const)
        : (result.tone ?? (hasError ? ("warning" as const) : undefined));
      return {
        label,
        icon: hasError ? ICON_FAILED : ICON,
        ...(tone === undefined ? {} : { tone }),
        title: mismatched ? MISMATCH_DETAIL : label,
      };
    },

    renderMenu(view: View, props: ComposerPillProps): UiNode | null {
      watch(props.sessionId);
      attach();
      syncHistory(props.sessionId);
      // No `view.Memo` here: the host opens a tooltip by rebuilding it, and a
      // memo replays its cached node for the same version, so the dot's tooltip
      // could never open. The body is cheap to rebuild each frame.
      return menuBody(view, props);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      stopCountdown();
      clearFlash();
      for (const release of releases ?? []) release();
      releases = undefined;
      historyController?.abort();
      historyController = undefined;
      historyBatch = undefined;
      releaseChildren?.();
      releaseChildren = undefined;
      children = undefined;
      childrenSession = undefined;
      release?.();
      release = undefined;
      watched = undefined;
    },
  };
}
