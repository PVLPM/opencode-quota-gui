/**
 * The model (or provider) detail page's chart: the ranked bucket chart under a
 * breadcrumb whose steps are links, its totals strip widened by the cache hit rate.
 *
 * v1.4.0's detail page was `ModelDetailView`
 * (`74e8fcfd:src/ui/views/model.tsx:34-131`): a breadcrumb trail
 * `Analytics › Models › <label>` where the first two steps were `<a href>`s into the
 * dashboard's own routes (`:78-94`), the entity's own name as the page title, then
 * the Models chart and its breakdown. Its totals strip is the shared Analytics one —
 * total tokens, the API-equivalent estimate and the session count
 * (`src/ui/summary-items.tsx:11-33`) — plus a cache hit rate when the existing cache
 * semantics yield a denominator (`74e8fcfd:src/ui/views/model.tsx:63-72`).
 *
 * The chart itself is the component the Models page draws, so this module reuses
 * `buildModelUsageChartModel` and the chart's own view instead of repeating them:
 * only the page frame, the title, the trail and the extra figure are new, and the
 * figure and its image cache stay the Models page's own.
 *
 * The trail is in-panel navigation, not a set of URLs. v1.4.0's two leading steps
 * were `<a href>`s into the dashboard's routes (`74e8fcfd:src/ui/views/model.tsx:78-94`),
 * because a browser could follow one. A host link is a different thing: `ui.rich`
 * draws an inline `href` and reports the activation to the *plugin*
 * (`event.href`, `opencode.d.ts:562-566`, `:952-955`), so an `href` here would name
 * a target nothing on this page can act on — and the window cannot even spell one,
 * because `src/ui/routing.ts` reads `Storage`, `URLSearchParams` and `Location` and
 * the window's program has no DOM (`tsconfig.psychoscript.json`'s `lib`). What a
 * step carries instead is where the reader is going, in the dashboard's own
 * vocabulary: a {@link ModelDetailTarget} naming the page, its range and — for the
 * Models list — the grouping it was showing. The two leading steps are separate
 * pressable, focusable nodes with `role` `link` (`opencode.d.ts:154`, `:819`, `:821`,
 * `:929-930`, `:934`) that hand that target to the page's `onNavigate`, which is the
 * one place the routes exist: one Tab stop for the trail, the arrow keys between its
 * links and Space or Return following the focused one, the keyboard model a frame's
 * `focusGroup` gives a set of controls (`opencode.d.ts:1307-1311`). The step the page
 * is on carries no target and reads as plain text, as 1.4.0's `aria-current="page"`
 * step did (`src/ui/styles.css:410-412`).
 * The panel wiring that answers `onNavigate` comes with the panel; a page that
 * supplies no handler draws the trail as text rather than as links nothing answers.
 */
import type {
  AnalyticsDimension,
  AnalyticsEntityIdentity,
  AnalyticsGroupSnapshot,
  UtcOffsetSpan,
} from "../../../contracts/dashboard.js";
import type { RangeKey } from "../../../contracts/ranges.js";
import type { ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import { cacheHitRate } from "../../../ui/chart-geometry.js";
import { formatPercentExact } from "../../../ui/format-no-intl.js";
import { formatCostText, identityLabel, usageTitle } from "../../../ui/model-analytics.js";
import { TITLE } from "../design.js";
import type { ChartFigure } from "./chart-frame.js";
import {
  API_EQUIVALENT_FIGURE_NAME,
  apiEquivalentFigureTitle,
  buildModelUsageChartModel,
  type ModelUsageChartModel,
  type ModelUsageChartPalette,
} from "./models-ranking-chart.js";
import type { ModelUsageChartView } from "./models-ranking-chart-view.js";

const ui: UiLibrary = require("@opencode/ui");

const DETAIL: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6 });
/** The trail's own line: a flex row with a gap, as `.qg-breadcrumbs` was (`styles.css:389-396`). */
const TRAIL_ROW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 8, align: "center", wrap: true });
/** The trail's own type: `--qg-text-muted` at the app's small size (`styles.css:389-396`). */
const TRAIL: UiTextProps = Object.freeze<UiTextProps>({ size: 11 });
/** A step that leads somewhere: a link's own ink, and the pointer a link shows. */
const TRAIL_LINK: UiBoxProps = Object.freeze<UiBoxProps>({ cursor: "pointer" });
/**
 * The chevron between two steps is decoration: the trail's own name is the label.
 *
 * It is drawn in the trail's own ink, which is `--qg-text-muted` #969696
 * (`74e8fcfd:src/ui/styles.css:394`), not the hint tone below it: 1.4.0's chevrons were
 * spans inside `.qg-breadcrumbs` and inherited the trail's colour like the steps beside
 * them. A hint `ui.text` would ink them `text-weaker`, one step quieter than the row
 * they divide.
 */
