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
import { offsetFromSpans, type ZoneOffset } from "../../shared/date-format.js";
import type { BreakdownSort } from "../../ui/model-analytics.js";
import type { SortMode } from "../../ui/sorting.js";
import type { GuiData } from "../data/index.js";
import type { EmbedHost } from "../embed/host.js";
import { type ChartHost, type ChartView, createChartHost } from "./charts/chart-host.js";
import { type ChartPalettes, createChartPalette } from "./charts/chart-palette.js";
import { createRouteReads, createRouter, type RouteReads, type Router } from "./router.js";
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
 * The window's chart inputs: the image cache, the redraw, and the theme's inks.
 *
 * It is everything a chart view takes when it is created — `{ images, fire }`
 * (`./charts/usage-step-chart-view.ts:110-115`) — plus the palette every frame hands
 * it, so a panel builds its views from one object and no view reaches a service
 * itself. The views' own lifetime is `createChartHost`'s
 * (`./charts/chart-host.ts`): which placements exist is the frame's answer, so
 * the panel asks for the keys it draws and sweeps at the end of that frame, and
 * this surface holds the registries beside the inks and releases both with the
 * window.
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
  /**
   * A generation that moves whenever a chart's inspected step changes.
   *
   * The crosshair, the readout and the surface's accessible name are drawn from
   * the view's own state rather than from any read, so a panel memo whose
   * version does not cover this keeps a subtree that never shows them
   * (`./panel.ts`, `panelVersion`). Inclusive of the pointer and the keyboard.
   */
  interaction(): number;
  /** Records that a chart's inspected step moved, before the redraw it asks for. */
  noteInteraction(): void;
  /**
   * The views one family of placements draws, created on first ask.
   *
   * It is `createChartHost`'s registry (`./charts/chart-host.ts`): the frame
   * asks for a placement by its stable key and keeps the view it gets; the
   * family name only keeps two kinds of placement from sharing one registry.
   * `create` runs once per family, and the first caller's factory is the one
   * that answers, because a family draws one kind of view.
   */
  host<V extends ChartView>(family: string, create: (key: string) => V): ChartHost<V>;
  /**
   * Frees every view no frame asked for since the last call.
   *
   * Call it where the frame that asked for those placements ends: a card that
   * left the snapshot is a key nothing asked for, and its figure is released
   * here (`./charts/chart-host.ts`).
   */
  endFrame(): void;
  /** Stops following the theme and releases every chart view. */
  dispose(): void;
}

/**
 * The window's clock, read at call time.
 *
 * It is the same seam the cache pill takes (`./cache-pill.ts:114-134`): the VM
 * schedules nothing here and owns no ticker, so a test moves time by moving the
 * reading, and the strip recomputes on the next frame exactly as 1.4.0's did
 * (`74e8fcfd:src/ui/components/temporal-status.tsx:289`, `:369`, `:432`,
 * `:471`). The strip needs no timer, so this interface carries none.
 */
export interface SurfaceClock {
  now(): number;
}

/** The VM's own clock, read at call time so a faked clock is honoured. */
const SYSTEM_CLOCK: SurfaceClock = {
  now: () => Date.now(),
};

