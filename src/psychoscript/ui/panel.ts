/**
 * The dashboard panel: quota, usage, grouped analytics, the model ranking and
 * the project › session › activity drilldown in the session side region.
 *
 * Navigation is the two peer rows v1.4.0 drew, in the order it drew them: a
 * topbar of section icons — Quota, Analytics — then the row belonging to the
 * section the route is in, Quota|Usage or Analytics|Models
 * (`74e8fcfd:src/native/panel.tsx:228-299`), and the Analytics range beside it
 * only on the routes that range scopes (`74e8fcfd:src/ui/routing.ts:206-215`).
 * The place itself, both ranges and the walk back are `./router.ts`; this module
 * renders what they say and nothing else.
 *
 * The body scrolls in one column, and every list that grows without a bound — a
 * provider's rows, the range's buckets, a grouped level's rows, a project's root
 * sessions, a session's tree, a card's models — is a virtual list inside it, so
 * forty rows on one card or a lifetime of days costs the rows on screen and
 * nothing more. Every state is drawn: a failed read is a message with a retry, a
 * refresh that did not land keeps the last answer with its status, and an empty
 * answer says so instead of leaving the pane blank.
 */
import { buildMismatchMessage } from "../../contracts/build-identity.js";
import type { QuotaSnapshot, SettingsSnapshot, UtcOffsetSpan } from "../../contracts/dashboard.js";
import { RANGE_KEYS, type RangeKey } from "../../contracts/ranges.js";
import { isUsageRangeKey, USAGE_RANGE_KEYS, type UsageRangeKey } from "../../contracts/usage.js";
import {
  formatBucketTick,
  formatTimestampMinutes,
  type ZoneOffset,
} from "../../shared/date-format.js";
import { pluralize } from "../../shared/number-format.js";
import type { DisplayPreferences } from "../../ui/quota-semantics.js";
import { displayPreferencesFromValues } from "../../ui/settings-model.js";
import { analyticsHomeNode } from "./analytics-home.js";
import {
  BUILD_BADGE,
  BUILD_BADGE_TEXT,
  CARD_HEAD,
  DETAIL,
  HINT,
  LABEL,
  LINE,
  MESSAGE,
  NOTE,
  PANEL_BODY,
  PANEL_HEAD,
  PRESSABLE,
  SECTION,
  STACK,
  STALE_GROUP,
  STALE_TEXT,
  SUBTITLE,
  severityColor,
  TITLE,
  VALUE,
  VALUE_LINE,
} from "./design.js";
import {
  type ActivityItem,
  type AmountView,
  activityEmptyNote,
  activityItems,
  type CardView,
  describeNoProviders,
  type GroupItem,
  groupItems,
  groupRows,
  groupTotals,
  projectLevel,
  quotaCards,
  type RowView,
  type SessionNodeView,
  sessionLevel,
  type UsageView,
  usageView,
} from "./model.js";
import { clampRingPercent } from "./percent.js";
import { analyticsTabOf, RANKING_DIMENSION, type Route, routeUsesRange } from "./router.js";
import {
  ANALYTICS_DIMENSIONS,
  BREAKDOWN_SORTS,
  DIMENSION_TITLES,
  SORT_TITLES,
  type TopicRead,
} from "./state.js";
import type { Surface } from "./surface.js";
import { temporalStripNode } from "./temporal-strip.js";
import { usageCardsNode } from "./usage-cards.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * The node key of the embedded page and of the frame that opens it.
 *
 * One key for both, so the frame that swapped a loader for the page is a
 * replacement of the same region rather than a second body beside it.
 */
const EMBED_PANEL = "dashboard-embed";

/**
 * The Quota group's two peers, in v1.4.0's order and with its own words
 * (`74e8fcfd:src/ui/components/analytics-tabs.tsx:81-93`).
 *
 * Each row's `label` is what 1.4.0 put on the `<nav>` around it — "Quota views"
 * (`:80`) and "Analytics views" (`:47`) — because `ui.segmented`'s own `label`
 * is the accessible name of the control the nav used to be
 * (`opencode.d.ts:3487-3565`).
 */
const QUOTA_TAB_ITEMS: UiSegmentedItem[] = [
  { id: "quota", icon: "status", label: "Quota" },
  { id: "usage", icon: "waveform", label: "Usage" },
];

const ANALYTICS_TAB_ITEMS: UiSegmentedItem[] = [
  { id: "analytics", icon: "window-analytics", label: "Analytics" },
  { id: "models", icon: "models", label: "Models" },
];

/**
 * The range selector's four labels, word for word 1.4.0's `RANGE_LABELS`
 * (`74e8fcfd:src/ui/format.ts:315-320`) — the day range reads `24h`, never a
 * spelled-out day.
 */
const RANGE_TITLES: Readonly<Record<RangeKey, string>> = Object.freeze({
  "24h": "24h",
  "7d": "7 days",
  "30d": "30 days",
  lifetime: "Lifetime",
});

const RANGE_ITEMS: UiSegmentedItem[] = RANGE_KEYS.map((range) => ({
  id: range,
  icon: "outline-rotate-clockwise",
  label: RANGE_TITLES[range],
}));

/**
 * The Usage tab's five labels, word for word 1.4.0's `USAGE_RANGE_LABELS`
 * (`74e8fcfd:src/ui/format.ts:306-312`): the tab's own vocabulary, where
 * `Current` is a window's running epoch and never an Analytics range.
 *
 * The control is the one 1.4.0 drew in the topbar's actions for that route
 * alone, named and ordered as its `SegmentedControl` was
 * (`74e8fcfd:src/native/panel.tsx:339-355`).
 */
const USAGE_RANGE_TITLES: Readonly<Record<UsageRangeKey, string>> = Object.freeze({
  current: "Current",
  "24h": "24h",
  "7d": "7d",
  "30d": "30d",
  lifetime: "Lifetime",
});

const USAGE_RANGE_ITEMS: UiSegmentedItem[] = USAGE_RANGE_KEYS.map((range) => ({
  id: range,
  icon: "outline-rotate-clockwise",
  label: USAGE_RANGE_TITLES[range],
}));

const DIMENSION_ITEMS: UiSegmentedItem[] = ANALYTICS_DIMENSIONS.map((dimension) => ({
  id: dimension,
  icon: dimension === "provider" ? "globe" : "models",
  label: DIMENSION_TITLES[dimension],
}));

const SORT_ITEMS: UiSegmentedItem[] = BREAKDOWN_SORTS.map((sort) => ({
  id: sort,
  icon: sort === "cost" ? "status" : "archive",
  label: SORT_TITLES[sort],
}));

/** The one dimension a press on a grouped row discloses: the opposite of its own. */
const OPEN_GLYPH = "chevron-down";
const CLOSED_GLYPH = "chevron-right";
const BACK_ICON = "arrow-left";

const TOP: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 0, grow: 1 });
const HEAD: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, pad: 10, pb: 4 });
/**
 * The rail the range selector stands on. It is one focus group, so the
 * segmented control's items are one Tab stop that the arrow keys walk
 * (`opencode.d.ts:1307-1311`), exactly the roving focus v1.4.0's segmented
 * control had.
 */
const RANGE_BAR: UiFrameProps = Object.freeze<UiFrameProps>({
  px: 10,
  pb: 6,
  focusGroup: true,
});
const ROW_MARK: UiIconProps = Object.freeze<UiIconProps>({ size: 14, color: "icon-base" });
const CARD_MARK: UiIconProps = Object.freeze<UiIconProps>({ size: 16, color: "icon-base" });
const DETAIL_LINE: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 8, align: "center" });
/** The controls row above an analytics list: the two segmented controls. */
const CONTROL_ROW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 8, align: "center", wrap: true });
/** A child row of a grouped level, indented under its parent. */
const CHILD_LINE: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  pad: 4,
  radius: 5,
  minH: 26,
  pl: 22,
});
/** The rank's own column, so the figures stay aligned down the list. */
const RANK_TEXT: UiTextProps = Object.freeze<UiTextProps>({ minW: 22, ...HINT });

function preferencesOf(settings: SettingsSnapshot | undefined): DisplayPreferences {
  return displayPreferencesFromValues(settings?.values ?? {});
}

/* Quota -------------------------------------------------------------------- */

