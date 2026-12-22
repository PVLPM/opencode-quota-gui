/**
 * Settings › Quota & analytics.
 *
 * One row, as 1.4.0 had one search entry: the page itself, with a button that
 * opens the full settings view. That view is the embedded 1.4.0 dashboard at
 * `/settings`, drawn in a dialog (`./contributions.ts`): the host does not
 * mount embeds on a Settings page (`embeds/poll.rs:71` at v2.6.6), and a dialog
 * has no such condition, so the dialog is where the whole page can live.
 *
 * The row carries `SETTINGS_PAGE_ID`, the id the page's one search entry names,
 * because settings search scrolls to the `ui.settingsRow` whose id it matches.
 */
import { SETTINGS_PAGE_ID, type Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * The page's search entries: the page itself, with the legacy keyword set
 * unchanged, so a search that found this page before still finds it.
 */
export const SETTINGS_ENTRIES: SettingEntry[] = [
  {
    id: SETTINGS_PAGE_ID,
    title: "Quota & analytics",
    description: "Shared product settings for quota cards, analytics and the web dashboard",
    keywords:
      "quota providers analytics visibility order temporal pricing web dashboard enabled port",
  },
];

/**
 * The list is the whole page: the host scrolls and pads it, and a scroller or a
 * growing box of our own has no height in there, so its row would not show.
 */
export function renderSettingsPage(surface: Surface, view: View): UiNode {
  const open = surface.openDashboardDialog;
  return ui.settingsList({ key: "page" }, [
    ui.settingsRow(
      {
        id: SETTINGS_PAGE_ID,
        title: "Quota & analytics",
        description: "Shared product settings for quota cards, analytics and the web dashboard",
      },
      open === undefined
        ? null
        : ui.button({
            key: "open-settings",
            text: "Open settings",
            icon: "sliders",
            variant: "outline",
            size: "small",
            onPress: view.Handler(() => {
              open("/settings");
            }),
          }),
    ),
  ]);
}