const TRAIL_SEPARATOR: UiTextProps = Object.freeze<UiTextProps>({ ...TRAIL, color: "text-weak" });
const TRAIL_SEPARATOR_TEXT = "›";

/**
 * Where a trail step leads: a page of the dashboard, with the range it is shown at.
 *
 * It is the dashboard's own vocabulary rather than a URL, because the URL is not
 * this window's to write: the page that owns the routes turns one of these into a
 * `formatPath` string (`src/ui/routing.ts:151`). The grouping travels with the Models
 * list because a list grouped by provider and one grouped by model are two different
 * answers to the same range.
 */
export type ModelDetailTarget =
  | { readonly page: "analytics"; readonly range: RangeKey }
  | {
      readonly page: "models";
      readonly range: RangeKey;
      readonly group: AnalyticsDimension;
    };

/**
 * One step of the detail page's trail: its text, whether the page is here, and where
 * it leads.
 *
 * v1.4.0's two leading steps went somewhere and the last one was the current page
 * (`74e8fcfd:src/ui/views/model.tsx:78-95`), so a step carries a target exactly when
 * it is somewhere the reader can go.
 */
export interface DetailCrumb {
  key: string;
  label: string;
  current: boolean;
  /** The page this step leads to, when the page can leave the current one. */
  target?: ModelDetailTarget;
}

export interface ModelDetailChartModel {
  key: string;
  /** `Analytics › Models › <label>`, as v1.4.0's breadcrumb read. */
  breadcrumbs: DetailCrumb[];
  /** The entity's own name, which the page head carried. */
  title: string;
  /** The same chart the Models page draws, with this page's figures. */
  chart: ModelUsageChartModel;
}

export interface ModelDetailChartInput {
  snapshot: AnalyticsGroupSnapshot;
  identity: AnalyticsEntityIdentity;
  /** The zone the payload dates its buckets in. */
  zone: ZoneOffset;
  /** The payload's own offset table, when it has one, which keys the figure. */
  utcOffsets?: readonly UtcOffsetSpan[];
  /** The inks the caller resolved for the theme in use, as the chart takes them. */
  palette: ModelUsageChartPalette;
  /**
   * The grouping the Models list was showing, which the middle step names.
   *
   * It is the list's grouping, not this payload's: a detail page groups its entity by
   * the opposite dimension, so `snapshot.dimension` is the wrong answer here. v1.4.0
   * read it off the route it was opened from and fell back to the Models default
   * (`74e8fcfd:src/ui/views/model.tsx:78-87`), so the fallback is `model`.
   */
  modelsGroup?: AnalyticsDimension;
}

/** What a page adds to the chart it draws: its controls, and where its trail goes. */
export interface ModelDetailRenderOptions {
  /** The page's own controls, beside the chart's heading. */
  actions?: readonly UiNode[];
  /**
   * A trail step's own navigation, with the page and range it asks for.
   *
   * The panel that owns the routes answers it — `formatPath` for the target, then the
   * page's own switch — which is why the window hands over a target rather than a
   * URL (`opencode.d.ts:562-566`). A page that supplies nothing draws the steps as
   * text rather than as links nothing would answer.
   */
  onNavigate?: (target: ModelDetailTarget) => void;
}

