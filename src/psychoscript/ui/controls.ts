/**
 * The controls the panel's Visibility tab and the settings page share.
 *
 * Both surfaces write the same settings file through the same write path, so
 * the rows are built once here. The ids are not shared: the settings page owns
 * the search-entry ids (`CONTROL_IDS`, the ones `SETTINGS_ENTRIES` names, which
 * is where the host scrolls a search result), and the panel draws the same
 * controls in a different surface under ids of its own, so two mounted
 * surfaces never carry one id between them.
 */
import type { JsonValue, SettingsSnapshot } from "../../contracts/dashboard.js";
import { pluralize } from "../../shared/number-format.js";
import { displayPreferencesFromValues } from "../../ui/settings-model.js";
import type { ReadFailure } from "../data/rpc.js";
import { NOTE, SECTION, SUBTITLE, TITLE } from "./design.js";
import { quotaCards } from "./model.js";
import { SETTINGS_PAGE_ID, type Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/** The settings page's row ids, which its search entries name. */
export const CONTROL_IDS = Object.freeze({
  percentMode: `${SETTINGS_PAGE_ID}.percentDisplayMode`,
  labelStyle: `${SETTINGS_PAGE_ID}.percentLabelStyle`,
  detail: `${SETTINGS_PAGE_ID}.accountingDetail`,
  notifications: `${SETTINGS_PAGE_ID}.nativeQuotaNotifications`,
  webDashboard: `${SETTINGS_PAGE_ID}.dashboardEnabled`,
  visibility: `${SETTINGS_PAGE_ID}.visibility`,
});

export const PERCENT_MODE_ITEMS: UiSegmentedItem[] = [
  { id: "remaining", icon: "archive", label: "Remaining" },
  { id: "used", icon: "waveform", label: "Used" },
];

export const LABEL_STYLE_ITEMS: UiSegmentedItem[] = [
  { id: "full", icon: "edit", label: "Word" },
  { id: "bare", icon: "dash", label: "Bare" },
];

export const DETAIL_ITEMS: UiSegmentedItem[] = [
  { id: "summary", icon: "bullet-list", label: "Summary" },
  { id: "detailed", icon: "checklist", label: "Detailed" },
];

export function stringValue(settings: SettingsSnapshot | undefined, key: string): string {
  const value = settings?.values[key];
  return typeof value === "string" ? value : "";
}

export function booleanValue(settings: SettingsSnapshot | undefined, key: string): boolean {
  return settings?.values[key] === true;
}

/** A segmented control whose pick is written back as a settings patch. */
export function patchSegmented(
  surface: Surface,
  view: View,
  key: string,
  items: UiSegmentedItem[],
  value: string,
  settingsKey: string,
): UiNode {
  return ui.segmented({
    key,
    items,
    value,
    onChange: view.Handler((event) => {
      if (event.value === undefined) return;
      const patch: Record<string, JsonValue> = {};
      patch[settingsKey] = event.value;
      surface.patch(patch);
    }),
  });
}

/** Whether a percent counts what is used or what is left. */
export function percentModeRow(
  surface: Surface,
  view: View,
  settings: SettingsSnapshot,
  id: string = CONTROL_IDS.percentMode,
): UiNode {
  return ui.settingsRow(
    {
      id,
      title: "Percent shown",
      description: "Whether a quota percentage counts what is used or what is left.",
    },
    patchSegmented(
      surface,
      view,
      "percent-mode",
      PERCENT_MODE_ITEMS,
      stringValue(settings, "percentDisplayMode") || "remaining",
      "percentDisplayMode",
    ),
  );
}

/** Whether a percent is named beside its figure or left bare. */
export function labelStyleRow(surface: Surface, view: View, settings: SettingsSnapshot): UiNode {
  return ui.settingsRow(
    {
      id: CONTROL_IDS.labelStyle,
      title: "Percent label",
      description: "Name the direction next to the figure, or leave the figure bare.",
    },
    patchSegmented(
      surface,
      view,
      "label-style",
      LABEL_STYLE_ITEMS,
      stringValue(settings, "percentLabelStyle") || "full",
      "percentLabelStyle",
    ),
  );
}

/** A titled card of the display rows both surfaces show. */
export function displaySection(rows: readonly UiNode[]): UiNode {
  return ui.col(SECTION, [
    ui.text("Display", TITLE),
    ui.settingsList({ key: "display" }, [...rows]),
  ]);
}

/** Whether a row lists every token category or only its total. */
export function detailRow(
  surface: Surface,
  view: View,
  settings: SettingsSnapshot,
  id: string = CONTROL_IDS.detail,
): UiNode {
  return ui.settingsRow(
    {
      id,
      title: "Accounting detail",
      description: "Every token category per row, or the total only.",
    },
    patchSegmented(
      surface,
      view,
      "detail",
      DETAIL_ITEMS,
      stringValue(settings, "accountingDetail") || "summary",
      "accountingDetail",
    ),
  );
}

/**
 * What the list's own row says: the cards it can switch, or why it has none.
 *
 * "Nothing to list yet" and "the quota read failed" are different facts, and a
 * reader who hides a provider by mistake has to be able to tell them apart.
 */
function visibilitySummary(
  cards: number,
  shown: number,
  failure: ReadFailure | undefined,
  loading: boolean,
): string {
  if (cards > 0) return `${pluralize(shown, "provider")} shown of ${cards}.`;
  if (failure !== undefined) return "The quota read failed, so no provider card can be listed.";
  if (loading) return "Reading the provider cards…";
  return "No provider card to show or hide yet.";
}

/**
 * One switch per provider card, under the row this list's search entry names.
 *
 * `sectionId` is the row the host scrolls to when settings search reveals the
 * visibility entry, so it is a row itself: the per-card rows below it are
 * `<sectionId>.<cardId>`, which no entry names. The panel draws this same list
 * under ids of its own, so it passes its own section id.
 */
export function visibilityList(
  surface: Surface,
  view: View,
  settings: SettingsSnapshot,
  title: string,
  note: string,
  sectionId: string = CONTROL_IDS.visibility,
): UiNode {
  // The cards to switch are the quota answer's, the same read the tab and the
  // header strip draw: the home answer's own `providers` is the empty set the
  // window's home read always carried, so this list could only ever say
  // "0 of 0". The list asks for that read itself, the way every section that
  // draws a read does.
  const quota = surface.reads.quota;
  quota.ensure();
  const snapshot = quota.data();
  const cards =
    snapshot === undefined
      ? []
      : quotaCards(
          snapshot,
          displayPreferencesFromValues(settings.values),
          [],
          [],
          surface.zoneOf(snapshot.utcOffsets),
        );
  const shown = cards.filter(
    (card) => !settings.visibility.hiddenCards.includes(card.cardId),
  ).length;
  return ui.col(SECTION, [
    ui.text(title, TITLE),
    ui.text(note, NOTE),
    ui.settingsList({ key: "visibility" }, [
      // The entry's own row, in every state: a list with nothing to list still
      // has to be somewhere search can land.
      ui.settingsRow(
        {
          key: "visibility-section",
          id: sectionId,
          title,
          description: visibilitySummary(
            cards.length,
            shown,
            quota.failure(),
            snapshot === undefined,
          ),
        },
        cards.length === 0 ? null : ui.text(`${shown} / ${cards.length}`, SUBTITLE),
      ),
      ...cards.map((card) =>
        ui.settingsRow(
          {
            key: `visible-${card.cardId}`,
            id: `${sectionId}.${card.cardId}`,
            title: card.providerLabel,
            ...(card.accounts === undefined ? {} : { description: card.accounts }),
          },
          ui.switch({
            key: `switch-${card.cardId}`,
            checked: !settings.visibility.hiddenCards.includes(card.cardId),
            label: `Show ${card.providerLabel}`,
            onChange: view.Handler((event) => {
              surface.hideCard(card.cardId, event.checked !== true);
            }),
          }),
        ),
      ),
    ]),
  ]);
}
