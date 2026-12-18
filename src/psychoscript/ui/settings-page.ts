/**
 * Settings › Quota & analytics.
 *
 * The page renders the same settings file the panel reads, through the same
 * write path, with the app's own settings rows so search can reveal a control
 * by its id. Every entry below names a `ui.settingsRow` this page draws — a
 * test asserts it, because an entry whose id no row carries reveals nothing.
 *
 * It is also the only surface that carries those ids, and the only one that
 * draws the controls: 1.4.0 kept display and visibility on this page and nowhere
 * else (`74e8fcfd:src/ui/views/settings.tsx:361-410`), so the panel draws none of
 * them and a search result has nowhere else to land.
 */
import type { JsonValue, SettingsSnapshot } from "../../contracts/dashboard.js";
import {
  booleanValue,
  CONTROL_IDS,
  detailRow,
  displaySection,
  labelStyleRow,
  percentModeRow,
  visibilityList,
} from "./controls.js";
import { HINT, LINE, MESSAGE, NOTE, SECTION, STACK, SUBTITLE, TITLE } from "./design.js";
import { SETTINGS_PAGE_ID, type Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

const ROW_ID = {
  page: SETTINGS_PAGE_ID,
  labelStyle: CONTROL_IDS.labelStyle,
  notifications: CONTROL_IDS.notifications,
  webDashboard: CONTROL_IDS.webDashboard,
} as const;

const BODY: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 16, pad: 4, scrollY: true, grow: 1 });

/**
 * The page's search entries. The first one is the page itself and carries the
 * legacy keyword set unchanged, so a search that found this page before still
 * finds it.
 */
export const SETTINGS_ENTRIES: SettingEntry[] = [
  {
    id: ROW_ID.page,
    title: "Quota & analytics",
    description: "Shared product settings for quota cards, analytics and the web dashboard",
    keywords:
      "quota providers analytics visibility order temporal pricing web dashboard enabled port",
  },
  {
    id: CONTROL_IDS.percentMode,
    title: "Percent shown",
    description: "Whether a quota percentage counts what is used or what is left",
    keywords: "percent used remaining quota cards display",
  },
  {
    id: ROW_ID.labelStyle,
    title: "Percent label",
    description: "Whether a percent is named or left bare beside its row",
    keywords: "percent label word bare quota display",
  },
  {
    id: CONTROL_IDS.detail,
    title: "Accounting detail",
    description: "Every token category per row, or the total only",
    keywords: "accounting detail tokens categories cost usage",
  },
  {
    id: ROW_ID.notifications,
    title: "Quota alerts",
    description: "System notifications when a quota gets low, runs out or recovers",
    keywords: "notifications alerts toast low exhausted reset recovery",
  },
  {
    id: ROW_ID.webDashboard,
    title: "Web dashboard",
    description: "The browser dashboard the plugin serves while OpenCode runs",
    keywords: "web dashboard enabled port http browser analytics",
  },
  {
    id: CONTROL_IDS.visibility,
    title: "Provider visibility",
    description: "Which provider cards draw on the panel and in the session header",
    keywords: "visibility hidden providers cards rows show hide order",
  },
];

/** The notification policy as an object, so a switch can flip just `enabled`. */
function notificationPolicy(
  settings: SettingsSnapshot | undefined,
): Record<string, JsonValue> | undefined {
  const value = settings?.values.nativeQuotaNotifications;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  // SAFETY: the three checks above are the whole shape a policy is written
  // with — the server rejects anything else as `invalid-setting` — and the
  // switch spreads the object back, so only `enabled` is ever replaced.
  return value as Record<string, JsonValue>;
}

function pageRow(surface: Surface, view: View): UiNode {
  return ui.settingsList({ key: "page" }, [
    ui.settingsRow(
      {
        id: ROW_ID.page,
        title: "Quota & analytics",
        description: "Shared product settings for quota cards, analytics and the web dashboard",
      },
      ui.button({
        key: "open-dashboard",
        text: "Open dashboard",
        icon: "sliders",
        variant: "outline",
        size: "small",
        onPress: view.Handler(() => {
          surface.revealPanel();
        }),
      }),
    ),
  ]);
}

