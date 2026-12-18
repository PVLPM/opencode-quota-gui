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
 * The trail's links are host links: `ui.rich` renders a segment with an `href` as an
 * inline link and reports its activation through `onLink` with the target in
 * `event.href` (`opencode.d.ts:11466-11470`, `:1428-1436`, `:563-566`), which is what
 * an `<a>` was. The window does not own the dashboard's route vocabulary — it cannot
 * even reach it, because `src/ui/routing.ts` reads `Storage`, `URLSearchParams` and
 * `Location` and the window's program has no DOM (`tsconfig.psychoscript.json`'s
 * `lib`) — so the targets arrive from the page, as `formatPath`'s own strings
 * (`src/ui/routing.ts:151`). A page that has no route to offer leaves them out and
 * the steps read as text.
 */
import type {
  AnalyticsDimension,
  AnalyticsEntityIdentity,
  AnalyticsGroupSnapshot,
  UtcOffsetSpan,
} from "../../../contracts/dashboard.js";
import type { ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import { cacheHitRate } from "../../../ui/chart-geometry.js";
import { formatPercentExact } from "../../../ui/format-no-intl.js";
import {
  costValueTitle,
  formatCostText,
  identityLabel,
  usageTitle,
} from "../../../ui/model-analytics.js";
import { HINT, TITLE } from "../design.js";
import type { ChartFigure } from "./chart-frame.js";
import {
  buildModelUsageChartModel,
  type ModelUsageChartModel,
  type ModelUsageChartPalette,
} from "./models-ranking-chart.js";
import type { ModelUsageChartView } from "./models-ranking-chart-view.js";

const ui: UiLibrary = require("@opencode/ui");

const DETAIL: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6 });
const CHEVRON: UiTextProps = Object.freeze<UiTextProps>({ ...HINT, size: 11 });
/** The trail's own type: `--qg-text-muted` at the app's small size (`styles.css:389-396`). */
const TRAIL: UiTextProps = Object.freeze<UiTextProps>({ size: 11 });
/** The chevron between two steps is decoration: the trail's own name is the label. */
const TRAIL_SEPARATOR = "›";

/**
 * One step of the detail page's trail: its text, whether the page is here, and where
 * it leads.
 *
 * v1.4.0's two leading steps were links and the last one was the current page
 * (`74e8fcfd:src/ui/views/model.tsx:78-95`), so a step carries a `href` exactly when
 * it is somewhere the reader can go.
 */
export interface DetailCrumb {
  key: string;
  label: string;
  current: boolean;
  /** The route this step leads to, when the page can leave the current one. */
  href?: string;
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
  /** The grouping the Models list was using, which the middle step names. */
  modelsGroup?: AnalyticsDimension;
  /**
   * Where the two leading steps lead, as the page's own route text.
   *
   * v1.4.0 built them with `formatPath`
   * (`74e8fcfd:src/ui/views/model.tsx:78-94`): the Analytics list's route, and the
   * Models list's at the grouping it was showing. A page supplies the same strings
   * from the module that owns them, and a step with no target reads as text.
   */
  links?: ModelDetailLinks;
}

/** The routes a detail page's trail offers, one per leading step. */
export interface ModelDetailLinks {
  /** `Analytics`: the list this detail page was opened from. */
  analytics?: string;
  /** `Models`: the list, at the grouping the detail page belongs to. */
  models?: string;
}

/** What a page adds to the chart it draws: its controls, and where its links go. */
export interface ModelDetailRenderOptions {
  /** The page's own controls, beside the chart's heading. */
  actions?: readonly UiNode[];
  /**
   * A trail step's own route, as the page answers a link.
   *
   * `ui.rich` reports an activated link through `onLink` with the target in
   * `event.href` (`opencode.d.ts:1428-1436`); a page that keeps no routes can leave
   * this out, and the steps then read as text rather than as links the host would
   * draw and nothing would answer.
   */
  onNavigate?: UiHandler;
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
  const links = input.links ?? {};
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
      {
        key: "analytics",
        label: "Analytics",
        current: false,
        ...(links.analytics === undefined ? {} : { href: links.analytics }),
      },
      {
        key: "models",
        label: "Models",
        current: false,
        ...(links.models === undefined ? {} : { href: links.models }),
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
      title: costValueTitle(snapshot.totals),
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
 * The trail: one rich text whose steps are spaced rather than separated by nodes.
 *
 * v1.4.0 laid the trail out as a flex row with a gap and drew its chevrons between
 * the steps (`74e8fcfd:src/ui/views/model.tsx:78-95`, `src/ui/styles.css:389-412`).
 * A rich text is one line of segments — a link is a segment's `href`
 * (`opencode.d.ts:744-761`) — so the chevron travels inside the text and the gap
 * becomes spaces around it.
 */
function trailNode(crumbs: readonly DetailCrumb[], onNavigate?: UiHandler): UiNode {
  const items: UiRichItem[] = [];
  crumbs.forEach((crumb, index) => {
    if (index > 0) items.push(` ${TRAIL_SEPARATOR} `);
    items.push({
      text: crumb.label,
      // The step the page is on reads as the page's own name; the others stay quiet
      // until the pointer is over them, which is what the stylesheet's two colours
      // were (`src/ui/styles.css:398-412`).
      color: crumb.current ? "text-strong" : "text-weaker",
      ...(crumb.href === undefined ? {} : { href: crumb.href, underline: false as const }),
    });
  });
  return ui.rich(items, TRAIL, {
    key: "breadcrumbs",
    role: "group",
    label: "Breadcrumb",
    ...(onNavigate === undefined ? {} : { onLink: onNavigate }),
  });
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
