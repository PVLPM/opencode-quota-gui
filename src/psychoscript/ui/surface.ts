/**
 * The one object the window's contributions share.
 *
 * It owns the data layer's lifetime, the view state that outlives a mount, and
 * the side effects a view asks for: a settings write and revealing the panel.
 * Renders receive it and stay pure — nothing in a render reads a service or
 * starts a read on its own. The one service they reach through it is the
 * window's zone offset, and only as the fallback for a payload that carries no
 * offset table of its own.
 */
import type { UtcOffsetSpan } from "../../contracts/dashboard.js";
import { offsetFromSpans, type ZoneOffset } from "../../shared/date-format.js";
import type { GuiData } from "../data/index.js";
import type { EmbedHost } from "../embed/host.js";
import {
  createSurfaceReads,
  createViewState,
  type SettingsPatch,
  type SurfaceReads,
  type ViewState,
} from "./state.js";

/** The panel's id: `Layout.OpenPanel` takes this one as the plugin's own. */
export const PANEL_ID = "dashboard";
/** The settings page's id: `Layout.OpenSettings` and the panel both open it. */
export const SETTINGS_PAGE_ID = "opencode-quota-gui";

const WRITE_FAILED = "The settings file did not accept the change.";
const ZONE_MISSING =
  "A dated payload carried no zone offsets, so its dates are drawn in this window's own zone. That server predates the field.";

/**
 * The window's clock, read at call time.
 *
 * It is the same seam the cache pill takes (`./cache-pill.ts:114-134`): the VM
 * schedules nothing here and owns no ticker, so a test moves time by moving the
 * reading. The strip needs no timer, so this interface carries none.
 */
interface SurfaceClock {
  now(): number;
}

/** The VM's own clock, read at call time so a faked clock is honoured. */
const SYSTEM_CLOCK: SurfaceClock = {
  now: () => Date.now(),
};

export interface Surface {
  readonly reads: SurfaceReads;
  readonly state: ViewState;
  readonly layout: LayoutService;
  readonly tabs: TabsService;
  /** The host's sessions, when it exposes them: `revealPanel` needs one to open. */
  readonly sessions: SessionsService | undefined;
  /**
   * The embedded 1.4.0 dashboard the panel draws.
   *
   * Absent on a host with no `Embeds` service or no embed engine, and the panel
   * then draws its unavailable notice (`./panel.ts`, `renderPanel`). It is the
   * whole page rather than a part of it: the dashboard's own navigation, ranges
   * and views live inside it, so the panel hands it the region.
   */
  readonly embed: EmbedHost | undefined;
  /**
   * The zone a payload's dates are written in.
   *
   * A payload's own `utcOffsets` is the host zone across every instant it dates,
   * which is what v1.4.0 formatted in. A payload from a server older than that
   * field carries none, so the window's own offset stands in — the one case where
   * a date follows the window — and the substitution is reported once rather
   * than silently per frame.
   */
  zoneOf(utcOffsets: readonly UtcOffsetSpan[] | undefined): ZoneOffset;
  /**
   * The window's own offset from UTC, and no warning.
   *
   * It is `System.UtcOffset` — the zone v1.4.0 formatted in — for a caller that
   * has no payload at all: the composer pill dates the cache observer's own
   * events, which never carry an offset table, so `zoneOf(undefined)` would
   * report a missing payload field that was never missing. A view that does draw
   * a payload keeps `zoneOf(payload.utcOffsets)`.
   */
  readonly windowOffset: ZoneOffset;
  /** Redraws every memo that reads from this surface. */
  readonly fire: () => void;
  /**
   * Runs `listener` on every redraw, and returns its release.
   *
   * It exists for a contribution the host re-calls only when asked: a pill's
   * `show` is re-called by `Contribution.Refresh` (`opencode.d.ts:402-403`), and
   * the contract promises a plugin's own signal nothing for it — that promise is
   * made for `ui.titlebarItem` only (`opencode.d.ts:7713`).
   */
  onFire(listener: () => void): () => void;
  /**
   * The event connection as the host last reported it, or nothing before the
   * first value (`./data/lifecycle.ts`).
   *
   * It is a reading rather than a listener so a render stays free of side
   * effects — the data layer asks for the frame each edge owes.
   */
  connected(): boolean | undefined;
  /**
   * The reconnect generation (`../data/lifecycle.ts`): a read started after it
   * is what can clear a stale mark.
   */
  reconnectEpoch(): number;
  /** The window's clock at this render. */
  now(): number;
  /** Re-reads on the user's behalf: the data layer's lifecycle plus these reads. */
  retry(): void;
  /** Writes one settings patch and remembers the outcome. */
  patch(values: SettingsPatch): void;
  hideCard(cardId: string, hidden: boolean): void;
  /**
   * Opens the dashboard panel, in one session's region or the routed one's.
   *
   * The route the panel stands on is not a part of this: it is kept as it is,
   * whichever caller asked, which is what 1.4.0's `revealDashboardPanel`
   * deliberately did — "reveals the dashboard tab without resetting the Panel's
   * internal route" (`74e8fcfd:src/native/panel-open.ts:6-14`).
   */
  revealPanel(sessionId?: string): void;
  /** Opens the settings page. */
  openSettings(): void;
  /**
   * Opens the full dashboard in a large dialog, at `path` when given.
   *
   * It is T7's surface: the settings page and the panel's narrow notice both
   * ask for it, and until it is provided the notice hides its button rather
   * than offering one that does nothing.
   */
  openDashboardDialog?: (path?: string) => void;
  /**
   * Opens a session and reveals the panel in it, on that session's own page —
   * the composer pill's action (`74e8fcfd:src/native/gui.tsx:163-170`).
   */
  openSessionPanel(sessionId: string): void;
}

