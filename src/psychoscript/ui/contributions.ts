/**
 * The window's contributions, registered in one place.
 *
 * Their placements are the ones the dashboard has always had, so a window
 * upgraded from the old bundle finds the strip where it was, the panel on the
 * same menu row and the cache pill above the same composer. Nothing here holds
 * view state: each contribution renders from the surface, and the one object
 * that does hold state — the cache pill — keeps it for the window's lifetime
 * and releases it with the window.
 *
 * The cache observer is an argument rather than a service: it is the window's
 * own runtime (`GuiData.cacheObserver`), created by the setup that creates the
 * surface, and no host service answers the same question. The settings dialog's
 * embedded dashboard is one too: the window entry owns its lifetime, because it
 * is the list every data-layer report is fanned out over (`../init.ts`).
 */
import type { CacheObserverRuntime } from "../../shared/cache-observer-runtime.js";
import type { EmbedHost } from "../embed/host.js";
import { CACHE_PILL_ID, CACHE_PILL_ORDER, createCachePill } from "./cache-pill.js";
import { renderEmbedBody, renderPanel } from "./panel.js";
import { releasePeakTimer, renderSessionHeader } from "./session-header.js";
import { renderSettingsPage, SETTINGS_ENTRIES } from "./settings-page.js";
import { DASHBOARD_DIALOG_ID, PANEL_ID, SETTINGS_PAGE_ID, type Surface } from "./surface.js";

/** The palette category both the command and its menu row live under. */
const COMMAND_ID = "open-dashboard";
const SLOT_ID = "session-quota";

/**
 * The settings dialog's embedded dashboard, owned by the window entry.
 *
 * The entry keeps the host list every report is fanned out over, so the dialog
 * asks it for the host instead of holding one of its own.
 */
export interface DashboardDialog {
  /**
   * The dialog's host, or nothing before its first open and after a dismiss.
   *
   * A read only: the render draws what the entry holds, and creating a host
   * from a frame would leave a hidden embed behind that nothing closes.
   */
  embed(): EmbedHost | undefined;
  /** Releases the host when the dialog is dismissed. */
  close(): void;
}

export function registerContributions(
  ctx: WindowContext,
  surface: Surface,
  cacheObserver: CacheObserverRuntime,
  dashboardDialog: DashboardDialog,
): void {
  // 6. The composer pill: v1.4.0's cache observation, read from the window's own
  // runtime (`src/psychoscript/ui/cache-pill.ts`). Its rows open sessions, so
  // the pill needs no `run`: the host ignores one beside a `renderMenu`
  // (`opencode.d.ts:7766-7768`) and a press opens the popover instead.
  //
  // The reduced-motion preference comes from the app service, because the
  // capsule's `show` receives no `View`: 1.4.0 asked `matchMedia` in its
  // mismatch listener (`74e8fcfd:src/native/cache-composer-pill.tsx:363-371`),
  // and `App.ReducedMotion()` is this host's answer to the same question —
  // system preference, app setting and `--reduced-motion`
  // (`opencode.d.ts:10191-10194`, `opencode.d.ts:11034-11035`).
  const app = ctx.GetService("App");
  const cache = createCachePill(
    {
      // The routed session is the host's own record; a host without `Sessions`
      // routes nothing, and the pill then reads the session it is asked about.
      routed: () => surface.sessions?.Routed()?.id,
      // Wall-clock times follow the window's zone, as v1.4.0's did. The pill
      // dates the cache observer's own events, which carry no offset table, so
      // it asks for the window's offset itself rather than through `zoneOf` —
      // a payload that never had the field is not a payload missing it
      // (`src/psychoscript/ui/surface.ts:139-160`).
      zoneOffset: () => surface.windowOffset,
      reducedMotion: () => app.ReducedMotion(),
      fire: surface.fire,
      openSession: (sessionId) => surface.openSessionPanel(sessionId),
    },
    cacheObserver,
  );
  const pill = ctx.AddComposerPill({
    id: CACHE_PILL_ID,
    order: CACHE_PILL_ORDER,
    show: (props) => cache.show(props),
    renderMenu: (view, props) => cache.renderMenu(view, props),
  });
  // The host calls a contribution's `show` again when its `Refresh` asks
  // (`opencode.d.ts:402-403`); the promise that a plugin's own signal re-calls
  // it is made for `ui.titlebarItem` only (`opencode.d.ts:7713`). So the pill
  // asks for its own redraw on every frame the surface draws, which is how an
  // observation, a status change and the countdown's tick reach the capsule.
  surface.onFire(() => {
    try {
      pill.Refresh();
    } catch {
      // A contribution the host already withdrew asks for nothing.
    }
  });
  ctx.Disposing.Connect(() => {
    cache.dispose();
    // The strip's one peak timer outlives a frame, so it is released with the
    // window rather than left to fire into a redraw nobody reads.
    releasePeakTimer(surface);
  });

  // 1. The session header strip, at the end of the header the host documents.
  ctx.AddSlot({
    id: SLOT_ID,
    at: "session.header",
    order: 9,
    render: (view, props) => renderSessionHeader(surface, view, props),
  });

  // 2. The panel. `pane` is left out: the side region is where it belongs.
  ctx.AddPanel({
    id: PANEL_ID,
    title: "Quota & Usage",
    description: "Quota, token usage and provider limits",
    icon: "sliders",
    order: 10,
    mobile: { title: "Quota & Usage", order: 20, kind: "menu", icon: "sliders" },
    render: (view, props) => renderPanel(surface, view, props),
  });

  // 3. The settings page, with the entry ids its rows carry.
  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID,
    title: "Quota & analytics",
    description: "Quota cards, analytics and the web dashboard read one settings file",
    icon: "sliders",
    entries: SETTINGS_ENTRIES,
    render: (view) => renderSettingsPage(surface, view),
  });

  // 4. The settings dialog: 1.4.0's full settings view as an embed, the row's
  // button and the panel's narrow notice open it. A dialog embed is mounted at
  // any window width (`embeds/poll.rs:62-63` at v2.6.6), so unlike the panel it
  // draws no narrow notice. Its host is the window entry's, created on the
  // first open and released here on a dismiss.
  ctx.AddDialog({
    id: DASHBOARD_DIALOG_ID,
    title: "Quota & Usage",
    size: "x-large",
    render: (view) =>
      renderEmbedBody(surface, view, dashboardDialog.embed(), "Quota & Usage settings"),
    onDismiss: () => {
      dashboardDialog.close();
    },
  });

  // 5. The palette command and its keybind-free row in Settings › Shortcuts.
  ctx.AddCommand({
    id: COMMAND_ID,
    title: "Open dashboard panel",
    description: "Show quota, usage and provider limits in the side region",
    keywords: "dashboard quota analytics models providers limits usage panel",
    section: "navigation",
    group: "Navigation",
    run: () => {
      surface.revealPanel();
    },
  });

  // 6. The session's panel menu: the same action, in the session's own region.
  // 1.4.0's row ran `openDashboardPanel(ctx)` with no session — the routed one,
  // else the first listed one — and navigated nowhere
  // (`74e8fcfd:src/native/gui.tsx:240-246`). The session the host hands the row
  // is not what it opens on.
  ctx.AddMenuItem({
    menu: "session.panel",
    id: COMMAND_ID,
    title: "Quota & Usage",
    description: "Quota, usage and provider limits",
    icon: "sliders",
    run: () => {
      surface.revealPanel();
    },
  });
}
