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
 * its child sessions above it oldest first — and, under each row, the state,
 * expiry, basis and share lines the hover bubble used to carry. What is *not*
 * ported is the popup-wide hover overlay: it anchored itself to measured DOM
 * rectangles, which this contract's nodes cannot give a plugin, and the host
 * owns the popover's frame instead.
 */
import type { CacheObserverClassification } from "../../shared/cache-observer.js";
import type {
  CacheObserverChildrenSnapshot,
  CacheObserverModelMismatch,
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
  nextCountdownBoundary,
  presentation,
  safeSegment,
  safeTitle,
  sessionModel,
  WARMING_SEGMENT,
  WARMING_SPOKEN,
} from "./cache-pill-model.js";
import { HINT, LABEL, NOTE, SUBTITLE, TITLE, VALUE_LINE } from "./design.js";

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
 * (`74e8fcfd:src/native/cache-composer-pill.tsx:712`). The host's catalog
 * publishes neither name — it has `archive` and `circle-exclamation` — and a
 * name it does not know draws the plus glyph, so the pair maps onto those.
 */
const ICON = "archive";
const ICON_FAILED = "circle-exclamation";

/** What the label shows in place of the share while the history read runs. */
const LOADING_LABEL = "Cache · Loading…";
/** The main row's title until the observer knows the session's own. */
const LOADING_SESSION = "Loading session…";
/** A child row's title until its label arrives. */
const UNTITLED_CHILD = "Untitled child session";
/** The legend's own name, which v1.4.0 put on its fieldset. */
const LEGEND_GROUP = "Cache status legend";

/* The menu's own layout: 1.4.0's popover, in the host's nodes. ------------- */