/** One flat item of the quota list: a card's header, one of its rows, or an error. */
type QuotaItem =
  | { readonly kind: "card"; readonly key: string; readonly card: CardView }
  | { readonly kind: "row"; readonly key: string; readonly card: CardView; readonly row: RowView }
  | { readonly kind: "error"; readonly key: string; readonly message: string };

function quotaItems(cards: readonly CardView[]): QuotaItem[] {
  const items: QuotaItem[] = [];
  for (const card of cards) {
    items.push({ kind: "card", key: `card|${card.cardId}`, card });
    for (const row of card.rows) items.push({ kind: "row", key: row.key, card, row });
    card.errors.forEach((message, index) => {
      items.push({ kind: "error", key: `error|${card.cardId}|${index}`, message });
    });
  }
  return items;
}

function detailBlock(row: RowView): UiNode {
  const lines: (UiNode | null)[] = [];
  if (row.info !== undefined) lines.push(ui.text(row.info, NOTE));
  for (const entry of row.detail) {
    lines.push(
      ui.row(DETAIL_LINE, { key: `detail-${entry.label}` }, [
        ui.text(entry.label, HINT, { grow: 1 }),
        ui.text(entry.value, VALUE),
      ]),
    );
  }
  if (lines.length === 0) lines.push(ui.text("No further detail is reported for this row.", NOTE));
  return ui.col(DETAIL, { key: `detail-${row.rowId}` }, lines);
}

function rowLine(surface: Surface, view: View, card: CardView, row: RowView): UiNode {
  const open = surface.state.expanded[row.key] === true;
  const lines: (UiNode | null)[] = [
    ui.row(
      PRESSABLE,
      {
        key: row.key,
        role: "button",
        label: `${card.providerLabel}, ${row.label}: ${row.valueText}. ${open ? "Hide" : "Show"} detail.`,
        onPress: view.Handler(() => {
          surface.toggleDetail(row.key);
        }),
      },
      [
        ui.text(row.label, LABEL, { grow: 1 }),
        row.countdown === undefined ? null : ui.text(row.countdown, HINT),
        ui.text(row.valueText, VALUE_LINE, {
          // A percentage carries the band's ink; an amount, a count or a state
          // is not a severity and keeps the theme's own ink.
          ...(row.percent === undefined ? {} : { color: severityColor(row.severity) }),
        }),
        row.percent === undefined
          ? null
          : ui.progressCircle({
              size: 12,
              strokeWidth: 2,
              track: "surface-4",
              percentage: clampRingPercent(row.percent),
              progress: severityColor(row.severity),
            }),
      ],
    ),
  ];
  if (open) lines.push(detailBlock(row));
  return ui.col({ key: `lines-${row.key}` }, lines);
}

function cardHead(card: CardView, narrow: boolean): UiNode {
  return ui.row(CARD_HEAD, { key: `head-${card.cardId}` }, [
    ui.icon(card.logoKey, CARD_MARK),
    ui.text(card.providerLabel, TITLE, { grow: 1, truncate: true }),
    narrow || card.accounts === undefined
      ? null
      : ui.text(card.accounts, SUBTITLE, { truncate: true }),
    card.stale
      ? ui.pill({
          key: "stale",
          text: "Stale",
          tone: "warning",
          role: "status",
          label: "Stale: these figures were kept from the last reading.",
        })
      : null,
  ]);
}

function quotaItemNode(surface: Surface, view: View, item: QuotaItem, narrow: boolean): UiNode {
  if (item.kind === "card") return cardHead(item.card, narrow);
  if (item.kind === "error") {
    return ui.row(MESSAGE, { key: item.key }, [
      ui.icon("circle-exclamation", ROW_MARK, { tone: "warning" }),
      ui.text(item.message, NOTE, { grow: 1 }),
    ]);
  }
  return rowLine(surface, view, item.card, item.row);
}

/**
 * The Quota footer, exactly as v1.4.0's quota section closed
 * (`74e8fcfd:src/ui/views/home.tsx:105-111`): the poll time to the minute, then
 * which providers the read covered.
 *
 * Both figures are the quota answer's own, because v1.4.0's Quota tab was that
 * answer and nothing else: `QuotaRoute` read `client.quota()` and handed it to
 * `QuotaView` (`74e8fcfd:src/ui/routes.tsx:355-440`), which closed with
 * `props.snapshot.providers` and formatted the poll time in
 * `props.snapshot.timeZone`. The analytics answer never carried either figure
 * for that tab.
 */
function quotaFooter(snapshot: QuotaSnapshot, offsetAt: ZoneOffset): UiNode {
  const enabled = snapshot.providers.enabledProviders;
  const covered =
    enabled === "auto"
      ? "automatic provider selection"
      : pluralize(enabled.length, "enabled provider");
  return ui.text(
    `Polled ${formatTimestampMinutes(snapshot.providers.polledAtMs, offsetAt)} · ${covered}`,
    NOTE,
    { key: "quota-polled" },
  );
}

/**
 * What the Quota tab says instead of a card, in v1.4.0's own words: the answer
 * reports cards and every one of them is hidden behind the eye toggles, or there
 * is no card to report at all (`74e8fcfd:src/ui/views/home.tsx:81-86`).
 */
function emptyQuotaNote(providers: QuotaSnapshot["providers"]): string {
  return providers.cards.length > 0
    ? "Every provider card is hidden. Use the eye toggles in Settings to bring one back."
    : describeNoProviders(providers.enabledProviders);
}

function quotaSection(surface: Surface, view: View, narrow: boolean, version: string): UiNode {
  // The tab draws the quota answer, which is the same read the header strip
  // takes, so opening it costs no request of its own.
  const read = surface.reads.quota;
  const failure = read.failure();
  const snapshot = read.data();
  const settings = surface.reads.settings.data();
  if (snapshot === undefined) {
    return ui.col(STACK, [
      failure === undefined
        ? ui.loader({ key: "quota", role: "status", label: "Reading providers…" })
        : failureNotice(view, surface, failure.message, "quota-failed"),
    ]);
  }
  const offsetAt = surface.zoneOf(snapshot.utcOffsets);
  const drawn = quotaCards(
    snapshot,
    preferencesOf(settings),
    settings?.visibility.hiddenCards ?? [],
    settings?.visibility.hiddenRows ?? [],
    offsetAt,
  );
  // A refresh that did not land keeps the answer it had and sets the failure
  // (`./state.ts`), and v1.4.0 called that answer stale for the same reason:
  // `props.stale` was the failure's own presence
  // (`74e8fcfd:src/ui/view-model.ts:186-191`), which every card then carried
  // (`74e8fcfd:src/ui/views/home.tsx:98`). The tab restated nothing above the
  // list for it (`74e8fcfd:src/ui/views/home.tsx:69-114`).
  const stale = snapshot.stale || failure !== undefined;
  const cards = stale ? drawn.map((card) => ({ ...card, stale: true })) : drawn;
  const footer = quotaFooter(snapshot, offsetAt);
  if (cards.length === 0) {
    return ui.col(STACK, [
      // An answer that carries no card and is not fresh has nothing to show:
      // v1.4.0 said the data was unavailable and offered the read again
      // (`74e8fcfd:src/ui/views/home.tsx:73-79`). An answer that is merely empty
      // keeps the copy below, which says which empty state it is in.
      stale && snapshot.providers.cards.length === 0
        ? failureNotice(view, surface, "Quota data is unavailable.", "quota-unavailable")
        : ui.col(MESSAGE, [ui.text(emptyQuotaNote(snapshot.providers), NOTE)]),
      footer,
    ]);
  }
  const items = quotaItems(cards);
  return ui.col(STACK, [
    ui.virtualList({
      key: "quota-rows",
      count: items.length,
      estimatedRowHeight: 28,
      version,
      // Only the row whose detail opened rebuilds: its open state is the one
      // thing that changes without the data changing.
      rowVersions: items.map((item) =>
        item.kind === "row" ? `${item.key}|${surface.state.expanded[item.key] === true}` : item.key,
      ),
      rowKey: (index) => items[index].key,
      scrollY: false,
      renderRow: (index) => quotaItemNode(surface, view, items[index], narrow),
    }),
    footer,
  ]);
}

/* Usage -------------------------------------------------------------------- */