export interface Surface {
  readonly reads: SurfaceReads;
  readonly state: ViewState;
  /**
   * Where the panel stands, which two ranges its routes are read by, and the
   * walk back along the drilldown (`./router.ts`).
   *
   * It is a place rather than a control, which is why it is not part of
   * `state`: 1.4.0's Desktop window kept its route beside the reads that route
   * asked for (`74e8fcfd:src/native/navigation.ts:4-11`).
   */
  readonly router: Router;
  /**
   * What the drawn route asks the server for: the same list `ensureReads` acts
   * on, read by the panel's memo and by its stale mark (`./router.ts`).
   */
  readonly routeReads: RouteReads;
  /** Starts the reads the drawn route asks for, and none while the panel is hidden. */
  ensureReads(visible: boolean): void;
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
   * The embedded 1.4.0 dashboard the panel draws instead of its native body.
   *
   * Absent on a host with no `Embeds` service or no embed engine, and the panel
   * then draws its native routes (`./panel.ts`, `renderPanel`). It is the whole
   * page rather than a part of it: the dashboard's own navigation, ranges and
   * views live inside it, so the panel hands it the region.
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
  /** The dimension the Analytics tab groups the same steps by. */
  setDimension(dimension: AnalyticsDimension): void;
  /** The order the Analytics and Models rankings use at one level. */
  setSort(sort: BreakdownSort): void;
  /**
   * The order the Analytics tab's projects list uses.
   *
   * v1.4.0's `SortControl` kept it in the view's own signal
   * (`74e8fcfd:src/ui/views/home.tsx:128`, `src/ui/components/sort-control.tsx:7-25`),
   * so it is view state here and never a read.
   */
  setProjectSort(sort: SortMode): void;
  /**
   * One project-emphasis source changed: a project row's pointer, or the chart's
   * inspection.
   *
   * `undefined` clears that source. A live source also retains the id, which is
   * v1.4.0's hand-off from a row into the chart
   * (`74e8fcfd:src/ui/views/home.tsx:164-211`); clearing the last live source
   * releases the retained id with it (`:178-187`).
   */
  emphasizeProject(source: "pointer" | "chart", projectId: string | undefined): void;
  /** Clears every project-emphasis source, as leaving the home block did (`:213-217`, `:226-231`). */
  clearProjectEmphasis(): void;
  toggleDetail(key: string): void;
  /**
   * Pins open one provider's peak/off-peak detail in the Quota strip, or closes
   * it with `undefined` (`./state.ts`, `./temporal-strip.ts`).
   */
  setTemporalOpen(providerId: string | undefined): void;
  /**
   * The event connection as the host last reported it, or nothing before the
   * first value (`./data/lifecycle.ts`).
   *
   * The panel's topbar is its one reader: it names the transport while it is
   * not live and hides its retry while it is still opening
   * (`74e8fcfd:src/native/panel.tsx:195-196`, `:270`). It is a reading rather
   * than a listener so a render stays free of side effects — the data layer
   * asks for the frame each edge owes.
   */
  connected(): boolean | undefined;
  /**
   * The reconnect generation (`../data/lifecycle.ts`): the topbar keeps its
   * stale mark up until a read started after this number lands, as 1.4.0's
   * `isStaleAfterReconnect` did
   * (`74e8fcfd:src/ui/view-model.ts:233-241`, `src/native/panel-state.ts:260-261`).
   */
  reconnectEpoch(): number;
  /**
   * The window's clock at this render: the strip evaluates its phases,
   * grouping and countdowns from it, as 1.4.0's own `Date.now()` calls did
   * (`74e8fcfd:src/ui/components/temporal-status.tsx:289`, `:369`, `:432`,
   * `:471`).
   */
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
   * internal route" (`74e8fcfd:src/native/panel-open.ts:6-14`). The header marks
   * and the `session.panel` row reach it with the session they stand for
   * (`74e8fcfd:src/native/gui.tsx:200`, `:240-246`), and the palette command and
   * the settings page reach it with none; only the cache pill navigates as well
   * (`openSessionPanel`).
   */
  revealPanel(sessionId?: string): void;
  /** Opens the settings page. */
  openSettings(): void;
  /**
   * Opens a session and reveals the panel in it, on that session's own page —
   * the composer pill's action (`74e8fcfd:src/native/gui.tsx:163-170`: navigate
   * to `/session/<id>`, then reveal the panel).
   */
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
  /**
   * The embedded dashboard, from `../embed/host.js`.
   *
   * Absent on a host with no `Embeds` service or no embed engine. The setup
   * builds it from the same services the window already reads, so a window that
   * cannot embed loses nothing else.
   */
  readonly embed?: EmbedHost;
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
  // The place the panel stands in, and the two ranges it reads by. It is created
  // before the reads because every request is made for the range it holds. A
  // move off the Quota route takes the strip's pinned detail with it, as 1.4.0's
  // `Show` unmounted the chips and the disclosure each kept
  // (`74e8fcfd:src/native/panel.tsx:328-335`).
  const router = createRouter({
    touch: () => {
      if (router.route().name !== "quota") state.temporalOpen = undefined;
      touch();
    },
  });
  const reads = createSurfaceReads(
    options.data,
    fire,
    () => router.range(),
    // The one route whose body draws the home answer's projects; off it the same
    // answer is the status line's alone (see `createSurfaceReads`, `state.ts`).
    () => router.route().name === "analytics",
  );
  const routeReads: RouteReads = createRouteReads({
    reads,
    router,
    dimension: () => state.dimension,
  });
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
    router,
    routeReads,
    ensureReads: (visible) => routeReads.ensure(visible),
    layout: options.layout,
    tabs: options.tabs,
    sessions: options.sessions,
    charts,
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