/** The page's own session path, as its links write it (`src/ui/routing.ts:176-177`). */
function sessionPath(sessionId: string): string {
  return `/session/${encodeURIComponent(sessionId)}`;
}

/**
 * The redraw seam: the signal `ctx.CreateSignal()` makes, whose `Fire` adds one
 * to its version and asks the window to draw again.
 */
interface RedrawSignal {
  Fire(): void;
}

interface SurfaceOptions {
  readonly data: GuiData;
  readonly layout: LayoutService;
  readonly tabs: TabsService;
  /** Absent on a host without the service; revealing a panel then has no target. */
  readonly sessions?: SessionsService;
  /**
   * The embedded dashboard, from `../embed/host.js`.
   *
   * Absent on a host with no `Embeds` service or no embed engine. The setup
   * builds it from the same services the window already reads, so a window that
   * cannot embed loses nothing else.
   */
  readonly embed?: EmbedHost;
  /**
   * The dashboard dialog, once the window provides one (T7).
   *
   * The panel's narrow notice opens it; while it is absent the notice draws no
   * button, so nothing offers an action that does not exist.
   */
  readonly openDashboardDialog?: (path?: string) => void;
  /** The window's own offset from UTC at `ms`, in seconds: `System.UtcOffset`. */
  readonly windowOffset: ZoneOffset;
  /**
   * The render-time clock, absent on a test or host that supplies none. The
   * default reads `Date.now()` at call time, like the cache pill's
   * (`./cache-pill.ts:129-134`).
   */
  readonly clock?: SurfaceClock;
  /** The plugin console's warning line, where a payload without a table is named. */
  readonly warn: (message: string) => void;
  readonly signal: RedrawSignal;
}