function usageSection(usage: UsageView, version: string): UiNode {
  const totals = usage.totals.map((entry) =>
    ui.row(LINE, { key: `total-${entry.label}` }, [
      ui.text(entry.label, LABEL, { grow: 1 }),
      ui.text(entry.value, VALUE),
    ]),
  );
  const buckets =
    usage.buckets.length === 0
      ? ui.col(MESSAGE, [
          ui.text("No activity in this range.", TITLE),
          ui.text("The range is measured from the plugin's own stored history.", NOTE),
        ])
      : ui.virtualList({
          key: "usage-buckets",
          count: usage.buckets.length,
          estimatedRowHeight: 26,
          version,
          rowKey: (index) => usage.buckets[index].key,
          scrollY: false,
          renderRow: (index) => {
            const bucket = usage.buckets[index];
            return ui.row(LINE, { key: bucket.key }, [
              ui.text(bucket.label, LABEL, { grow: 1 }),
              ui.text(bucket.total, VALUE),
              ui.text(bucket.cost, HINT),
            ]);
          },
        });
  return ui.col(STACK, [
    ui.row(LINE, [
      ui.text(
        `${pluralize(usage.stepCount, "step")} · ${pluralize(usage.sessionCount, "session")}`,
        SUBTITLE,
        { grow: 1 },
      ),
      usage.stale
        ? ui.pill({
            key: "usage-stale",
            text: "Stale",
            tone: "warning",
            role: "status",
            label: "Stale: this usage was kept from the last reading.",
          })
        : null,
    ]),
    ui.col(SECTION, { key: "totals" }, totals),
    ui.text(`Buckets by ${usage.bucketUnit}`, SUBTITLE),
    buckets,
  ]);
}

/* Grouped analytics and the drilldown ------------------------------------- */

/**
 * One bucket boundary, labelled exactly as v1.4.0's usage chart labelled it
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:440`): a clock time for an hourly
 * bucket, `23 Nov` for a daily one, in the payload's host zone and never the
 * window's.
 */
function dateLabelOf(
  surface: Surface,
  utcOffsets: readonly UtcOffsetSpan[] | undefined,
): (ms: number, unit: "hour" | "day") => string {
  const offsetAt = surface.zoneOf(utcOffsets);
  return (ms, unit) => formatBucketTick(ms, unit, offsetAt);
}

/** A level's summary: one labelled figure per line. */
function totalLines(totals: readonly AmountView[], key: string): UiNode {
  return ui.col(
    SECTION,
    { key },
    totals.map((total) =>
      ui.row(LINE, { key: `${key}|${total.label}` }, [
        ui.text(total.label, LABEL, { grow: 1 }),
        ui.text(total.value, VALUE),
      ]),
    ),
  );
}

/**
 * The row that walks one level back, at the top of every drilldown level.
 *
 * 1.4.0 drew the same walk as breadcrumbs: the project page's first crumb linked
 * Analytics (`74e8fcfd:src/ui/views/project.tsx:58-64`) and the session page's
 * second one linked its project (`74e8fcfd:src/ui/views/session.tsx:177-190`).
 * A press asks the router for the place that walk lands on, which is the same
 * pair the crumbs named.
 */
function backRow(surface: Surface, view: View, label: string, key: string): UiNode {
  return ui.row(LINE, [
    ui.button({
      key,
      text: label,
      icon: BACK_ICON,
      variant: "ghost",
      size: "small",
      onPress: view.Handler(() => {
        surface.router.back();
      }),
    }),
  ]);
}

/** A read that failed, with the retry that asks it again. */
function failureNotice(view: View, surface: Surface, message: string, key: string): UiNode {
  return ui.row(MESSAGE, { key }, [
    ui.icon("circle-exclamation", ROW_MARK, { tone: "warning" }),
    ui.text(message, NOTE, { grow: 1 }),
    retryButton(surface, view),
  ]);
}

/**
 * A failed Usage history read, with the retry that asks that tab again.
 *
 * 1.4.0's Usage route re-ran its own query from the failed state
 * (`74e8fcfd:src/ui/routes.tsx:594-598`), while the panel's shared Retry
 * refreshed the settings, the health answer, the quota cards and the Analytics
 * range and never that query
 * (`74e8fcfd:src/native/panel-state.ts:284-291`). So this press restarts the
 * history read and nothing else; the enrichment follows it once the history
 * answers (`74e8fcfd:src/ui/routes.tsx:574`).
 */
function usageFailureNotice(
  view: View,
  surface: Surface,
  read: TopicRead<unknown>,
  message: string,
): UiNode {
  return ui.row(MESSAGE, { key: "usage-failed" }, [
    ui.icon("circle-exclamation", ROW_MARK, { tone: "warning" }),
    ui.text(message, NOTE, { grow: 1 }),
    ui.button({
      key: "usage-retry",
      text: "Retry",
      icon: "refresh",
      variant: "outline",
      size: "small",
      onPress: view.Handler(() => {
        read.restart();
        surface.fire();
      }),
    }),
  ]);
}

/** One grouped row: a parent that discloses its children, or a child line. */
function groupItemNode(surface: Surface, view: View, item: GroupItem, label: string): UiNode {
  if (item.kind === "child") {
    return ui.row(CHILD_LINE, { key: item.key, role: "listitem" }, [
      ui.text(item.row.label, LABEL, { grow: 1, truncate: true }),
      ui.text(item.row.cost, HINT),
      ui.text(item.row.tokens, VALUE_LINE),
    ]);
  }
  const figures: (UiNode | null)[] = [
    ui.text(item.row.label, LABEL, { grow: 1, truncate: true }),
    ui.text(item.row.cost, HINT),
    ui.text(item.row.tokens, VALUE_LINE),
  ];
  if (item.row.children.length === 0) {
    return ui.row(LINE, { key: item.key, role: "listitem", label }, figures);
  }
  return ui.row(
    PRESSABLE,
    {
      key: item.key,
      role: "button",
      // 1.4.0's breakdown row was an `<a class="qg-breakdown__row" href=...>`
      // (`74e8fcfd:src/ui/components/analytics-breakdown.tsx:289-306`), a Tab
      // stop of its own; focus is opt-in (`opencode.d.ts:929-930`).
      focusable: true,
      label: `${label}. ${item.row.label}: ${item.row.tokens} tokens, ${item.row.cost}. ${
        item.open ? "Hide" : "Show"
      } ${item.row.children.length} ${item.row.children.length === 1 ? "row" : "rows"}.`,
      onPress: view.Handler(() => {
        surface.toggleDetail(`analytics|${item.key}`);
      }),
    },
    [ui.icon(item.open ? OPEN_GLYPH : CLOSED_GLYPH, ROW_MARK), ...figures],
  );
}

/** The grouped level: one virtual list over both levels of the answer. */
function groupedList(
  surface: Surface,
  view: View,
  version: string,
  rows: ReturnType<typeof groupRows>,
  label: string,
): UiNode {
  if (rows.length === 0) {
    return ui.col(MESSAGE, [
      ui.text("No usage in this range.", TITLE),
      ui.text("A model or provider appears here once it has recorded activity.", NOTE),
    ]);
  }
  const items = groupItems(rows, (key) => surface.state.expanded[`analytics|${key}`] === true);
  return ui.virtualList({
    key: "analytics-rows",
    count: items.length,
    estimatedRowHeight: 26,
    version,
    rowVersions: items.map((item) =>
      item.kind === "parent" ? `${item.key}|${item.open}` : item.key,
    ),
    rowKey: (index) => items[index].key,
    scrollY: false,
    renderRow: (index) => groupItemNode(surface, view, items[index], label),
  });
}

/** The dimension and order controls both analytics tabs carry. */
function analyticsControls(surface: Surface, view: View, withDimension: boolean): UiNode {
  return ui.row(CONTROL_ROW, [
    withDimension
      ? ui.segmented({
          key: "dimension",
          items: DIMENSION_ITEMS,
          value: surface.state.dimension,
          onChange: view.Handler((event) => {
            const dimension = ANALYTICS_DIMENSIONS.find((candidate) => candidate === event.value);
            if (dimension !== undefined) surface.setDimension(dimension);
          }),
        })
      : null,
    ui.segmented({
      key: "sort",
      items: SORT_ITEMS,
      value: surface.state.sort,
      onChange: view.Handler((event) => {
        const sort = BREAKDOWN_SORTS.find((candidate) => candidate === event.value);
        if (sort !== undefined) surface.setSort(sort);
      }),
    }),
  ]);
}