    setProjectSort(sort) {
      if (state.projectSort === sort) return;
      state.projectSort = sort;
      touch();
    },

    emphasizeProject(source, projectId) {
      const key = source === "pointer" ? "projectPointer" : "projectChart";
      if (state[key] === projectId) return;
      state[key] = projectId;
      // A live source carries the id across a hand-off; the chart's departure
      // releases it when no other source is live, which is v1.4.0's
      // `activateProject` and `releaseRetainedIfIdle`
      // (`74e8fcfd:src/ui/views/home.tsx:164-187`, `:201-211`).
      //
      // A row's departure is not the same signal: 1.4.0 kept the id when the
      // pointer's related target was the chart (`:189-193`, `:159-162`), and
      // contract 1.21 reports no related target (`opencode.d.ts:437-443`), so a
      // row's departure cannot tell a hand-off from a walk into empty space. It
      // clears its own source and leaves the id for the chart's arrival or for
      // the block's departure, which is the boundary the view's root drew
      // (`:213-217`, `:226-231`; `./analytics-home.ts`).
      if (projectId !== undefined) state.projectRetained = projectId;
      else if (source === "chart" && state.projectPointer === undefined) {
        state.projectRetained = undefined;
      }
      touch();
    },

    clearProjectEmphasis() {
      if (
        state.projectPointer === undefined &&
        state.projectChart === undefined &&
        state.projectRetained === undefined
      ) {
        return;
      }
      state.projectPointer = undefined;
      state.projectChart = undefined;
      state.projectRetained = undefined;
      touch();
    },

    toggleDetail(key) {
      if (state.expanded[key] === true) delete state.expanded[key];
      else state.expanded[key] = true;
      touch();
    },

    setTemporalOpen(providerId) {
      if (state.temporalOpen === providerId) return;
      state.temporalOpen = providerId;
      touch();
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

    openSessionPanel(sessionId) {
      // The pill's row names one session, so the panel it reveals opens that
      // session's page — the route 1.4.0's pill navigated to before revealing
      // (`74e8fcfd:src/native/gui.tsx:163-170`).
      router.open({ name: "session", sessionId });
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
  // One registry per family, kept here so it is released with the surface: a
  // window that goes away leaves no image held by a chart it can no longer
  // draw (`./charts/chart-host.ts:96-102`).
  const hosts = new Map<string, ChartHost<ChartView>>();
  /** How many inspection moves this window's charts have made. */
  let interactions = 0;
  return {
    images,
    fire,
    palette: () => palettes.current(),
    version: () => palettes.digest(),
    interaction: () => interactions,
    noteInteraction() {
      interactions += 1;
    },
    host<V extends ChartView>(family: string, create: (key: string) => V): ChartHost<V> {
      const existing = hosts.get(family);
      if (existing !== undefined) return existing as unknown as ChartHost<V>;
      const created = createChartHost<V>({ create });
      hosts.set(family, created as unknown as ChartHost<ChartView>);
      return created;
    },
    endFrame() {
      for (const host of hosts.values()) host.sweep();
    },
    dispose() {
      for (const host of hosts.values()) host.dispose();
      hosts.clear();
      palettes.dispose();
    },
  };
}
