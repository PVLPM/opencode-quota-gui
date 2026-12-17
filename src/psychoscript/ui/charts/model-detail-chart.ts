/**
 * The model (or provider) detail page's chart: the ranked bucket chart under a
 * breadcrumb, its totals strip widened by the cache hit rate.
 *
 * v1.4.0's detail page was `ModelDetailView`
 * (`74e8fcfd:src/ui/views/model.tsx:34-131`): a breadcrumb trail
 * `Analytics › Models › <label>`, the entity's own name as the page title, then
 * the Models chart and its breakdown. Its totals strip is the shared Analytics
 * one — total tokens, the API-equivalent estimate and the session count
 * (`src/ui/summary-items.tsx:11-33`) — plus a cache hit rate when the existing
 * cache semantics yield a denominator (`74e8fcfd:src/ui/views/model.tsx:63-72`).
 *
 * The chart itself is the component the Models page draws, so this module reuses
 * `buildModelUsageChartModel` and `renderModelUsageChart` instead of repeating
 * them: only the page frame, the title and the extra figure are new.
 */
import type {
  AnalyticsDimension,
  AnalyticsEntityIdentity,
  AnalyticsGroupSnapshot,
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
  renderModelUsageChart,
} from "./models-ranking-chart.js";

const ui: UiLibrary = require("@opencode/ui");

const DETAIL: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6 });
const CRUMBS: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, align: "center", wrap: true });
const CRUMB: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weaker",
  noWrap: true,
});
const CRUMB_CURRENT: UiTextProps = Object.freeze<UiTextProps>({
  ...CRUMB,
  color: "text-strong",
});
const CHEVRON: UiTextProps = Object.freeze<UiTextProps>({ ...HINT, size: 11 });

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
  /** The grouping the Models list was using, named in the middle crumb. */
  modelsGroup?: AnalyticsDimension;
}

/**
 * The detail page's data.
 *
 * Pure: the label is `identityLabel`, the rate is `cacheHitRate` on the
 * payload's own totals, and the chart is the Models builder's own answer.
 */
export function buildModelDetailChartModel(input: ModelDetailChartInput): ModelDetailChartModel {
  const snapshot = input.snapshot;
  const label = identityLabel(input.identity, "model");
  const chart = buildModelUsageChartModel({
    snapshot,
    zone: input.zone,
    title: usageTitle(snapshot.dimension),
    key: "model-detail-chart",
  });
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
  // A rate with no input-side traffic has no denominator: no figure, not 0%.
  const rate = cacheHitRate(snapshot.totals);
  if (rate !== null) {
    figures.push({ key: "rate", label: "Cache hit rate", value: formatPercentExact(rate) });
  }
  return {
    key: "model-detail",
    breadcrumbs: [
      { key: "analytics", label: "Analytics", current: false },
      {
        key: "models",
        label: input.modelsGroup === undefined ? "Models" : `Models · ${input.modelsGroup}`,
        current: false,
      },
      { key: "entity", label, current: true },
    ],
    title: label,
    chart: { ...chart, figures },
  };
}

/** The trail: its crumb texts separated by the app's own chevron glyph. */
function crumbsNode(crumbs: readonly DetailCrumb[]): UiNode {
  const children: (UiNode | null)[] = [];
  crumbs.forEach((crumb, index) => {
    if (index > 0) children.push(ui.text("›", CHEVRON, { key: `sep-${crumb.key}` }));
    children.push(
      ui.text(crumb.label, crumb.current ? CRUMB_CURRENT : CRUMB, {
        key: `crumb-${crumb.key}`,
      }),
    );
  });
  return ui.row(CRUMBS, { key: "breadcrumbs", role: "group", label: "Breadcrumb" }, children);
}

/**
 * The detail page's chart: the trail, the entity's name, then the chart.
 *
 * v1.4.0 put the breadcrumb and its own `h2` above the chart shell
 * (`74e8fcfd:src/ui/views/model.tsx:76-112`); here the trail is a labelled row
 * and the name a heading above the chart's own.
 */
export function renderModelDetailChart(model: ModelDetailChartModel): UiNode {
  return ui.col(DETAIL, { key: model.key }, [
    crumbsNode(model.breadcrumbs),
    ui.text(model.title, TITLE, { key: `${model.key}-title`, role: "heading" }),
    renderModelUsageChart(model.chart),
  ]);
}