/**
 * The Analytics tab: v1.4.0's home view, then the grouped level W5 reworks.
 *
 * 1.4.0's Analytics route drew `HomeView` and nothing else
 * (`74e8fcfd:src/ui/routes.tsx:626-760`, `src/ui/views/home.tsx:127-309`): the
 * range's stacked usage chart, then its projects with the Activity|Tokens order
 * control. Both sections are `./analytics-home.ts`'s, in that order. The grouped
 * answer below them is this panel's own W1 level and is kept until the Models
 * rework draws the grouping on the tab 1.4.0 kept it on
 * (`src/ui/routes.tsx:762-819`).
 */
function analyticsSection(surface: Surface, view: View, version: string): UiNode {
  const home = surface.reads.home;
  const data = home.data();
  const failure = home.failure();
  const parts: (UiNode | null)[] = [
    data === undefined
      ? failure === undefined
        ? ui.loader({ key: "analytics", role: "status", label: "Loading analytics" })
        : // 1.4.0's Analytics route answered a failed home read with its
          // QueryState error card: the read's own message and a Retry that ran
          // the route's query again
          // (`74e8fcfd:src/ui/components/states.tsx:50-60`, `:90-113`,
          // `:122-167`). That is this panel's `failureNotice`, whose Retry is
          // `surface.retry()` — the range-scoped home read among them
          // (`./state.ts`, `restartRange`). A payload that exists still wins:
          // a failed refresh keeps its answer and reports freshness elsewhere.
          failureNotice(view, surface, failure.message, "analytics-home-failed")
      : analyticsHomeNode({ surface, view, snapshot: data }),
    groupedLevel(surface, view, version),
  ];
  return ui.col(STACK, parts);
}

/** The grouped answer's level: its two controls, its totals, then its rows. */
function groupedLevel(surface: Surface, view: View, version: string): UiNode {
  const read = surface.reads.groups(surface.state.dimension);
  const parts: (UiNode | null)[] = [analyticsControls(surface, view, true)];
  const failure = read.failure();
  if (failure !== undefined) {
    parts.push(failureNotice(view, surface, failure.message, "analytics-failed"));
  }
  const snapshot = read.data();
  if (snapshot === undefined) {
    parts.push(
      failure === undefined
        ? ui.loader({ key: "analytics-groups", role: "status", label: "Reading analytics…" })
        : null,
    );
    return ui.col(STACK, parts);
  }
  parts.push(
    ui.text(
      `Grouped by ${DIMENSION_TITLES[snapshot.dimension].toLowerCase()}${
        snapshot.stale ? " · the last answer, kept" : ""
      }`,
      SUBTITLE,
    ),
  );
  parts.push(totalLines(groupTotals(snapshot), "analytics-totals"));
  parts.push(
    groupedList(
      surface,
      view,
      version,
      groupRows(snapshot, surface.state.sort),
      `Grouped by ${DIMENSION_TITLES[snapshot.dimension].toLowerCase()}`,
    ),
  );
  return ui.col(STACK, parts);
}

/** The Models tab: the same answer ranked, one figure-pair per model. */
function rankingSection(surface: Surface, view: View, version: string): UiNode {
  const read = surface.reads.groups(RANKING_DIMENSION);
  const parts: (UiNode | null)[] = [analyticsControls(surface, view, false)];
  const failure = read.failure();
  if (failure !== undefined)
    parts.push(failureNotice(view, surface, failure.message, "ranking-failed"));
  const snapshot = read.data();
  if (snapshot === undefined) {
    parts.push(
      failure === undefined
        ? ui.loader({ key: "ranking", role: "status", label: "Reading models…" })
        : null,
    );
    return ui.col(STACK, parts);
  }
  const rows = groupRows(snapshot, surface.state.sort);
  parts.push(ui.text(`Ranked by ${SORT_TITLES[surface.state.sort].toLowerCase()}`, SUBTITLE));
  parts.push(totalLines(groupTotals(snapshot), "ranking-totals"));
  if (rows.length === 0) {
    parts.push(
      ui.col(MESSAGE, [
        ui.text("No model recorded usage in this range.", TITLE),
        ui.text("A model appears here once it has recorded activity.", NOTE),
      ]),
    );
    return ui.col(STACK, parts);
  }
  parts.push(
    ui.virtualList({
      key: "model-ranking",
      count: rows.length,
      estimatedRowHeight: 26,
      version,
      rowKey: (index) => rows[index].key,
      scrollY: false,
      renderRow: (index) => {
        const row = rows[index];
        const rank = index + 1;
        return ui.row(
          LINE,
          {
            key: row.key,
            role: "listitem",
            label: `${rank}. ${row.label}: ${row.tokens} tokens, ${row.cost}.`,
          },
          [
            ui.text(`${rank}.`, RANK_TEXT),
            ui.text(row.label, LABEL, { grow: 1, truncate: true }),
            ui.text(row.cost, HINT),
            ui.text(row.tokens, VALUE_LINE),
          ],
        );
      },
    }),
  );
  return ui.col(STACK, parts);
}

/* The drilldown's project and session levels --------------------------------- */

/** The open project: its summary, the range's usage and the roots under it. */
function projectSection(surface: Surface, view: View, version: string, projectId: string): UiNode {
  const parts: (UiNode | null)[] = [backRow(surface, view, "Back to Analytics", "back-projects")];
  const read = surface.reads.project(projectId);
  const failure = read.failure();
  if (failure !== undefined)
    parts.push(failureNotice(view, surface, failure.message, "project-failed"));
  const snapshot = read.data();
  if (snapshot === undefined) {
    parts.push(
      failure === undefined
        ? ui.loader({ key: "project", role: "status", label: "Reading project…" })
        : null,
    );
    return ui.col(STACK, parts);
  }
  const level = projectLevel(snapshot);
  parts.push(
    ui.col(SECTION, { key: "project-head" }, [
      ui.text(level.name, TITLE, { role: "heading", truncate: true }),
      level.worktree === undefined ? null : ui.text(`Worktree ${level.worktree}`, HINT),
      snapshot.stale ? ui.text("The last answer; a refresh did not land.", NOTE) : null,
    ]),
  );
  parts.push(totalLines(level.totals, "project-totals"));
  parts.push(
    usageSection(
      usageView(snapshot.usage, dateLabelOf(surface, snapshot.usage.utcOffsets)),
      version,
    ),
  );
  parts.push(ui.text("Sessions", TITLE, { role: "heading" }));
  if (level.roots.length === 0) {
    parts.push(
      ui.col(MESSAGE, [
        ui.text("No session had activity in this range.", TITLE),
        ui.text("Widen the range to see earlier sessions.", NOTE),
      ]),
    );
    return ui.col(STACK, parts);
  }
  parts.push(
    ui.virtualList({
      key: "project-roots",
      count: level.roots.length,
      estimatedRowHeight: 26,
      version,
      rowKey: (index) => level.roots[index].key,
      scrollY: false,
      renderRow: (index) => {
        const root = level.roots[index];
        return ui.row(
          PRESSABLE,
          {
            key: root.key,
            role: "button",
            // 1.4.0's root row was an `<a class="qg-list__row" href=...>`
            // (`74e8fcfd:src/ui/views/project.tsx:104-108`), so Tab reached it;
            // focus is opt-in here (`opencode.d.ts:929-930`).
            focusable: true,
            label: `${root.title}${root.worktree === undefined ? "" : `, ${root.worktree}`}: ${
              root.tokens
            } tokens. Open this session.`,
            onPress: view.Handler(() => {
              // A root row opens that session's page inside the project it
              // belongs to, which is the level its own back row returns to
              // (`74e8fcfd:src/ui/views/session.tsx:177-190`).
              surface.router.open({
                name: "session",
                sessionId: root.sessionId,
                projectId,
              });
            }),
          },
          [
            ui.text(root.title, LABEL, { grow: 1, truncate: true }),
            root.worktree === undefined ? null : ui.text(root.worktree, HINT, { truncate: true }),
            ui.text(root.tokens, VALUE_LINE),
          ],
        );
      },
    }),
  );
  return ui.col(STACK, parts);
}