export function createSurface(options: SurfaceOptions): Surface {
  const state = createViewState();
  const clock = options.clock ?? SYSTEM_CLOCK;
  const redraws = new Set<() => void>();
  const fire = () => {
    try {
      options.signal.Fire();
    } catch {
      // A redraw the window has gone away from is not an error a write or a
      // read should report, and a throw here would be an unobserved rejection.
    }
    for (const listener of [...redraws]) {
      try {
        listener();
      } catch {
        // One listener that cannot redraw never drops the others.
      }
    }
  };
  /**
   * Every change this surface makes to its own state: the revision the memos
   * version on moves with it, so a second write failing with a new reason
   * reaches the subtree that draws it.
   */
  const touch = () => {
    state.revision += 1;
    fire();
  };
  const reads = createSurfaceReads(options.data, fire);
  /** One report per window: a server that never sends a table is one fact. */
  let reportedMissingZone = false;
  const zoneOf: Surface["zoneOf"] = (utcOffsets) => {
    if (utcOffsets !== undefined && utcOffsets.length > 0) return offsetFromSpans(utcOffsets);
    if (!reportedMissingZone) {
      reportedMissingZone = true;
      try {
        options.warn(ZONE_MISSING);
      } catch {
        // A console that cannot take the line is not a reason to drop a date.
      }
    }
    return options.windowOffset;
  };

  function settle(promise: Promise<{ readonly ok: boolean }>, onDone: (ok: boolean) => void): void {
    state.write = { status: "saving" };
    touch();
    void promise.then(
      (outcome) => {
        // A settle that may arrive after the window's half is gone runs no
        // risk of a throw becoming an unobserved rejection.
        try {
          onDone(outcome.ok === true);
          touch();
        } catch {
          // The write's outcome is already the state's; a redraw is extra.
        }
      },
      () => {
        try {
          onDone(false);
          touch();
        } catch {
          // As above: a failed write is recorded before the redraw.
        }
      },
    );
  }

  /** A write's outcome, and the re-read it makes necessary. */
  function finish(ok: boolean, message?: string): void {
    state.write = ok ? { status: "idle" } : { status: "failed", message: message ?? WRITE_FAILED };
    // The server raises `settings.changed` on a successful write, which moves
    // the tokens; a restart keeps the window right even if that event is lost.
    reads.settings.restart();
    reads.quota.restart();
  }

  const surface: Surface = {
    reads,
    state,
    layout: options.layout,
    tabs: options.tabs,
    sessions: options.sessions,
    embed: options.embed,
    zoneOf,
    windowOffset: options.windowOffset,
    fire,

    onFire(listener) {
      redraws.add(listener);
      return () => {
        redraws.delete(listener);
      };
    },

    connected: () => options.data.connected(),

    reconnectEpoch: () => options.data.reconnectEpoch(),

    now: () => clock.now(),

    retry() {
      options.data.retry();
      // Health has no invalidation topic, so the token bump every retry makes
      // does not ask for it; 1.4.0's retry refreshed it explicitly, joining a
      // read already on its way (`74e8fcfd:src/native/panel-state.ts:138-151`,
      // `:285-288`). `refresh` is that rule.
      reads.health.refresh();
      reads.quota.restart();
      reads.settings.restart();
      state.write = { status: "idle" };
      touch();
    },

    patch(values) {
      const settings = reads.settings.data();
      if (settings === undefined) {
        state.write = { status: "failed", message: "Settings are not loaded yet." };
        touch();
        return;
      }
      settle(
        options.data.reads.read("saveSettings", {
          patch: values,
          expectedRevision: settings.revision,
        }),
        (ok) => {
          finish(ok);
        },
      );
    },

    hideCard(cardId, hidden) {
      const settings = reads.settings.data();
      if (settings === undefined) return;
      const current = settings.visibility.hiddenCards;
      const next = hidden
        ? [...current.filter((id) => id !== cardId), cardId]
        : current.filter((id) => id !== cardId);
      writeVisibility({ hiddenCards: next });
    },

    revealPanel(sessionId) {
      // The routed session first, then the first listed one: a command or the
      // settings page can ask for the panel on the home screen, where nothing is
      // routed, and 1.4.0 fell back to `list()[0]` there too
      // (`74e8fcfd:src/native/gui.tsx:114-118`). What `List()` orders by is the
      // host's business (`opencode.d.ts:9817-9821`), so this is the first it
      // lists and not "the newest"; the sessions of open tabs never stood in.
      const sessions = options.sessions;
      const target = sessionId ?? sessions?.Routed()?.id ?? sessions?.List()[0]?.id;
      if (target === undefined) return;
      // The panel is revealed and nothing else: the route it stands on is kept,
      // as 1.4.0's reveal did for every caller but the cache pill
      // (`74e8fcfd:src/native/panel-open.ts:6-14`).
      options.layout.OpenPanel(PANEL_ID, { sessionId: target });
    },

    openSettings() {
      options.layout.OpenSettings(SETTINGS_PAGE_ID);
    },

    ...(options.openDashboardDialog === undefined
      ? {}
      : { openDashboardDialog: options.openDashboardDialog }),

    openSessionPanel(sessionId) {
      // The pill's row names one session, so the panel it reveals opens that
      // session's page: the tab first, then the panel, then the page is told
      // where to go (`74e8fcfd:src/native/gui.tsx:163-170`). The path is the
      // page's own canonical form, so it parses back to the same route.
      options.tabs.Open({ sessionId, focus: true });
      options.layout.OpenPanel(PANEL_ID, { sessionId });
      options.embed?.navigate(sessionPath(sessionId));
    },
  };

  /** The visibility write both hide paths share; the row list it is not changing travels with it. */
  function writeVisibility(next: { hiddenCards: string[] }): void {
    const settings = reads.settings.data();
    if (settings === undefined) return;
    settle(
      options.data.reads.read("saveVisibility", {
        hiddenCards: next.hiddenCards,
        hiddenRows: settings.visibility.hiddenRows,
        expectedRevision: settings.revision,
      }),
      (ok) => {
        finish(ok);
      },
    );
  }

  return surface;
}