/**
 * The detail page's data.
 *
 * Pure: the label is `identityLabel`, the rate is `cacheHitRate` on the payload's
 * own totals, the routes are `formatPath`'s, and the chart is the Models builder's
 * own answer.
 */
export function buildModelDetailChartModel(input: ModelDetailChartInput): ModelDetailChartModel {
  const snapshot = input.snapshot;
  const label = identityLabel(input.identity, "model");
  const range = snapshot.range;
  const chart = buildModelUsageChartModel({
    snapshot,
    zone: input.zone,
    palette: input.palette,
    title: usageTitle(snapshot.dimension),
    key: "model-detail-chart",
    figures: detailFigures(snapshot),
    ...(input.utcOffsets === undefined ? {} : { utcOffsets: input.utcOffsets }),
  });
  return {
    key: "model-detail",
    breadcrumbs: [
      // The list this detail page was opened from, at the same range
      // (`74e8fcfd:src/ui/views/model.tsx:78-87`: `formatPath({name:"analytics"}, range)`).
      {
        key: "analytics",
        label: "Analytics",
        current: false,
        target: { page: "analytics", range },
      },
      {
        key: "models",
        label: "Models",
        current: false,
        target: { page: "models", range, group: input.modelsGroup ?? "model" },
      },
      // The page itself: the last step is where the reader already is, so it is text.
      { key: "entity", label, current: true },
    ],
    title: label,
    chart,
  };
}

/**
 * The detail page's strip: the shared three, then the rate.
 *
 * A rate with no input-side traffic has no denominator — no figure, not 0%
 * (`74e8fcfd:src/ui/views/model.tsx:63-72`).
 */
function detailFigures(snapshot: AnalyticsGroupSnapshot): ChartFigure[] {
  const figures: ChartFigure[] = [
    {
      key: "total",
      label: "Total tokens",
      value: formatExactCount(snapshot.totals.total),
      emphasis: "primary",
    },
    {
      key: "cost",
      label: "API-equivalent estimate",
      value: formatCostText(snapshot.totals),
      // The shared Analytics strip's own estimate row carried a `CostInfo` beside it
      // (`74e8fcfd:src/ui/summary-items.tsx:19-27`), so the detail page's figure says
      // what the estimate is as well as what this total is.
      title: apiEquivalentFigureTitle(snapshot.totals),
      // The shared strip's `CostInfo` named its trigger
      // (`74e8fcfd:src/ui/components/cost-estimate.tsx:23`).
      name: API_EQUIVALENT_FIGURE_NAME,
    },
    {
      key: "sessions",
      label: "Sessions",
      value: formatExactCount(snapshot.sessionCount),
    },
  ];
  const rate = cacheHitRate(snapshot.totals);
  if (rate !== null) {
    figures.push({ key: "rate", label: "Cache hit rate", value: formatPercentExact(rate) });
  }
  return figures;
}

/**
 * One step of the trail: a link the page answers, or the text of a step that leads
 * nowhere.
 *
 * v1.4.0 laid the trail out as a flex row with a gap and drew its chevrons between
 * the steps (`74e8fcfd:src/ui/views/model.tsx:78-95`, `src/ui/styles.css:389-412`).
 * That is the shape here too — each step is its own node, so each link is its own
 * Tab stop rather than one stop for the whole line, which is what three `<a>`s and a
 * span were. A step is a link only when the page supplies both the target it names
 * and the handler that answers it: a `role="link"` node with no press would be a
 * control the keyboard can reach and nothing can operate.
 */