/** One session of the open tree: its own figures, and the models it used. */
function sessionNodeNode(surface: Surface, view: View, node: SessionNodeView): UiNode {
  const key = `node|${node.sessionId}`;
  const open = surface.state.expanded[key] === true;
  const facts = `${node.tokens} tokens, ${node.steps}${
    node.agent === undefined ? "" : `, ${node.agent}`
  }`;
  const figures: (UiNode | null)[] = [
    ui.text(node.title, LABEL, { grow: 1, truncate: true }),
    node.agent === undefined ? null : ui.text(node.agent, HINT),
    ui.text(node.tokens, VALUE_LINE),
  ];
  if (node.models.length === 0) {
    return ui.row(LINE, { key, role: "listitem", label: `${node.title}: ${facts}.` }, figures);
  }
  const detail = ui.col(
    DETAIL,
    { key: `${key}|models` },
    node.models.map((model) =>
      ui.row(DETAIL_LINE, { key: `${key}|${model}` }, [ui.text(model, HINT, { grow: 1 })]),
    ),
  );
  return ui.col({ key }, [
    ui.row(
      PRESSABLE,
      {
        key: `${key}|row`,
        role: "button",
        // 1.4.0's session-tree row was an `<a class="qg-node__link" href=...>`
        // (`74e8fcfd:src/ui/views/session.tsx:269-287`), so Tab reached it;
        // focus is opt-in here (`opencode.d.ts:929-930`).
        focusable: true,
        label: `${node.title}: ${facts}. ${open ? "Hide" : "Show"} ${node.models.length} model ${
          node.models.length === 1 ? "configuration" : "configurations"
        }.`,
        onPress: view.Handler(() => {
          surface.toggleDetail(key);
        }),
      },
      [ui.icon(open ? OPEN_GLYPH : CLOSED_GLYPH, ROW_MARK), ...figures],
    ),
    open ? detail : null,
  ]);
}

/** The open session: its own totals, the tree under it and the activity read. */
function sessionSection(
  surface: Surface,
  view: View,
  version: string,
  route: Extract<Route, { name: "session" }>,
): UiNode {
  const read = surface.reads.session(route.sessionId);
  const failure = read.failure();
  const snapshot = read.data();
  // The project this page returns to: the level it was opened from, or — for a
  // link that named only the session — the one its own answer names, which is
  // where 1.4.0's breadcrumb read it from (`session.tsx:182`).
  const projectId = route.projectId ?? snapshot?.projectId;
  const parts: (UiNode | null)[] =
    projectId === undefined ? [] : [backRow(surface, view, "Back to project", "back-project")];
  if (failure !== undefined)
    parts.push(failureNotice(view, surface, failure.message, "session-failed"));
  if (snapshot === undefined) {
    parts.push(
      failure === undefined
        ? ui.loader({ key: "session", role: "status", label: "Reading session…" })
        : null,
    );
    return ui.col(STACK, parts);
  }
  const level = sessionLevel(snapshot);
  parts.push(
    ui.col(SECTION, { key: "session-head" }, [
      ui.text(level.title, TITLE, { role: "heading", truncate: true }),
      ui.text(
        `${level.projectName}${level.crumbs.length === 0 ? "" : ` › ${level.crumbs.map((crumb) => crumb.title).join(" › ")}`}`,
        HINT,
        { truncate: true },
      ),
    ]),
  );
  parts.push(totalLines(level.totals, "session-totals"));
  if (level.nodes.length > 0) {
    parts.push(ui.text("Session tree", TITLE, { role: "heading" }));
    parts.push(
      ui.virtualList({
        key: "session-nodes",
        count: level.nodes.length,
        estimatedRowHeight: 26,
        version: `${version}|${level.nodes
          .map(
            (node) =>
              `${node.sessionId}|${surface.state.expanded[`node|${node.sessionId}`] === true}`,
          )
          .join(",")}`,
        rowKey: (index) => level.nodes[index].key,
        scrollY: false,
        renderRow: (index) => sessionNodeNode(surface, view, level.nodes[index]),
      }),
    );
  }
  // The activity read is the last stop of the drilldown: project, then session,
  // then what the range recorded beside it.
  parts.push(activitySection(surface, view, version));
  parts.push(ui.text(level.stepSemantics, NOTE));
  return ui.col(STACK, parts);
}

/** The session level's usage activity: what the range recorded, per account. */
function activitySection(surface: Surface, view: View, version: string): UiNode {
  const read = surface.reads.usageActivity;
  const parts: (UiNode | null)[] = [
    ui.text("Usage activity", TITLE, { role: "heading" }),
    ui.text(
      "Recorded activity of the whole range, per account card. It is a recorded quantity shown beside quota consumption, never a share of it and never this session's own.",
      NOTE,
    ),
  ];
  const failure = read.failure();
  if (failure !== undefined)
    parts.push(failureNotice(view, surface, failure.message, "activity-failed"));
  const snapshot = read.data();
  if (snapshot === undefined) {
    parts.push(
      failure === undefined
        ? ui.loader({ key: "activity", role: "status", label: "Reading activity…" })
        : null,
    );
    return ui.col(STACK, parts);
  }
  if (snapshot.stale === true) {
    parts.push(
      ui.pill({
        key: "activity-stale",
        text: "Stale",
        tone: "warning",
        role: "status",
        label: "Stale: these figures were kept from the last reading.",
      }),
    );
  }
  const empty = activityEmptyNote(snapshot);
  if (empty !== undefined) {
    parts.push(ui.col(MESSAGE, [ui.text(empty, NOTE)]));
    return ui.col(STACK, parts);
  }
  const items = activityItems(snapshot, (key) => surface.state.expanded[key] === true);
  parts.push(
    ui.virtualList({
      key: "activity",
      count: items.length,
      estimatedRowHeight: 26,
      version,
      rowVersions: items.map((item) =>
        item.kind === "card" ? `${item.key}|${item.open}` : item.key,
      ),
      rowKey: (index) => items[index].key,
      scrollY: false,
      renderRow: (index) => activityItemNode(surface, view, items[index]),
    }),
  );
  return ui.col(STACK, parts);
}

/** One activity item: an account's own figures, or what this read cannot cover. */
function activityItemNode(surface: Surface, view: View, item: ActivityItem): UiNode {
  if (item.kind === "missing") {
    return ui.row(MESSAGE, { key: item.key, role: "status" }, [
      ui.text(item.label, LABEL, { grow: 1 }),
      ui.text(item.note, NOTE),
    ]);
  }
  const facts = `${item.tokens} tokens, ${item.cost}, ${item.steps}`;
  const figures: (UiNode | null)[] = [
    ui.text(item.label, LABEL, { grow: 1, truncate: true }),
    ui.text(item.cost, HINT),
    ui.text(item.tokens, VALUE_LINE),
  ];
  const row =
    item.models.length === 0
      ? ui.row(
          LINE,
          {
            key: `${item.key}|row`,
            role: "listitem",
            label: `${item.label}: ${facts}. ${item.note}`,
          },
          figures,
        )
      : ui.row(
          PRESSABLE,
          {
            key: `${item.key}|row`,
            role: "button",
            // 1.4.0's ranked row was an `<a class="qg-breakdown__row" href=...>`
            // (`74e8fcfd:src/ui/components/analytics-breakdown.tsx:289-306`);
            // focus is opt-in here (`opencode.d.ts:929-930`).
            focusable: true,
            label: `${item.label}: ${facts}. ${item.note} ${item.open ? "Hide" : "Show"} ${
              item.models.length
            } ${item.models.length === 1 ? "model" : "models"}.`,
            onPress: view.Handler(() => {
              surface.toggleDetail(item.key);
            }),
          },
          [ui.icon(item.open ? OPEN_GLYPH : CLOSED_GLYPH, ROW_MARK), ...figures],
        );
  return ui.col({ key: item.key }, [
    row,
    // What the figure covers, in the payload's own words, always visible: a
    // scope read only on hover is a claim the row cannot keep.
    ui.text(item.note, NOTE),
    item.open
      ? ui.col(
          DETAIL,
          { key: `${item.key}|models` },
          item.models.map((model) =>
            ui.row(DETAIL_LINE, { key: `${item.key}|${model.label}` }, [
              ui.text(model.label, HINT, { grow: 1, truncate: true }),
              ui.text(model.value, VALUE),
            ]),
          ),
        )
      : null,
  ]);
}

/* The panel itself --------------------------------------------------------- */