/** The popover's column: v1.4.0's 380 px popover, capped instead of fixed. */
const MENU: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, maxW: 320 });
/** The heading row: the title, then the `(i)` that opens the legend. */
const HEADING: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, align: "center" });
/** The legend: one weak line per caveat, inset from the heading. */
const LEGEND: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  pad: 6,
  radius: 6,
  fill: "surface-1",
});
/** The child rows' column, above the divider. */
const CHILDREN: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4 });
/** One row: its dot, then its body. */
const ROW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, align: "start", minW: 0 });
/** The press target: everything but the dot, which explains the row. */
const ROW_BODY: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 2,
  grow: 1,
  minW: 0,
  pad: 2,
  radius: 5,
  cursor: "pointer",
  hover: "surface-hover",
  press: "surface-press",
});
/** The row's name line: agent, title, then its model under them. */
const ROW_NAME: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, align: "center", minW: 0 });
/** The row's figures: `TTL ~4:30 · 98.70% · Hit`. */
const ROW_METRICS: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 0, align: "center" });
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
   * reading it happened to take (`74e8fcfd:src/native/cache-composer-pill.tsx:640-652`):
   * a frame timer that fires a millisecond early would otherwise compute the
   * same whole second, arm a zero-delay timer, and spin.
   */
  let floorMs: number | undefined;
  /** Whether the heading's `(i)` legend is open. */
  let legendOpen = false;
  /**
   * Every state this pill holds, counted. The popover's memo versions on it:
   * `Contribution.Refresh` re-calls `show` and never the menu
   * (`opencode.d.ts:402-403`), so a tick or a new observation has to move the
   * version or the popover keeps the rows it was built with.
   */
  let revision = 0;
  /**
   * Whether a subscription is being made.
   *
   * Both `subscribe` and `subscribeChildren` can notify synchronously while they
   * attach — a buffered model event, or the snapshot a watcher already holds
   * (`src/shared/cache-observer-runtime.ts:1318-1327`) — and a frame asked for
   * from inside the frame that is drawing is a re-entry, not a redraw. The
   * revision still moves, so the version the caller computes after `watch` is
   * the new one.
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
    watched = sessionId;
    historyStatus = "idle";
    revision += 1;
    if (sessionId === "") return;
    subscribing = true;
    try {
      release = observer.subscribe(sessionId, () => {
        revision += 1;
        if (!subscribing) host.fire();
      });
    } catch {
      // An observer that refuses the session leaves the next frame to retry.
      release = undefined;
    } finally {
      subscribing = false;
    }
    ensureHistory(sessionId);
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
        revision += 1;
        if (!subscribing) host.fire();
      });
    } catch {
      releaseChildren = undefined;
    } finally {
      subscribing = false;
    }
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
      revision += 1;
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
   * Forgets the history read once its session no longer needs one.
   *
   * v1.4.0 recomputed its demand — every watched session with no usable share —
   * on every frame, and the coordinator wrote `ready` as soon as that list came
   * back empty (`74e8fcfd:src/native/cache-composer-pill.tsx:600-605`). `ready`
   * is what `hasError` reads (`…:705,:717-719`), so a failed read is over the
   * moment a live share arrives; without it one failed bootstrap kept the
   * warning icon, the warning tone and the "Could not load cache history." line
   * for the rest of the session, however fresh the share the pill then drew.
   */
  function settleHistoryIfShared(sessionId: string): void {
    if (historyStatus === "ready" || !selected(sessionId)) return;
    if (observer.query(sessionId)?.primaryCacheReadRatio === undefined) return;
    historyStatus = "ready";
    // The popover draws the same read as a notice under its rows, and its memo
    // versions on this revision: without the bump the line outlives the read.
    revision += 1;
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
        revision += 1;
        host.fire();
      },
      Math.max(0, boundary - now),
    );
  }

  /**
   * One row of the popover.
   *
   * v1.4.0 drew a status dot, the session's agent, title and model, its figures,
   * and — in the hover bubble the dot and the figures shared — the state,
   * expiry, basis and share lines (`…:891-1052`). The lines are in the row here:
   * the host owns the popover, and a node anchor cannot measure a bubble.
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
    const model = sessionModel(meta);
    const busy = child && observer.status(sessionId) === "busy";
    const detail = mainMismatch ? MISMATCH_DETAIL : result.detail;
    const lines = [detail, result.expiry, result.basis, result.source].filter(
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
      agent === undefined ? null : ui.text(agent, SUBTITLE, { key: `agent-${sessionId}` }),
      ui.text(title, LABEL, {
        key: `title-${sessionId}`,
        grow: 1,
        truncate: true,
      }),
    ];
    return ui.row(ROW, { key: `row-${sessionId}`, align: "start" }, [
      ui.box({
        ...DOT,
        key: `dot-${sessionId}`,
        fill: toneInk(tone),
        role: "img",
        label: detail === undefined ? "Cache observation unknown" : `Cache details for ${title}`,
      }),
      ui.col(
        ROW_BODY,
        {
          key: `body-${sessionId}`,
          role: "button",
          label: spoken.join(" "),
          onPress: view.Handler(() => {
            host.openSession(sessionId);
          }),
        },
        [
          ui.row(ROW_NAME, { key: `name-${sessionId}` }, name),
          model === undefined ? null : ui.text(model, HINT, { key: `model-${sessionId}` }),
          ui.row(ROW_METRICS, { key: `metrics-${sessionId}` }, [
            ui.text(result.ttl.short, result.ttl.expired ? HINT : VALUE_LINE, {
              key: `ttl-${sessionId}`,
            }),
            ui.text(
              ` · ${result.cache.short}${result.warming ? WARMING_SEGMENT : ""}`,
              VALUE_LINE,
              { key: `share-${sessionId}` },
            ),
          ]),
          ...lines.map((line, index) =>
            ui.text(line, index === 0 ? LABEL : NOTE, {
              key: `line-${index}-${sessionId}`,
              wrap: true,
            }),
          ),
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
        ui.text(MENU_HEADING, TITLE, { key: "cache-pill-heading-title", grow: 1 }),
        ui.button({
          key: "cache-pill-legend-toggle",
          icon: "info",
          label: LEGEND_LABEL,
          variant: "ghost",
          size: "small",
          pressed: legendOpen,
          onPress: view.Handler(() => {
            legendOpen = !legendOpen;
            revision += 1;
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
      settleHistoryIfShared(sessionId);
      const isSelected = selected(sessionId);
      // One reading, shared by the label and the countdown: a second `query`
      // could see an observation the label did not.
      const observed = isSelected ? observer.query(sessionId) : undefined;
      const result = readingOf(observed, sessionId, currentNow());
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

    renderMenu(view: View, props: ComposerPillProps): UiNode | null {
      watch(props.sessionId);
      settleHistoryIfShared(props.sessionId);
      // The legend's own state is part of the frame: a press that opened it
      // cannot reach the memo through `show`.
      const version = `${props.sessionId}|${revision}|${legendOpen ? "legend" : "-"}`;
      return view.Memo("cache-pill-menu", version, () => menuBody(view, props));
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      stopCountdown();
      historyController?.abort();
      historyController = undefined;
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