function alertsList(surface: Surface, view: View, settings: SettingsSnapshot): UiNode {
  const policy = notificationPolicy(settings);
  return ui.col(SECTION, [
    ui.text("Alerts", TITLE),
    ui.settingsList({ key: "alerts" }, [
      ui.settingsRow(
        {
          id: ROW_ID.notifications,
          title: "Quota alerts",
          description:
            policy === undefined
              ? "This settings file carries no notification policy to switch."
              : "System notifications when a quota gets low, runs out or recovers.",
        },
        ui.switch({
          key: "notifications",
          checked: policy?.enabled === true,
          disabled: policy === undefined,
          label: "Quota alerts",
          onChange: view.Handler((event) => {
            if (policy === undefined) return;
            surface.patch({
              nativeQuotaNotifications: { ...policy, enabled: event.checked === true },
            });
          }),
        }),
      ),
    ]),
  ]);
}

function dashboardList(surface: Surface, view: View, settings: SettingsSnapshot): UiNode {
  return ui.col(SECTION, [
    ui.text("Web dashboard", TITLE),
    ui.settingsList({ key: "web" }, [
      ui.settingsRow(
        {
          id: ROW_ID.webDashboard,
          title: "Web dashboard",
          description: "Serve the dashboard in a browser while OpenCode runs.",
        },
        ui.switch({
          key: "web-enabled",
          checked: booleanValue(settings, "dashboard.enabled"),
          label: "Web dashboard",
          onChange: view.Handler((event) => {
            surface.patch({ "dashboard.enabled": event.checked === true });
          }),
        }),
      ),
    ]),
    ui.text(settings.dashboard.url, HINT, { selectable: true }),
  ]);
}

export function renderSettingsPage(surface: Surface, view: View): UiNode {
  surface.reads.settings.ensure();
  // The visibility list draws the quota answer's cards; it asks for that read
  // where it is drawn, and the version below carries it so the list redraws.
  surface.reads.quota.ensure();

  const settings = surface.reads.settings.data();
  const failure = surface.reads.settings.failure();
  const write = surface.state.write;
  // The write's message rides in the version for the panel's reason: no read
  // reports it, so a second failure with a new reason has to rebuild the memo.
  // `SettingsPageProps.target` is not here on purpose — it names the entry the
  // host scrolls to, and the rows that carry those ids are already drawn.
  const version = `${surface.reads.settings.version()}|${surface.reads.quota.version()}|${
    surface.state.revision
  }|${write.status}|${write.message ?? ""}`;

  return ui.col(BODY, [
    view.Memo("settings-page", version, () => {
      const parts: (UiNode | null)[] = [
        ui.text("Quota & analytics", TITLE, { role: "heading" }),
        ui.text(
          "Quota cards, analytics and the web dashboard read one settings file. A change here lands in it.",
          SUBTITLE,
        ),
      ];
      if (failure !== undefined) {
        parts.push(
          ui.row(MESSAGE, [
            ui.icon("circle-exclamation", { size: 14 }, { tone: "warning" }),
            ui.text(failure.message, NOTE, { grow: 1 }),
            ui.button({
              key: "retry",
              text: "Retry",
              icon: "refresh",
              variant: "outline",
              size: "small",
              onPress: view.Handler(() => {
                surface.retry();
              }),
            }),
          ]),
        );
      }
      if (write.status === "saving") {
        parts.push(ui.text("Saving…", NOTE));
      }
      if (write.status === "failed") {
        parts.push(ui.text(write.message ?? "The change was not saved.", NOTE));
      }
      if (settings === undefined) {
        parts.push(ui.loader({ key: "loading", role: "status", label: "Reading settings…" }));
        return ui.col(STACK, parts);
      }
      parts.push(pageRow(surface, view));
      parts.push(
        displaySection([
          percentModeRow(surface, view, settings),
          labelStyleRow(surface, view, settings),
          detailRow(surface, view, settings),
        ]),
      );
      parts.push(alertsList(surface, view, settings));
      parts.push(dashboardList(surface, view, settings));
      parts.push(
        visibilityList(
          surface,
          view,
          settings,
          "Provider visibility",
          "A hidden card stops drawing in the panel and the session header.",
        ),
      );
      parts.push(
        ui.row(LINE, [
          ui.text(`Settings file: ${settings.pathLabel}`, HINT, { grow: 1, selectable: true }),
          ui.text(`Revision ${settings.revision}`, HINT),
        ]),
      );
      return ui.col(STACK, parts);
    }),
  ]);
}
