/**
 * The one object the window's contributions share.
 *
 * It owns the data layer's lifetime, the view state that outlives a mount, and
 * the two side effects a view asks for: a settings write and revealing the
 * panel. Renders receive it and stay pure — nothing in a render reads a service
 * or starts a read on its own. The one service they reach through it is the
 * window's zone offset, and only as the fallback for a payload that carries no
 * offset table of its own.
 *
 * It owns the charts' side of the same question too: `Theme` resolves every ink
 * once per theme change and `Images` decodes the figures
 * (`./charts/chart-palette.ts`), so a chart view is handed colours and an image
 * cache and never a service of its own.
 */
import type { AnalyticsDimension, UtcOffsetSpan } from "../../contracts/dashboard.js";
import type { RangeKey } from "../../contracts/ranges.js";
import { offsetFromSpans, type ZoneOffset } from "../../shared/date-format.js";
import type { BreakdownSort } from "../../ui/model-analytics.js";
import type { GuiData } from "../data/index.js";
import { type ChartPalettes, createChartPalette } from "./charts/chart-palette.js";
import {
  createSurfaceReads,
  createViewState,
  type PanelTab,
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
 * The window's chart inputs: the image cache, the redraw, and the theme's inks.
 *
 * It is everything a chart view takes when it is created — `{ images, fire }`
 * (`./charts/usage-step-chart-view.ts:86-91`) — plus the palette every frame hands
 * it, so a panel builds its views from one object and no view reaches a service
 * itself. The views' own lifetime is `createChartHost`'s
 * (`./charts/chart-host.ts`): which placements exist is the frame's answer, never
 * the window's, so the panel owns that registry and this surface owns the inks.
 */
export interface ChartWorkspace {
  /** The host's image cache: every figure is one `Images.FromSvg` (`opencode.d.ts:10687`). */
  readonly images: ImagesService;
  /** Asks the host to draw again: the surface's own redraw. */
  readonly fire: () => void;
  /** The chart inks of the theme in force, resolved once per theme change. */
  palette(): ChartPalettes;
  /** That snapshot's digest, which a view's version key carries. */
  version(): string;
  /** Stops following the theme. */
  dispose(): void;
}

export interface Surface {
  readonly reads: SurfaceReads;
  readonly state: ViewState;
  readonly layout: LayoutService;
  readonly tabs: TabsService;
  /** The host's sessions, when it exposes them: `revealPanel` needs one to open. */
  readonly sessions: SessionsService | undefined;
  /**
   * What a panel that draws charts needs from the window, or nothing on a host
   * that exposes no `Theme` or no `Images` — or whose theme cannot resolve an ink
   * at setup.
   *
   * Both are required and neither is stood in for: a figure is an image decoded
   * from inks the theme resolved (`./charts/chart-palette.ts`), so a window that
   * has one service and not the other draws no chart rather than a chart in
   * colours no theme chose, and a theme that throws when it is first asked leaves
   * the window with no chart rather than with a palette it never answered for.
   */
  readonly charts: ChartWorkspace | undefined;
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
  selectTab(tab: PanelTab): void;
  setRange(range: RangeKey): void;
  /** The dimension the Analytics tab groups the same steps by. */
  setDimension(dimension: AnalyticsDimension): void;
  /** The order the Analytics and Models rankings use at one level. */
  setSort(sort: BreakdownSort): void;
  /** Opens one project's drilldown level. */
  openProject(projectId: string): void;
  /** Opens one session inside the open project. */
  openSession(sessionId: string): void;
  /** Walks one level back: a session to its project, a project to the list. */
  drilldownBack(): void;
  toggleDetail(key: string): void;
  /** Re-reads on the user's behalf: the data layer's lifecycle plus these reads. */
  retry(): void;
  /** Writes one settings patch and remembers the outcome. */
  patch(values: SettingsPatch): void;
  hideCard(cardId: string, hidden: boolean): void;
  /** Opens the dashboard panel, for one session or for the routed one. */
  revealPanel(sessionId?: string): void;
  /** Opens the settings page. */
  openSettings(): void;
  /** Opens a session and reveals the panel in it — the composer pill's action. */
  openSessionPanel(sessionId: string): void;
  /**
   * Releases what this surface owns beyond the data layer: the charts' theme
   * subscriber, so a window that is going away leaves nothing connected.
   */
  dispose(): void;
}

/**
 * The redraw seam: the signal `ctx.CreateSignal()` makes, whose `Fire` adds one
 * to its version and asks the window to draw again.
 */
export interface RedrawSignal {
  Fire(): void;
}

export interface SurfaceOptions {
  readonly data: GuiData;
  readonly layout: LayoutService;
  readonly tabs: TabsService;
  /** Absent on a host without the service; revealing a panel then has no target. */
  readonly sessions?: SessionsService;
  /**
   * The theme, from `ctx.GetService("Theme")`.
   *
   * Absent on a host without it. Every chart ink is resolved through this one
   * service (`./charts/chart-palette.ts`), so no colour here was written by the
   * plugin: the theme answers each one, and the snapshot follows the theme.
   */
  readonly theme?: ThemeService;
  /**
   * The image cache, from `ctx.GetService("Images")`.
   *
   * Absent on a host without it: a chart figure is an `Images.FromSvg` image
   * (`opencode.d.ts:10687`), and there is no second way to draw one.
   */
  readonly images?: ImagesService;
  /** The window's own offset from UTC at `ms`, in seconds: `System.UtcOffset`. */
  readonly windowOffset: ZoneOffset;
  /** The plugin console's warning line, where a payload without a table is named. */
  readonly warn: (message: string) => void;
  readonly signal: RedrawSignal;
}

export function createSurface(options: SurfaceOptions): Surface {
  const state = createViewState();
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
   * version on moves with it, so a row opening or a second write failing with a
   * new reason reaches the subtree that draws it.
   */
  const touch = () => {
    state.revision += 1;
    fire();
  };
  // The charts' inks and the cache that decodes their figures. A host that
  // exposes one of the two services and not the other draws no chart: the inks
  // and the image are the same figure, and neither has a stand-in. Nor does a
  // theme that cannot resolve an ink at setup: the palette service answers
  // nothing then, and the window keeps its panel, its strip and its settings
  // page without a chart in them.
  const charts: ChartWorkspace | undefined =
    options.theme === undefined || options.images === undefined
      ? undefined
      : createChartWorkspace(options.theme, options.images, fire);
  const reads = createSurfaceReads(options.data, fire, () => state.range);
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
    reads.home.restart();
    reads.quota.restart();
  }

  const surface: Surface = {
    reads,
    state,
    layout: options.layout,
    tabs: options.tabs,
    sessions: options.sessions,
    charts,
    zoneOf,
    windowOffset: options.windowOffset,
    fire,

    onFire(listener) {
      redraws.add(listener);
      return () => {
        redraws.delete(listener);
      };
    },

    selectTab(tab) {
      if (state.tab === tab) return;
      state.tab = tab;
      touch();
    },

    setRange(range) {
      if (state.range === range) return;
      state.range = range;
      reads.restartRange();
      touch();
    },

    setDimension(dimension) {
      if (state.dimension === dimension) return;
      state.dimension = dimension;
      touch();
    },

    setSort(sort) {
      if (state.sort === sort) return;
      state.sort = sort;
      touch();
    },

    openProject(projectId) {
      if (state.drilldown.level === "project" && state.drilldown.projectId === projectId) return;
      state.drilldown = { level: "project", projectId };
      touch();
    },

    openSession(sessionId) {
      const { projectId } = state.drilldown;
      if (projectId === undefined) return;
      if (state.drilldown.level === "session" && state.drilldown.sessionId === sessionId) return;
      state.drilldown = { level: "session", projectId, sessionId };
      touch();
    },

    drilldownBack() {
      if (state.drilldown.level === "session") {
        state.drilldown = { level: "project", projectId: state.drilldown.projectId };
        touch();
        return;
      }
      if (state.drilldown.level === "project") {
        state.drilldown = { level: "projects" };
        touch();
      }
    },

    toggleDetail(key) {
      if (state.expanded[key] === true) delete state.expanded[key];
      else state.expanded[key] = true;
      touch();
    },

    retry() {
      options.data.retry();
      reads.quota.restart();
      reads.restartRange();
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
      // The routed session first, then a tab the user already has open, then
      // the newest listed one: a command or the settings page can ask for the
      // panel on the home screen, where nothing is routed.
      const sessions = options.sessions;
      const target =
        sessionId ?? sessions?.Routed()?.id ?? sessions?.Open()[0]?.id ?? sessions?.List()[0]?.id;
      if (target === undefined) return;
      options.layout.OpenPanel(PANEL_ID, { sessionId: target });
    },

    openSettings() {
      options.layout.OpenSettings(SETTINGS_PAGE_ID);
    },

    openSessionPanel(sessionId) {
      options.tabs.Open({ sessionId, focus: true });
      options.layout.OpenPanel(PANEL_ID, { sessionId });
    },

    dispose() {
      // The window's half is going away: the theme subscriber stops with it
      // rather than outliving the interface that read its snapshot.
      charts?.dispose();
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

/**
 * The chart inputs over one palette service, which the window keeps for its own
 * lifetime.
 *
 * `charts.dispose` is what releases that service, so the subscriber's lifetime is
 * the surface's: the surface is created once per window and disposed once with it
 * (`../init.ts`). A theme that cannot answer at setup leaves the service absent,
 * and this with it: the window then draws no chart, exactly as it does on a host
 * that exposes no `Theme` or no `Images`, and no subscriber outlives the attempt.
 */
function createChartWorkspace(
  theme: ThemeService,
  images: ImagesService,
  fire: () => void,
): ChartWorkspace | undefined {
  const palettes = createChartPalette({ theme, fire });
  if (palettes === undefined) return undefined;
  return {
    images,
    fire,
    palette: () => palettes.current(),
    version: () => palettes.digest(),
    dispose: () => palettes.dispose(),
  };
}