function statusLine(surface: Surface, view: View): UiNode | null {
  const home = surface.reads.home;
  const failure = home.failure();
  if (failure !== undefined) {
    return ui.row(MESSAGE, { key: "status" }, [
      ui.icon("circle-exclamation", ROW_MARK, { tone: "warning" }),
      ui.text(failure.message, NOTE, { grow: 1 }),
      retryButton(surface, view),
    ]);
  }
  // A read still in flight is the loader's to announce: it carries the same
  // words with `role="status"`, and a second copy here would say them twice.
  if (home.data() === undefined) return null;
  if (home.data()?.stale === true) {
    return ui.text("Showing the last answer; a refresh did not land.", NOTE);
  }
  return null;
}

function retryButton(surface: Surface, view: View): UiNode {
  return ui.button({
    key: "retry",
    text: "Retry",
    icon: "refresh",
    variant: "outline",
    size: "small",
    onPress: view.Handler(() => {
      surface.retry();
    }),
  });
}

/**
 * One section icon of v1.4.0's topbar (`74e8fcfd:src/native/panel.tsx:228-269`).
 *
 * 1.4.0 marked the section a route is in on the button itself: Quota carried
 * `aria-current="page"` when the route was its own (`:236`), and Analytics
 * carried `data-section-active` whenever the route belonged to its group
 * (`:251`). Contract 1.21 has no `aria-current` — `Role` is the whole of what
 * a node may say it is (`opencode.d.ts:154`) — so the section travels as
 * `ui.iconButton`'s `pressed` state (`opencode.d.ts:2301-2381`), which is what a
 * button has for "this is the one in force".
 */
function navIcon(
  surface: Surface,
  view: View,
  icon: string,
  label: string,
  target: Route,
  active: boolean,
): UiNode {
  return ui.iconButton({
    key: `nav-${label.toLowerCase()}`,
    icon,
    label,
    help: label,
    variant: "ghost",
    size: "small",
    pressed: active,
    onPress: view.Handler(() => {
      surface.router.open(target);
    }),
  });
}

/** The two sections the topbar switches between (`74e8fcfd:src/native/panel.tsx:240`, `:255`). */
const QUOTA_SECTION: Route = { name: "quota" };
const ANALYTICS_SECTION: Route = { name: "analytics" };

/**
 * The peer row of the section the route is in.
 *
 * 1.4.0 drew Analytics|Models for every analytics-group route and Quota|Usage
 * for the two quota-group ones (`74e8fcfd:src/native/panel.tsx:300-327`);
 * anything else drew no row at all, which is the one arm left here — no route
 * this panel reaches stands outside those two groups.
 */
function groupTabs(surface: Surface, view: View, route: Route): UiNode | null {
  const analytics = analyticsTabOf(route);
  if (analytics !== undefined) {
    return ui.segmented({
      key: "analytics-tabs",
      label: "Analytics views",
      items: ANALYTICS_TAB_ITEMS,
      value: analytics,
      onChange: view.Handler((event) => {
        // Both hrefs were absolute: the Analytics row leaves the drilldown for
        // its first level (`74e8fcfd:src/ui/components/analytics-tabs.tsx:49-53`).
        if (event.value === "analytics") surface.router.open(ANALYTICS_SECTION);
        if (event.value === "models") surface.router.open({ name: "models" });
      }),
    });
  }
  if (route.name !== "quota" && route.name !== "usage") return null;
  return ui.segmented({
    key: "quota-tabs",
    label: "Quota views",
    items: QUOTA_TAB_ITEMS,
    value: route.name,
    onChange: view.Handler((event) => {
      if (event.value === "quota") surface.router.open(QUOTA_SECTION);
      // The Usage href carried the usage range the tab already had, and the
      // `current` default when the route was not the Usage one
      // (`74e8fcfd:src/ui/components/analytics-tabs.tsx:88-91`).
      if (event.value === "usage") {
        surface.router.open({ name: "usage", usageRange: surface.router.usageRange() });
      }
    }),
  });
}

/* The topbar's stale mark and build badge -------------------------------- */

/**
 * Whether the answer a read holds may be out of date.
 *
 * Every answer this window draws carries the same reading of the attempt that
 * did not land (`./state.ts`); a snapshot's own `stale` flag is the server's,
 * and only some answers carry it — a session answer has none — so the flag is
 * read defensively rather than typed per snapshot.
 *
 * The reconnect rule is 1.4.0's: a read is stale until one that started after
 * the last reconnect lands (`74e8fcfd:src/ui/view-model.ts:233-241`,
 * `src/ui/routes.tsx:143-155`). `TopicRead.fresh` records the generation the
 * accepted answer started under, so an answer that was in flight when the
 * stream dropped cannot clear the mark.
 */
function readStale(surface: Surface, read: TopicRead<unknown>): boolean {
  if (read.failure() !== undefined) return true;
  if (read.fresh() < surface.reconnectEpoch()) return true;
  const data = read.data();
  if (typeof data !== "object" || data === null) return false;
  // SAFETY: every snapshot the window draws declares `stale` as a boolean or
  // `true` (`src/contracts/dashboard.ts`), and an answer that carries none
  // reads as fresh: the field is additive, so its absence is not a claim. A
  // home or project answer flags its `usage` half the same way, and 1.4.0 read
  // both flags on the Analytics and project routes
  // (`74e8fcfd:src/ui/routes.tsx:930-931`).
  const payload = data as { readonly stale?: unknown; readonly usage?: unknown };
  if (payload.stale === true) return true;
  const usage = payload.usage;
  if (typeof usage !== "object" || usage === null) return false;
  return (usage as { readonly stale?: unknown }).stale === true;
}

/**
 * The reads the drawn route's body is built from, and no others.
 *
 * It is the router's own answer list (`RouteReads.answer`, `./router.ts`) —
 * the same decision `ensure` acts on — so `panelVersion`, which versions the
 * body on it, and the stale mark, which asks those answers whether they may be
 * out of date, cannot come to differ about what a route draws.
 */
function routeAnswerReads(surface: Surface): readonly TopicRead<unknown>[] {
  return surface.routeReads.answer();
}

/**
 * Whether what the routed answer says may be out of date.
 *
 * v1.4.0's route container reported its own payload's stale flag, a failed read
 * and a read that had not landed since the last reconnect
 * (`74e8fcfd:src/ui/routes.tsx:143-155`), and the Quota route did the same for
 * its own query (`:414-419`). The shell also asked its quota query's error on
 * every route (`74e8fcfd:src/native/panel.tsx:206`). The port asks that error on
 * every route and the routed answers for the rest; the quota answer is listed
 * among them on the Quota route, where 1.4.0's route reported it.
 */
function routeStale(surface: Surface): boolean {
  if (surface.reads.quota.failure() !== undefined) return true;
  return routeAnswerReads(surface).some((read) => readStale(surface, read));
}

/**
 * What the topbar says when what the panel shows may be out of date:
 * v1.4.0's own order, conditions and words
 * (`74e8fcfd:src/native/panel.tsx:194-212`).
 *
 * A transport that has not reported yet is `"Connecting…"` (`:195`) and one
 * that dropped is `"Reconnecting…"` (`:196`). Settings come next (`:197-201`):
 * 1.4.0's `settingsStale` was a failed read or a reconnect whose answer had not
 * landed (`74e8fcfd:src/native/panel-state.ts:260-261`), and the label said
 * whether any payload survived it. What is left is `"Data may be stale"`
 * (`:202-210`): the routed answer list's own checks and reconnect epoch
 * (`74e8fcfd:src/ui/routes.tsx:143-155`) and the health read's failure, which
 * 1.4.0's `healthError` carried. The health read itself is the shell's, so its
 * failure is asked on every route (`74e8fcfd:src/native/panel-state.ts:103-104`,
 * `:259`).
 *
 * 1.4.0's `hostStale` (`74e8fcfd:src/native/panel-state.ts:275`) has no
 * counterpart here. Its host epoch counted drops of the host's built-in server
 * reference (`:179-200`), a signal this window does not expose: `epoch.ts` moves
 * only when another server answers, and `lifecycle.ts` reports the event
 * connection whose edge already drives the two transport names above. A read
 * from another server is not marked — it is dropped (`./state.ts`). So no
 * reading of that disjunct is made up.
 */
