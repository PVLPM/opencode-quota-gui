/**
 * The dashboard panel: the embedded 1.4.0 dashboard in the session side region.
 *
 * The page carries its own navigation, ranges and views, so the panel hands it
 * the whole region and draws nothing beside it. The embed's lifecycle is
 * `../embed/host.ts`; this module only asks it for an id and draws what it has.
 * A host with no embed engine gets a short notice instead of a native body.
 */
import { PANEL_BODY } from "./design.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * The node key of the embedded page and of the frame that opens it.
 *
 * One key for both, so the frame that swapped a loader for the page is a
 * replacement of the same region rather than a second body beside it.
 */
const EMBED_PANEL = "dashboard-embed";

/**
 * The embedded 1.4.0 dashboard, or nothing while the host is still building it.
 *
 * The panel's whole region is the page once the host has built it: the dashboard
 * carries its own navigation, ranges and views, so drawing the native topbar and
 * range bar beside it would be a second, disagreeing set of controls.
 */
function embedPanel(surface: Surface): UiNode | undefined {
  const embed = surface.embed;
  if (embed === undefined) return undefined;
  const id = embed.id();
  if (id !== undefined) {
    return ui.col(PANEL_BODY, { key: EMBED_PANEL }, [
      ui.embed({
        embed: id,
        label: "Quota & Usage dashboard",
        grow: 1,
        w: "full",
        h: "full",
      }),
    ]);
  }
  // Starting: the host is still building the surface.
  return embed.state() === "starting"
    ? ui.col(PANEL_BODY, { key: EMBED_PANEL }, [
        ui.loader({ key: "embed", role: "status", label: "Opening the dashboard." }),
      ])
    : undefined;
}

export function renderPanel(surface: Surface, _view: View, _props: PanelProps): UiNode {
  const embedded = embedPanel(surface);
  if (embedded !== undefined) return embedded;
  return ui.text("Dashboard unavailable");
}
