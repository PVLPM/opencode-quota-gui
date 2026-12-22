/**
 * The dashboard panel: the embedded 1.4.0 dashboard in the session side region.
 *
 * The page carries its own navigation, ranges and views, so the panel hands it
 * the whole region and draws nothing beside it. The embed's lifecycle is
 * `../embed/host.ts`; this module only asks it for an id and draws what it has.
 *
 * Everything that is not the page is one notice: a title, one sentence and one
 * button, from the table in the 1.5.0 plan. A host with no embed engine gets
 * the engine notice, a page still retrying keeps the loader, and a window too
 * narrow for the host to mount a panel embed says so and offers the dialog
 * instead (when the settings dialog exists).
 */
import { MESSAGE, NOTE, PANEL_BODY, TITLE } from "./design.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * The node key of the embedded page and of the frame that opens it.
 *
 * One key for both, so the frame that swapped a loader for the page is a
 * replacement of the same region rather than a second body beside it.
 */
const EMBED_PANEL = "dashboard-embed";

/** A notice's one button: its label and what the press does. */
interface NoticeAction {
  readonly label: string;
  readonly run: UiHandler;
}

function frame(node: UiNode): UiNode {
  return ui.col(PANEL_BODY, { key: EMBED_PANEL }, [node]);
}

function loader(): UiNode {
  return frame(ui.loader({ key: "embed", role: "status", label: "Opening the dashboard…" }));
}

/** The panel's whole body when the page cannot be drawn: title, sentence, button. */
function notice(title: string, sentence: string, action: NoticeAction | undefined): UiNode {
  return frame(
    ui.col(MESSAGE, [
      ui.text(title, TITLE),
      ui.text(sentence, NOTE),
      ...(action === undefined
        ? []
        : [
            ui.button({
              key: "notice-action",
              text: action.label,
              variant: "outline",
              size: "small",
              onPress: action.run,
            }),
          ]),
    ]),
  );
}

/**
 * The embedded 1.4.0 dashboard, or what stands in for it.
 *
 * `id()` starts the host's attempt when the panel is drawn and none runs, so
 * this render is also the one that lets a closed or failed page come back.
 */
export function renderPanel(surface: Surface, view: View, _props: PanelProps): UiNode {
  if (surface.layout.Narrow()) {
    // The host never mounts a panel embed in a narrow window
    // (`embeds/poll.rs:69` at v2.6.6), so the notice is the only honest body.
    const open = surface.openDashboardDialog;
    return notice(
      "Dashboard needs more room",
      "Open it in a dialog, or widen the window.",
      open === undefined
        ? undefined
        : {
            label: "Open dashboard",
            run: view.Handler(() => {
              open();
            }),
          },
    );
  }

  const embed = surface.embed;
  if (embed === undefined) {
    return notice("Dashboard unavailable", "OpenCode's browser engine is not available here.", {
      label: "Retry",
      run: view.Handler(() => {
        surface.retry();
      }),
    });
  }

  const id = embed.id();
  if (id !== undefined) {
    return frame(
      ui.embed({
        embed: id,
        label: "Quota & Usage dashboard",
        grow: 1,
        w: "full",
        h: "full",
      }),
    );
  }

  const state = embed.state();
  if (state !== "failed") {
    // Fetching the page, creating it, or waiting for the next retry: the
    // loader is the same while the host is trying.
    return loader();
  }

  const retry: NoticeAction = {
    label: "Retry",
    run: view.Handler(() => {
      embed.retry();
    }),
  };
  if (embed.failure() === "protocol") {
    return notice(
      "Restart OpenCode",
      "This window and the server run different versions of the plugin.",
      retry,
    );
  }
  if (embed.failure() === "unavailable") {
    return notice(
      "Dashboard unavailable",
      "OpenCode's browser engine is not available here.",
      retry,
    );
  }
  return notice("Dashboard could not be loaded", "The plugin's server did not answer.", retry);
}