function staleLabel(surface: Surface): string | undefined {
  const connected = surface.connected();
  if (connected === undefined) return "Connecting…";
  if (connected === false) return "Reconnecting…";
  const settings = surface.reads.settings;
  if (settings.failure() !== undefined || settings.fresh() < surface.reconnectEpoch()) {
    return settings.data() === undefined
      ? "Display settings unavailable"
      : "Display settings may be stale";
  }
  if (routeStale(surface) || surface.reads.health.failure() !== undefined) {
    return "Data may be stale";
  }
  return undefined;
}

/**
 * 1.4.0's title on the build badge, word for word
 * (`74e8fcfd:src/ui/components/build-info.tsx:22`).
 */
const BUILD_BADGE_HELP =
  "This page and the running dashboard come from different builds. Restart OpenCode so both use the same build. Quota data still works.";

/**
 * 1.4.0's `BuildMismatchStatus` (`74e8fcfd:src/native/panel.tsx:263`): the
 * restart hint beside the other topbar actions (`:262`).
 *
 * The message is the shared comparison of the server's health answer with the
 * window's own build literal (`src/contracts/build-identity.ts:18-35`), so the
 * text and the two conditions are 1.4.0's — a compatible contract and a
 * difference in either identity field. 1.4.0 rendered it as an `<output>` with
 * the role that element carries (`74e8fcfd:src/ui/components/build-info.tsx:16-29`),
 * which is `role: "status"` in this contract (`opencode.d.ts:154`).
 */
function buildMismatchNode(surface: Surface): UiNode | null {
  const message = buildMismatchMessage(surface.reads.health.data());
  if (message === undefined) return null;
  return ui.box(BUILD_BADGE, { key: "build-mismatch", role: "status", help: BUILD_BADGE_HELP }, [
    ui.text(message, BUILD_BADGE_TEXT),
  ]);
}

/**
 * The topbar's stale mark and its retry, as 1.4.0 drew the pair
 * (`74e8fcfd:src/native/panel.tsx:264-281`).
 *
 * The mark is one muted line in a polite live region (`:267`), which contract
 * 1.21 carries as `role: "status"` (`opencode.d.ts:154`) — the role the panel's
 * loader and its stale pills already announce themselves with. The button is
 * named by 1.4.0's own sentence (`:274`), reads "Retry" (`:277`), and presses
 * `panel.retry()` (`:275`): this surface's `retry()`, the one mechanism the
 * masthead's `Refresh` and the body's route retries press as well. A transport
 * that is still opening has nothing to retry, so the button travels with the
 * mark only once the host has reported a connection (`:270`).
 */
function staleGroup(surface: Surface, view: View): UiNode | null {
  const label = staleLabel(surface);
  if (label === undefined) return null;
  return ui.row(STALE_GROUP, { key: "stale" }, [
    ui.text(label, STALE_TEXT, { key: "stale-label", role: "status" }),
    // `panel.connection() !== "connecting"` (`74e8fcfd:src/native/panel.tsx:270`):
    // nothing reported yet is the one state with nothing to retry.
    surface.connected() === undefined
      ? null
      : ui.button({
          key: "stale-retry",
          text: "Retry",
          label: "Retry dashboard data",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            surface.retry();
          }),
        }),
  ]);
}

function masthead(surface: Surface, view: View): UiNode {
  const settings = surface.reads.settings.data();
  const write = surface.state.write;
  const route = surface.router.route();
  return ui.col(HEAD, [
    // One Tab stop for the topbar's whole set of controls, its arrow keys
    // moving between them and Space pressing the focused one: `focusGroup` is
    // the contract's roving tabindex, and a frame is the node that carries it
    // (`opencode.d.ts:1307-1311`). The set is the two section icons and the
    // three actions v1.4.0 put around them (`74e8fcfd:src/native/panel.tsx:228-299`);
    // left ungrouped, each of them was a Tab stop of its own.
    ui.frame({ ...PANEL_HEAD, direction: "row", key: "topbar", focusGroup: true }, [
      // The topbar's own order: Quota, Analytics, then the actions
      // (`74e8fcfd:src/native/panel.tsx:228-299`).
      navIcon(surface, view, "status", "Quota", QUOTA_SECTION, route.name === "quota"),
      navIcon(
        surface,
        view,
        "window-analytics",
        "Analytics",
        ANALYTICS_SECTION,
        analyticsTabOf(route) !== undefined,
      ),
      ui.text("Quota & Usage", TITLE, { grow: 1, truncate: true, role: "heading" }),
      settings?.values["dashboard.enabled"] === true
        ? ui.pill({ key: "web", text: "Web", icon: "globe", tone: "accent" })
        : null,
      ui.button({
        key: "refresh",
        text: "Refresh",
        icon: "refresh",
        variant: "ghost",
        size: "small",
        onPress: view.Handler(() => {
          surface.retry();
        }),
      }),
      // 1.4.0 drew the build-restart hint before the stale pair, and both
      // inside the actions after the section icons (`74e8fcfd:src/native/panel.tsx:262-263`).
      buildMismatchNode(surface),
      // The stale mark sits where 1.4.0's did: after the actions it followed,
      // before the gear (`74e8fcfd:src/native/panel.tsx:263-291`).
      staleGroup(surface, view),
      // 1.4.0's gear opened the host's settings page rather than a route
      // (`74e8fcfd:src/native/panel.tsx:283-291`, wired to
      // `ctx.layout.settings(SETTINGS_PAGE_ID)` at
      // `74e8fcfd:src/native/gui.tsx:95`), which is what this button does.
      ui.button({
        key: "open-settings",
        text: "Settings",
        icon: "settings-gear",
        variant: "ghost",
        size: "small",
        onPress: view.Handler(() => {
          surface.openSettings();
        }),
      }),
    ]),
    // The second header's row: the section's tabs on the left, and 1.4.0's
    // peak/off-peak strip at the end of the same row, on the Quota route only
    // (`74e8fcfd:src/native/panel.tsx:300-335`).
    route.name === "quota"
      ? ui.row({ key: "tabs-with-strip", gap: 8, align: "center", wrap: true }, [
          groupTabs(surface, view, route),
          ui.spacer(),
          temporalStripNode(surface, view),
        ])
      : groupTabs(surface, view, route),
    // Both halves of the write state are drawn: a change in flight says so, and
    // the outcome replaces it. A status nothing draws is a status the window
    // tracks for no one.
    write.status === "saving" ? ui.text("Saving…", NOTE) : null,
    write.status === "failed" ? ui.text(write.message ?? "The change was not saved.", NOTE) : null,
  ]);
}

function body(surface: Surface, view: View, narrow: boolean, version: string): UiNode {
  const status = statusLine(surface, view);
  const route = surface.router.route();

  // Every route draws its own answer; the home answer is the status line's and
  // the Analytics level's projects list, so no route waits for it to arrive.
  switch (route.name) {
    case "analytics":
      return analyticsSection(surface, view, version);
    case "models":
      return rankingSection(surface, view, version);
    case "project":
      return projectSection(surface, view, version, route.projectId);
    case "session":
      return sessionSection(surface, view, version, route);
    case "usage":
      // Usage reads and draws its own history over its own range, and nothing
      // else on the panel draws it; a Quota tab that waited for it would show a
      // loader for an answer it does not read.
      return usageBody(surface, view, status);
    case "model":
    case "provider":
      // W5 draws these pages; no control in this panel reaches them
      // (`./router.ts`), so there is no page here to draw and nothing invented
      // to stand in for one. The status line is what every route's frame opens
      // with.
      return ui.col(STACK, [status]);
    default:
      return ui.col(STACK, [status, quotaSection(surface, view, narrow, version)]);
  }
}

/**
 * The Usage tab: the stored history over the tab's own range, or the read that
 * has not landed.
 *
 * The quota answer is read here beside the history because the plots project
 * their runway from the same card rows (`74e8fcfd:src/ui/routes.tsx:499-511`),
 * and a payload that did not land, or one whose zone was kept from the last
 * reading, suppresses that projection exactly as the Quota cards do (`:507-512`).
 */
