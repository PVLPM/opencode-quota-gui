/**
 * The Models and model-detail range chart: one stacked bar per bucket, one
 * segment per ranked series, from UI boxes.
 *
 * v1.4.0 drew both surfaces with one component,
 * `ModelUsageChart` (`74e8fcfd:src/ui/components/model-usage-chart.tsx`): a
 * stacked token bar per bucket with the series ranked by token volume, an
 * API-equivalent cost line on a right axis, a legend with each series' figure
 * and — when the grouping is by provider — that provider's own logo. The Models
 * page is that chart plus a Provider/Model switch
 * (`74e8fcfd:src/ui/views/models.tsx:139-160`); the model detail page is the same
 * chart under a breadcrumb and a title, with the totals strip widened by the
 * cache hit rate (`74e8fcfd:src/ui/views/model.tsx:63-72`).
 *
 * The geometry is reused, not rebuilt: `buildModelChartGeometry` ranks the
 * segments into each bucket (`src/ui/model-chart-geometry.ts:65`) and
 * `buildModelCostOverlayGeometry` derives the cost axis from the same series and
 * boundaries (`src/ui/model-cost-overlay.ts:70`). Only the drawing is new, and it
 * is a row of columns whose segments are boxes sized as shares of the plot
 * (`opencode.d.ts:355`), filled with a theme token (`opencode.d.ts:859`).
 *
 * Two things 1.4.0 did with a pointer cannot be a static node — a line that
 * becomes bars is one of them (there is no line node: `opencode.d.ts:11446-11610`),
 * and the hover subdivision of an active series into opposite-dimension children
 * is the other: `ui.tooltip` opens a surface from its trigger but hands nothing
 * back to the render (`opencode.d.ts:4301-4397`), and a render holds no state
 * (`opencode.d.ts:419-433`: `View` offers `Memo`, `Handler` and two flags). So the
 * cost line is a cost strip at the same values, and the subdivision stays with
 * the breakdown the panel already draws.
 */
