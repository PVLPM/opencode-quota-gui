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
 * The trail reads as text: `Analytics › Models › <label>`, the first two steps as
 * quiet as v1.4.0 left them and the last at full strength.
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
const TRAIL_ROW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 8, align: "center", wrap: true });
/** A step: `--qg-text-muted` at the app's small size (`74e8fcfd:src/ui/styles.css:389-396`). */
const TRAIL_STEP: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weaker",
  noWrap: true,
});
/** The step the page is on: the same type at full strength. */
const TRAIL_CURRENT: UiTextProps = Object.freeze<UiTextProps>({
  ...TRAIL_STEP,
  color: "text-strong",
});
/** The chevron between two steps is decoration: the trail's own name is the label. */
const TRAIL_SEPARATOR = "›";

/** One step of the detail page's trail: its text, and whether the page is here. */
export interface DetailCrumb {
  key: string;
  label: string;
  current: boolean;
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
}

/** What a page adds to the chart it draws: its own controls. */
export interface ModelDetailRenderOptions {
  /** The page's own controls, beside the chart's heading. */
  actions?: readonly UiNode[];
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
      { key: "analytics", label: "Analytics", current: false },
      { key: "models", label: "Models", current: false },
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
 * The trail: one row of steps separated by the app's own chevron glyph.
 *
 * v1.4.0 laid it out as a flex row with a gap (`74e8fcfd:src/ui/styles.css:389-412`),
 * the leading steps muted and the current one at full strength.
 */
function trailNode(crumbs: readonly DetailCrumb[]): UiNode {
  const children: (UiNode | null)[] = [];
  crumbs.forEach((crumb, index) => {
    if (index > 0) children.push(ui.text(TRAIL_SEPARATOR, CHEVRON, { key: `sep-${crumb.key}` }));
    children.push(
      ui.text(crumb.label, crumb.current ? TRAIL_CURRENT : TRAIL_STEP, {
        key: `crumb-${crumb.key}`,
      }),
    );
  });
  return ui.row(TRAIL_ROW, { key: "breadcrumbs", role: "group", label: "Breadcrumb" }, children);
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
    trailNode(model.breadcrumbs),
    ui.text(model.title, TITLE, { key: `${model.key}-title`, role: "heading" }),
    chart.render(model.chart, {
      ...(options.actions === undefined ? {} : { actions: options.actions }),
    }),
  ]);
}
