/**
 * The seven contributions, registered in one place.
 *
 * Their placements are the ones the dashboard has always had, so a window
 * upgraded from the old bundle finds the strip where it was, the panel on the
 * same menu row and the cache pill above the same composer. Nothing here holds
 * state: each contribution renders from the surface, which the setup closure
 * owns for the window's lifetime.
 */
import { formatPercent } from "../../ui/format.js";
import { cacheShare } from "./model.js";
import { renderPanel } from "./panel.js";
import { renderSessionHeader } from "./session-header.js";
import { renderSettingsPage, SETTINGS_ENTRIES } from "./settings-page.js";
import { PANEL_ID, SETTINGS_PAGE_ID, type Surface } from "./surface.js";

/** The palette category both the command and its menu row live under. */
const COMMAND_ID = "open-dashboard";
const SLOT_ID = "session-quota";
const PILL_ID = "cache";

/** The tone a cache share takes: a hit is not a warning, a miss is. */
function cacheTone(share: number): Tone | undefined {
  if (share >= 90) return "success";
  if (share < 50) return "warning";
  return undefined;
}

/**
 * The pill above the composer: how much of this session's prompt came from
 * cache. It draws nothing until the session's own totals have arrived, so the
 * row never shows a placeholder it cannot keep.
 */
function cachePill(surface: Surface, props: ComposerPillProps): ComposerPillView | null {
  const read = surface.reads.session(props.sessionId);
  read.ensure();
  const share = cacheShare(read.data()?.ownSummary);
  if (share === undefined) return null;
  const label = `Cache ${formatPercent(share)}`;
  const tone = cacheTone(share);
  return {
    label,
    icon: "archive",
    ...(tone === undefined ? {} : { tone }),
    title: `${label} of this session's prompt tokens came from cache`,
  };
}

export function registerContributions(ctx: WindowContext, surface: Surface): void {
  // 6. The composer pill: pressing it opens the session and reveals the panel.
  const pill = ctx.AddComposerPill({
    id: PILL_ID,
    order: 10,
    show: (props) => cachePill(surface, props),
    run: (props) => {
      surface.openSessionPanel(props.sessionId);
    },
  });
  // The host calls a contribution's `show` again when its `Refresh` asks
  // (`opencode.d.ts:402-403`); the promise that a plugin's own signal re-calls
  // it is made for `ui.titlebarItem` only (`opencode.d.ts:7713`). So the pill
  // asks for its own redraw, or a share that arrives after the first frame —
  // or never answers at all — leaves the capsule empty for good.
  surface.onFire(() => {
    try {
      pill.Refresh();
    } catch {
      // A contribution the host already withdrew asks for nothing.
    }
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

  // 4. The palette command and its keybind-free row in Settings › Shortcuts.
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

  // 5. The session's panel menu: the same action, where a tab is opened.
  ctx.AddMenuItem({
    menu: "session.panel",
    id: COMMAND_ID,
    title: "Quota & Usage",
    description: "Quota, usage and provider limits",
    icon: "sliders",
    run: (target) => {
      surface.revealPanel(target);
    },
  });
}