import type {
  AnalyticsDimension,
  AnalyticsGroupSnapshot,
  AnalyticsSeries,
} from "../../../contracts/dashboard.js";
import { formatBucketTick, type ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import {
  axisRangeCaption,
  formatApiEquivalentCostTick,
  formatTokenCount,
} from "../../../ui/format-no-intl.js";
import {
  combineEstimates,
  disambiguatedIdentityLabel,
  formatCostText,
  rankSeries,
  seriesKey,
  usageTitle,
} from "../../../ui/model-analytics.js";
import {
  buildModelChartGeometry,
  DEFAULT_MODEL_USAGE_SIZE,
} from "../../../ui/model-chart-geometry.js";
import {
  type BucketCostStatus,
  buildModelCostOverlayGeometry,
} from "../../../ui/model-cost-overlay.js";
import { resolveProviderPresentation } from "../../../ui/provider-catalog.js";
import { SECTION } from "../design.js";
import {
  axisColumn,
  axisTitles,
  BAR_WIDTH_PCT,
  type ChartBar,
  type ChartColumn,
  type ChartDetail,
  type ChartFigure,
  type ChartLegendItem,
  chartFrame,
  plotRow,
  type StripCell,
  sharePercent,
  stripRow,
  tickRow,
} from "./chart-frame.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * A rank's ink, the app's categorical scale.
 *
 * v1.4.0's `RANK_COLOR_VARS` (`src/ui/model-analytics.ts:24-31`) held five CSS
 * variables in diagnosis order, with `--qg-rank-other` for the aggregate. A
 * plugin has no style sheet, so the same five ranks take the app's tile tokens.
 */
const RANK_INK: readonly Color[] = Object.freeze([
  "avatar-orange",
  "avatar-blue",
  "avatar-purple",
  "avatar-green",
  "avatar-cyan",
]);
/** The Other aggregate's ink: no identity of its own, so no hue of its own. */
const OTHER_INK: Color = "text-weaker";

/** The cost strip's ink per bucket status, as v1.4.0 tagged the same points. */
const COST_INK: Readonly<Record<BucketCostStatus, Color>> = Object.freeze({
  priced: "accent",
  zero: "accent",
  partial: "status-warning",
  unpriced: "text-weaker",
  empty: "text-weaker",
});

/** A rank's ink: the five ranks in order, then the aggregate's neutral. */
export function rankInk(index: number, kind: AnalyticsSeries["kind"]): Color {
  if (kind === "other") return OTHER_INK;
  return RANK_INK[index] ?? OTHER_INK;
}

/** One bucket's column: its ranked segments, and its cost on the second axis. */
export interface ModelUsageChartColumn extends ChartColumn {
  /** The bucket's API-equivalent cost, as the cost strip draws it. */
  cost: {
    /** Absent when the bucket is unpriced or empty: a gap in the strip. */
    heightPct?: number;
    fill: Color;
    /** v1.4.0's own cost text for the bucket total. */
    text: string;
  };
}

export interface ModelUsageChartModel {
  key: string;
  title: string;
  dimension: AnalyticsDimension;
  leftAxisTitle: string;
  rightAxisTitle: string;
  /** The token axis' ticks, top to bottom. */
  leftTicks: string[];
  /** The cost axis' ticks, top to bottom; empty when no bucket is priced. */
  rightTicks: string[];
  /** Whether any bucket carries a number for the cost axis. */
  hasCost: boolean;
  figures: ChartFigure[];
  legend: ChartLegendItem[];
  columns: ModelUsageChartColumn[];
  caption?: string;
  empty?: string;
}

export interface ModelUsageChartInput {
  snapshot: AnalyticsGroupSnapshot | undefined;
  /** The zone the payload dates its buckets in: `offsetFromSpans(snapshot.utcOffsets)`. */
  zone: ZoneOffset;
  /** A page's own title; the dimension's own name otherwise. */
  title?: string;
  key?: string;
}

/**
 * The chart's data: ranked segments, both axes, the legend and each bucket's
 * tooltip.
 *
 * Pure. The rank order is `rankSeries`, the same token-only order v1.4.0 gave
 * the chart, so the legend and the bars cannot disagree.
 */
export function buildModelUsageChartModel(input: ModelUsageChartInput): ModelUsageChartModel {
  const snapshot = input.snapshot;
  const dimension: AnalyticsDimension = snapshot?.dimension ?? "model";
  const buckets = snapshot?.buckets ?? [];
  const ranked = snapshot === undefined ? [] : rankSeries(snapshot.series);
  const geometry = buildModelChartGeometry(ranked, buckets, DEFAULT_MODEL_USAGE_SIZE);
  const cost = buildModelCostOverlayGeometry(ranked, buckets, geometry);
  const unit = snapshot?.bucketUnit ?? "hour";
  const labelIndexes = new Set(geometry.labelIndexes);
  const peers = ranked.flatMap((entry) => (entry.kind === "entity" ? [entry.identity] : []));
  const labelFor = (entry: AnalyticsSeries): string =>
    entry.kind === "other" ? "Other" : disambiguatedIdentityLabel(entry.identity, dimension, peers);

  const columns: ModelUsageChartColumn[] = buckets.map((boundary, bucketIndex) => {
    const bars: ChartBar[] = [];
    for (const segment of geometry.bars[bucketIndex]?.segments ?? []) {
      const entry = ranked[segment.seriesIndex];
      bars.push({
        key: `bar-${bucketIndex}-${segment.seriesIndex}`,
        fill: rankInk(segment.seriesIndex, entry?.kind ?? "other"),
        heightPct: sharePercent(segment.height, geometry.plot.height),
        widthPct: BAR_WIDTH_PCT,
        radius: segment.radius,
      });
    }
    const details: ChartDetail[] = [];
    for (const [seriesIndex, entry] of ranked.entries()) {
      const tokens = entry.buckets[bucketIndex];
      if (tokens === undefined || !(tokens.total > 0)) continue;
      details.push({
        key: `bucket-${bucketIndex}-series-${seriesIndex}`,
        label: labelFor(entry),
        value: `${formatExactCount(tokens.total)} · ${formatCostText(tokens)}`,
      });
    }
    const point = cost.points[bucketIndex];
    const estimate = combineEstimates(
      ranked.flatMap((entry) => {
        const tokens = entry.buckets[bucketIndex];
        return tokens === undefined ? [] : [tokens];
      }),
    );
    details.push({
      key: `bucket-${bucketIndex}-estimate`,
      label: "API-equivalent total",
      value: formatCostText(estimate),
    });
    const status: BucketCostStatus = point?.status ?? "empty";
    const numeric = point !== undefined && point.y !== null;
    return {
      key: `bucket-${bucketIndex}`,
      label: labelIndexes.has(bucketIndex)
        ? formatBucketTick(boundary.startMs, unit, input.zone)
        : "",
      ariaLabel: bucketLabel(
        unit,
        boundary.startMs,
        boundary.endMs,
        input.zone,
        formatExactCount(estimate.total),
        details,
      ),
      head: {
        key: `bucket-${bucketIndex}-head`,
        label: bucketRange(boundary.startMs, boundary.endMs, unit, input.zone),
        value: formatExactCount(estimate.total),
      },
      bars,
      details,
      cost: {
        ...(numeric && point?.cost !== undefined && point.cost !== null
          ? { heightPct: sharePercent(point.cost, cost.scaleMax) }
          : {}),
        fill: COST_INK[status],
        text: formatCostText(estimate),
      },
    };
  });

  const totals = snapshot?.totals;
  const figures: ChartFigure[] =
    totals === undefined
      ? []
      : [
          {
            key: "tokens",
            label: "Processed tokens",
            value: formatExactCount(totals.total),
            emphasis: "primary",
          },
          {
            key: "cost",
            label: "API-equivalent estimate",
            value: formatCostText(totals),
          },
        ];

  const legend: ChartLegendItem[] = ranked.map((entry, index) => {
    const logoKey =
      dimension === "provider" && entry.kind === "entity"
        ? resolveProviderPresentation(entry.identity.kind === "known" ? entry.identity.id : "")
            .logoKey
        : undefined;
    return {
      key: `legend-${seriesKey(entry, dimension)}`,
      label: labelFor(entry),
      value: formatTokenCount(entry.tokens.total),
      fill: rankInk(index, entry.kind),
      ...(logoKey === undefined ? {} : { logoKey }),
    };
  });

  const last = buckets.at(-1);
  const caption =
    last === undefined
      ? undefined
      : axisRangeCaption(
          // The inclusive end, so a completed local day prints one date.
          formatBucketTick(
            unit === "day" && last.endMs > last.startMs ? last.endMs - 1 : last.endMs,
            unit,
            input.zone,
          ),
          buckets.length,
          geometry.labelIndexes,
        );

  return {
    key: input.key ?? "models-ranking",
    title: input.title ?? usageTitle(dimension),
    dimension,
    leftAxisTitle: "TOKEN USAGE",
    rightAxisTitle: "API-EQUIVALENT ($)",
    leftTicks: geometry.ticks.map((tick) => formatTokenCount(tick.value)),
    rightTicks: cost.hasNumeric
      ? cost.ticks.map((tick) => formatApiEquivalentCostTick(tick.value, cost.tickStep))
      : [],
    hasCost: cost.hasNumeric,
    figures,
    legend,
    columns,
    ...(caption === undefined ? {} : { caption }),
    ...(ranked.length === 0 || buckets.length === 0 ? { empty: "No activity in this range." } : {}),
  };
}

/** The Models page's chart: the same model, named for that page. */
export function buildModelsRankingChartModel(input: ModelUsageChartInput): ModelUsageChartModel {
  return buildModelUsageChartModel({ ...input, key: input.key ?? "models-ranking" });
}

/** `15:04 – 16:04`, or the one date a completed day prints. */
function bucketRange(
  startMs: number,
  endMs: number,
  unit: "hour" | "day",
  zone: ZoneOffset,
): string {
  const start = formatBucketTick(startMs, unit, zone);
  const inclusiveEnd = unit === "day" ? (endMs > startMs ? endMs - 1 : endMs) : endMs;
  const end = formatBucketTick(inclusiveEnd, unit, zone);
  return start === end ? start : `${start} – ${end}`;
}

/**
 * One bucket's accessible name: its tick, its exact total and every series row
 * the tooltip carries — v1.4.0's `bucketLabel`
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:222-229`).
 */
function bucketLabel(
  unit: "hour" | "day",
  startMs: number,
  endMs: number,
  zone: ZoneOffset,
  total: string,
  details: readonly ChartDetail[],
): string {
  return [
    bucketRange(startMs, endMs, unit, zone),
    `total ${total} tokens`,
    ...details.map((detail) => `${detail.label} ${detail.value}`),
  ].join(", ");
}

/** One cost cell: the bucket's own value on the cost axis, or its gap. */
function costCell(column: ModelUsageChartColumn): StripCell {
  return {
    key: `${column.key}-cost`,
    ...(column.cost.heightPct === undefined ? {} : { heightPct: column.cost.heightPct }),
    fill: column.cost.fill,
    label: `API-equivalent ${column.cost.text}`,
  };
}

/**
 * The chart itself.
 *
 * `actions` lets a page place its own controls beside the heading, as the
 * Models page did with its Provider/Model switch; the model stays plain data.
 */
export function renderModelUsageChart(
  model: ModelUsageChartModel,
  options: { actions?: readonly UiNode[] } = {},
): UiNode {
  const body = ui.col(SECTION, { key: `${model.key}-body` }, [
    axisTitles(
      `${model.key}-axis-titles`,
      model.leftAxisTitle,
      model.hasCost ? model.rightAxisTitle : undefined,
    ),
    plotRow(
      `${model.key}-plot`,
      axisColumn(`${model.key}-left-axis`, model.leftTicks),
      model.columns,
      model.hasCost ? axisColumn(`${model.key}-right-axis`, model.rightTicks) : null,
    ),
    tickRow(`${model.key}-bucket-ticks`, model.columns),
    model.hasCost
      ? stripRow(
          `${model.key}-cost-strip`,
          model.columns.map((column) => costCell(column)),
        )
      : null,
  ]);
  return chartFrame({
    key: model.key,
    title: model.title,
    figures: model.figures,
    legend: model.legend,
    body,
    ...(options.actions === undefined ? {} : { actions: options.actions }),
    ...(model.caption === undefined ? {} : { caption: model.caption }),
    ...(model.empty === undefined ? {} : { empty: model.empty }),
  });
}

/** The Models page's chart. */
export function renderModelsRankingChart(
  model: ModelUsageChartModel,
  options: { actions?: readonly UiNode[] } = {},
): UiNode {
  return renderModelUsageChart(model, options);
}