function stepNode(
  crumb: DetailCrumb,
  onNavigate: ((target: ModelDetailTarget) => void) | undefined,
): UiNode {
  const target = crumb.target;
  const label = ui.text(
    crumb.label,
    crumb.current
      ? // The step the page is on reads at full strength, as `[aria-current="page"]` did
        // (`src/ui/styles.css:410-412`); the others stay quiet in the trail's own ink
        // (`:398-408`, `--qg-text-muted` #969696), which is this window's `text-weak`.
        // `text-weaker` is the hint tone below it, and a step is a step, not a hint.
        { ...TRAIL, color: "text-strong" }
      : { ...TRAIL, color: "text-weak" },
    { key: "label" },
  );
  if (target === undefined || onNavigate === undefined) {
    return ui.box({ key: crumb.key }, [label]);
  }
  return ui.box(
    { ...TRAIL_LINK, role: "link", focusable: true },
    {
      key: crumb.key,
      label: crumb.label,
      onPress: () => onNavigate(target),
    },
    [label],
  );
}

/**
 * The trail: the steps, a chevron between each pair, in one named row.
 *
 * The chevron is a node of its own rather than a character inside a step's text, so
 * it is never part of a link's name — 1.4.0 marked each one `aria-hidden`
 * (`74e8fcfd:src/ui/views/model.tsx:79-89`), and the host has no `aria-hidden` in its
 * role list to carry that (`opencode.d.ts:154`), so the chevron stays outside the
 * node that is pressable and reads in the trail's own quiet ink.
 *
 * A trail with links is a frame with `focusGroup`, because pressing a focused control
 * is the host's `focusGroup` and only a frame sets it (`opencode.d.ts:1307-1311`):
 * one Tab stop for the whole trail, the arrow keys moving between the links, and Space
 * following the focused step. The role is `group`, so Left and Right move as well;
 * that is the trade `opencode.d.ts:1308` states — a `list` moves on Up and Down only
 * and adds Return, "Left and Right as well otherwise" loses it — and this trail is a
 * row read left to right, so Left and Right are kept and Return is the key this costs.
 * It is 1.4.0's own key for an `<a>` (`74e8fcfd:src/ui/views/model.tsx:76-91`), and no
 * role the host offers gives both (see the note in `chart-frame.ts`). 1.4.0's trail
 * was a `<nav aria-label="Breadcrumb">`; the role list has no `nav`
 * (`opencode.d.ts:154`), so `group` is the name the host can carry. A trail the page
 * draws as text has nothing to press, so it stays a plain row.
 */
function trailNode(
  crumbs: readonly DetailCrumb[],
  onNavigate: ((target: ModelDetailTarget) => void) | undefined,
): UiNode {
  const items: UiNode[] = [];
  for (const crumb of crumbs) {
    if (items.length > 0) {
      items.push(ui.text(TRAIL_SEPARATOR_TEXT, TRAIL_SEPARATOR, { key: `separator-${crumb.key}` }));
    }
    items.push(stepNode(crumb, onNavigate));
  }
  const linked = onNavigate !== undefined && crumbs.some((crumb) => crumb.target !== undefined);
  const naming = { key: "breadcrumbs", label: "Breadcrumb" };
  return linked
    ? ui.frame(
        { ...TRAIL_ROW, direction: "row" },
        { ...naming, role: "group", focusGroup: true },
        items,
      )
    : ui.row(TRAIL_ROW, { ...naming, role: "group" }, items);
}

/**
 * The detail page's chart: the trail, the entity's name, then the chart itself.
 *
 * The chart is the caller's own view — the Models page's, when both pages are
 * mounted — so the figure, its image and its cache are that one chart's, and this
 * page adds only the frame above it.
 */
export function renderModelDetailChart(
  model: ModelDetailChartModel,
  chart: ModelUsageChartView,
  options: ModelDetailRenderOptions = {},
): UiNode {
  return ui.col(DETAIL, { key: model.key }, [
    trailNode(model.breadcrumbs, options.onNavigate),
    ui.text(model.title, TITLE, { key: `${model.key}-title`, role: "heading" }),
    chart.render(model.chart, {
      ...(options.actions === undefined ? {} : { actions: options.actions }),
    }),
  ]);
}