function usageBody(surface: Surface, view: View, status: UiNode | null): UiNode {
  const range = surface.router.usageRange();
  const read = surface.reads.usage(range);
  const failure = read.failure();
  const snapshot = read.data();
  const activityRead = surface.reads.usageActivityFor(range);
  const activity = activityRead.data();
  const shown = activity !== undefined && activity.range === range ? activity : undefined;
  const quota = surface.reads.quota;
  const quotaData = quota.data();
  // A missing or stale quota payload suppresses runway, exactly as on Quota
  // (`74e8fcfd:src/ui/routes.tsx:505-512`).
  const cardsStale =
    quotaData === undefined ||
    quotaData.stale === true ||
    quota.failure() !== undefined ||
    quota.fresh() < surface.reconnectEpoch();
  const body =
    snapshot === undefined || snapshot.range !== range
      ? ui.col(SECTION, [
          status,
          failure === undefined
            ? ui.loader({ key: "loading", role: "status", label: "Loading usage history" })
            : usageFailureNotice(view, surface, read, failure.message),
        ])
      : ui.col(STACK, [
          status,
          usageCardsNode({
            surface,
            view,
            snapshot,
            activity: shown,
            activityFailed: activityRead.failure() !== undefined,
            // The two revalidating states 1.4.0 marked busy beside the numbers
            // they keep (`74e8fcfd:src/ui/routes.tsx:607-611`).
            usageRefreshing: read.refreshing(),
            activityRefreshing: activityRead.refreshing() || shown?.stale === true,
            preferences: preferencesOf(surface.reads.settings.data()),
            cards: quotaData?.providers.cards,
            cardsStale,
            // The same server's zone across its reset instants: a runway
            // projection past the usage table's margin is dated by this one.
            quotaUtcOffsets: quotaData?.utcOffsets,
          }),
        ]);
  return body;
}

/**
 * The version the panel's body memo rebuilds on.
 *
 * It covers the reads the drawn route actually draws, and no others. A version
 * that also carried the grouped answer behind Models, the ranking behind
 * Analytics, or a session answer another route holds, rebuilt the Quota and
 * Usage bodies on every session-activity event — `sessions.changed` bumps
 * `analytics` and `drilldown` — while nothing they draw had changed. Only a read
 * a render asks for is created (`ensure` is what requests), so leaving one out
 * cannot start work either.
 *
 * The split, route by route:
 * - every body opens with the status line, which is the home answer's;
 * - the Quota cards are the quota answer's and follow the settings answer's
 *   display preferences;
 * - Analytics at the project list draws its grouped answer and the home answer's
 *   usage chart and projects; a level below draws its own project or session
 *   answer, and the session one ends with the recorded activity;
 * - Models draws its ranking;
 * - Usage draws its own history over the tab's range, the recorded activity
 *   beside it, and the quota cards its charts project runway from. Usage and
 *   Analytics are the two routes whose bodies draw a figure, so the palette those
 *   figures were decoded from and the charts' own inspection generation are part
 *   of them: a theme change re-decodes every plot, and a pointer or keyboard move
 *   redraws the Usage crosshair, the Analytics tooltip and the Analytics row's
 *   emphasis without touching any read (`./surface.ts`,
 *   `ChartWorkspace.interaction`).
 */
export function panelVersion(surface: Surface, narrow: boolean): string {
  const state = surface.state;
  const route = surface.router.route();
  const reads = surface.reads;
  const parts: string[] = [reads.home.version()];
  // The drawn route's own answers, from the one list the stale mark asks too
  // (`routeAnswerReads`).
  for (const read of routeAnswerReads(surface)) parts.push(read.version());
  // What the body draws without reporting its freshness: the Usage charts'
  // runway is the quota answer's, so a quota change must redraw them too.
  for (const read of surface.routeReads.support()) parts.push(read.version());
  // The Quota cards follow the settings answer's display preferences and the
  // lists its eye toggles write, so that answer is part of what the tab draws
  // even though no route's answer is the settings one.
  if (route.name === "quota") parts.push(reads.settings.version());
  // The Usage plots and the Analytics range chart are the chart-bearing views
  // wired so far. A theme change moves their palettes, and the pointer and the
  // keyboard move the Usage crosshair, the Analytics tooltip and the Analytics
  // row's emphasis; neither is a read, so neither reaches the list above
  // (`./charts/usage-step-chart-view.ts:555-607`, `./analytics-home.ts:443-475`).
  if (route.name === "usage" || route.name === "analytics") {
    const charts = surface.charts;
    parts.push(charts === undefined ? "" : `${charts.version()}:${charts.interaction()}`);
  }
  parts.push(
    // The place, both ranges, and what the panels' own controls chose: the
    // dimension, the order, the projects' order, the rows a press opened and the
    // outcome of every write. `touch` moves the last of those, and no read
    // reports any of them.
    surface.router.version(),
    state.dimension,
    state.sort,
    state.projectSort,
    String(state.revision),
    narrow ? "narrow" : "wide",
  );
  return parts.join("|");
}

/**
 * The embedded 1.4.0 dashboard, or nothing.
 *
 * The panel's whole region is the page once the host has built it: the dashboard
 * carries its own navigation, ranges and views, so drawing the native topbar and
 * range bar beside it would be a second, disagreeing set of controls. A page
 * that is still being created keeps the native panel for the frame or two it
 * takes; a host that cannot embed at all keeps it for good (`../embed/host.ts`).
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
  // Starting: the host is still building the surface. Declined: the native panel
  // draws, because that is what the window always drew.
  return embed.state() === "starting"
    ? ui.col(PANEL_BODY, { key: EMBED_PANEL }, [
        ui.loader({ key: "embed", role: "status", label: "Opening the dashboard." }),
      ])
    : undefined;
}

export function renderPanel(surface: Surface, view: View, props: PanelProps): UiNode {
  // The embed draws its own body and starts its own reads through the page, so
  // the native panel's read pass runs only when the native panel is what this
  // frame draws. Asking first would have the same heavy reads started twice.
  const embedded = embedPanel(surface);
  if (embedded !== undefined) return embedded;

  // Every read this frame draws was started by the route it draws, and only
  // while the host is showing the tab (`1.4.0:src/ui/routes.tsx:158`).
  surface.ensureReads(props.active);

  const narrow = props.placement === "mobile" || props.width < 340;
  const version = panelVersion(surface, narrow);
  const route = surface.router.route();

  // Only the routes the Analytics range scopes draw its selector, which is the
  // rule 1.4.0 applied to the same control (`74e8fcfd:src/ui/routing.ts:235-237`).
  // The Usage tab draws its own vocabulary in the same place, on that route
  // alone, exactly as 1.4.0's topbar did (`74e8fcfd:src/native/panel.tsx:339-355`).
  const rangeBar =
    route.name === "usage"
      ? ui.frame(RANGE_BAR, [
          ui.segmented({
            key: "usage-range",
            label: "Usage range",
            items: USAGE_RANGE_ITEMS,
            value: route.usageRange,
            onChange: view.Handler((event) => {
              const next = USAGE_RANGE_KEYS.find((candidate) => candidate === event.value);
              if (isUsageRangeKey(next)) surface.router.setUsageRange(next);
            }),
          }),
        ])
      : routeUsesRange(route)
        ? ui.frame(RANGE_BAR, [
            ui.segmented({
              key: "range",
              label: "Time range",
              items: RANGE_ITEMS,
              value: surface.router.range(),
              onChange: view.Handler((event) => {
                const range = RANGE_KEYS.find((candidate) => candidate === event.value);
                if (range !== undefined) surface.router.setRange(range);
              }),
            }),
          ])
        : null;

  // Whether this frame rebuilt the drawn route's body. A memo that answered
  // with the tree it kept asked for no chart, so its figures are still drawn
  // and must not be swept; a frame that built the tree asked for exactly the
  // placements that tree draws.
  let built = false;
  const panel = ui.col(TOP, [
    masthead(surface, view),
    rangeBar,
    ui.col(PANEL_BODY, { key: `body-${route.name}` }, [
      view.Memo(`panel-${route.name}`, version, () => {
        built = true;
        return body(surface, view, narrow, version);
      }),
    ]),
  ]);
  // The frame that built a body ends here: a placement it no longer asked for
  // belongs to a route, a range or a snapshot this frame left behind, and its
  // figure is released with it (`./charts/chart-host.ts:44-51`). Sweeping every
  // family is what gives the images back when the Usage tab is left; a cached
  // frame returns above without a sweep, because it asked for nothing and still
  // draws every image it kept.
  if (built) surface.charts?.endFrame();
  return panel;
}
