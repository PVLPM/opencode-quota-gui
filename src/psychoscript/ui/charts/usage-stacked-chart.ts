/**
 * The Analytics range chart: a stacked token bar per bucket, from UI boxes.
 *
 * v1.4.0's `UsageChart` (`74e8fcfd:src/ui/components/usage-chart.tsx`) drew five
 * additive categories stacked bottom to top in one fixed order, a derived
 * cache-hit-rate series on a second axis, a legend carrying each category's
 * total, a token axis and a tick per labelled bucket. The geometry behind it is
 * still in this tree and is still pure, so this module *reuses* it rather than
 * recomputing it: `buildUsageGeometry` places the bars, chooses the visible
 * categories, the ticks, the label stride and the rate points
 * (`src/ui/chart-geometry.ts:282`), and `cacheHitRate` defines the rate itself
 * (`src/ui/chart-geometry.ts:416`).
 *
 * What the host cannot draw is ink that is not a box, and `UiLibrary` has no
 * line, path or circle node at all (`opencode.d.ts:11446-11610`). So the plot is
 * a row of columns whose segments are boxes sized as shares of the plot height
 * (`opencode.d.ts:355`), and the rate line becomes a rate strip: one box per
 * bucket at the same 0–100% scale the right axis prints, with the bucket's exact
 * rate in the tooltip and the strip cell's accessible name.
 *
 * Dates and counts come from the shared formatters, which have no `Intl`:
 * `formatBucketTick` reads the payload's own offset table
 * (`src/shared/date-format.ts:157`) and `formatExactCount` groups the digits
 * (`src/shared/number-format.ts:45`). v1.4.0's own formatters in `src/ui/format.ts`
 * took an IANA zone name and called `toLocaleString`, which the window's VM does
 * not have.
 */
import type { Bucket, TokenStack, Usage } from "../../../contracts/dashboard.js";
import type { BucketUnit } from "../../../contracts/ranges.js";
import { formatBucketTick, type ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import {
  buildUsageGeometry,
  cacheHitRate,
  DEFAULT_USAGE_SIZE,
} from "../../../ui/chart-geometry.js";
import {
  axisRangeCaption,
  formatPercentExact,
  formatPercentTick,
  formatTokenCount,
  usageChartTitle,
} from "../../../ui/format-no-intl.js";
import { formatCostText } from "../../../ui/model-analytics.js";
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
 * The five categories' ink.
 *
 * v1.4.0 carried fixed CSS variables (`--qg-token-cache-read` and its siblings,
 * `src/ui/format.ts:22-30`); a plugin has no style sheet, so each category takes
 * one of the app's eight categorical tile tokens, in the same bottom-to-top
 * order. A theme change repaints them with everything else.
 */
const CATEGORY_INK: Readonly<Record<keyof TokenStack, Color>> = Object.freeze({
  cacheRead: "avatar-blue",
  input: "avatar-cyan",
  reasoning: "avatar-purple",
  output: "avatar-green",
  cacheWrite: "avatar-orange",
});

/** The one series the rate strip draws: the app's accent, as a metric would. */
const RATE_INK: Color = "accent";

/**
 * The last instant a half-open bucket includes.
 *
 * This is v1.4.0's own rule for a printed bucket end (`src/ui/format.ts:229`,
 * `endMs - 1`): a completed local day prints one date, and a 23/25-hour day
 * still collapses to it.
 */
function lastIncludedMs(startMs: number, endMs: number): number {
  return endMs > startMs ? endMs - 1 : endMs;
}

/** `15:04 – 16:04`, or the one date a completed day prints. */
export function bucketRangeText(
  startMs: number,
  endMs: number,
  unit: BucketUnit,
  zone: ZoneOffset,
): string {
  const start = formatBucketTick(startMs, unit, zone);
  const end = formatBucketTick(unit === "day" ? lastIncludedMs(startMs, endMs) : endMs, unit, zone);
  return start === end ? start : `${start} – ${end}`;
}

/** One bucket's column: its segments, its own rate, and what hovering it says. */
export interface UsageChartColumn extends ChartColumn {
  /** The derived cache-hit rate as a share of the strip, or null for no traffic. */
  ratePct: number | null;
  /** That rate as v1.4.0 printed it: two decimals, or `—` when it is unknown. */
  rateText: string;
  /** The exact total, as the tooltip's head figure. */
  total: string;
}

export interface UsageStackedChartModel {
  key: string;
  title: string;
  /** The two axes' captions, as v1.4.0 printed them above the plot. */
  leftAxisTitle: string;
  rightAxisTitle: string;
  /** The token axis' ticks, top to bottom. */
  leftTicks: string[];
  /** The rate axis' fixed 0–100% ticks, top to bottom. */
  rightTicks: string[];
  figures: ChartFigure[];
  legend: ChartLegendItem[];
  /** One column per bucket, left to right. */
  columns: UsageChartColumn[];
  /** The range's last instant, when the axis' final bucket is unlabelled. */
  caption?: string;
  /** The sentence a range with no bucket shows instead of a plot. */
  empty?: string;
}

export interface UsageStackedChartInput {
  usage: Usage;
  /** The zone the payload dates its buckets in: `offsetFromSpans(usage.utcOffsets)`. */
  zone: ZoneOffset;
  /**
   * A page's own figures, after the two shared ones.
   *
   * v1.4.0's Project page passed its session count here
   * (`74e8fcfd:src/ui/views/project.tsx:38-56`), keeping the chart's own two.
   */
  figures?: readonly ChartFigure[];
  /** A page's own sentence for a range with no bucket. */
  empty?: string;
  /** The model's identity in the tree; a page can name its own. */
  key?: string;
}

/**
 * The chart's data: bars, ticks, labels, figure strip and legend.
 *
 * Pure — no `ui.*`, no clock, no zone of its own — so a test can compare it
 * against the geometry v1.4.0 drew from.
 */
export function buildUsageStackedChartModel(input: UsageStackedChartInput): UsageStackedChartModel {
  const usage = input.usage;
  const unit = usage.bucketUnit;
  const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);
  const labelIndexes = new Set(geometry.labelIndexes);
  const columns: UsageChartColumn[] = usage.buckets.map((bucket, bucketIndex) => {
    const rate = cacheHitRate(bucket.tokens);
    const bars: ChartBar[] = [];
    for (const segment of geometry.bars[bucketIndex]?.segments ?? []) {
      bars.push({
        key: `bar-${bucketIndex}-${segment.key}`,
        fill: CATEGORY_INK[segment.key],
        heightPct: sharePercent(segment.height, geometry.plot.height),
        widthPct: BAR_WIDTH_PCT,
        radius: segment.radius,
      });
    }
    const details: ChartDetail[] = geometry.visibleCategories.map((category) => ({
      key: `bucket-${bucketIndex}-${category.key}`,
      label: category.label,
      value: formatExactCount(bucket.tokens[category.key]),
    }));
    details.push({
      key: `bucket-${bucketIndex}-rate`,
      label: "Cache rate",
      value: formatPercentExact(rate),
    });
    return {
      key: `bucket-${bucketIndex}`,
      label: labelIndexes.has(bucketIndex)
        ? formatBucketTick(bucket.startMs, unit, input.zone)
        : "",
      ariaLabel: bucketLabel(usage, geometry.visibleCategories, bucket, rate, input.zone),
      total: formatExactCount(bucket.tokens.total),
      bars,
      ratePct: rate === null ? null : sharePercent(rate, 100),
      rateText: formatPercentExact(rate),
      head: {
        key: `bucket-${bucketIndex}-head`,
        label: bucketRangeText(bucket.startMs, bucket.endMs, unit, input.zone),
        value: formatExactCount(bucket.tokens.total),
      },
      details,
    };
  });

  const figures: ChartFigure[] = [
    {
      key: "total",
      label: "Total tokens",
      value: formatExactCount(usage.totals.total),
      emphasis: "primary",
    },
    {
      key: "cost",
      label: "API-equivalent estimate",
      value: formatCostText(usage.totals),
    },
    ...(input.figures ?? []),
  ];

  const legend: ChartLegendItem[] = geometry.visibleCategories.map((category) => ({
    key: `legend-${category.key}`,
    label: category.label,
    value: formatTokenCount(usage.totals[category.key]),
    fill: CATEGORY_INK[category.key],
  }));

  const last = usage.buckets.at(-1);
  const caption =
    last === undefined
      ? undefined
      : axisRangeCaption(
          formatBucketTick(
            unit === "day" ? lastIncludedMs(last.startMs, last.endMs) : last.endMs,
            unit,
            input.zone,
          ),
          usage.buckets.length,
          geometry.labelIndexes,
        );

  return {
    key: input.key ?? "usage-stacked",
    title: usageChartTitle(unit),
    leftAxisTitle: "TOKEN USAGE",
    rightAxisTitle: "CACHE HIT RATE",
    leftTicks: geometry.ticks.map((tick) => formatTokenCount(tick.value)),
    rightTicks: geometry.cacheRateTicks.map((tick) => formatPercentTick(tick.value)),
    figures,
    legend,
    columns,
    ...(caption === undefined ? {} : { caption }),
    ...(usage.buckets.length === 0 ? { empty: input.empty ?? "No activity in this range." } : {}),
  };
}

/**
 * One bucket's accessible name.
 *
 * It is v1.4.0's own `bucketLabel`: the bucket's tick, the exact total, every
 * visible category's exact count, and the exact cache rate
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:242-254`).
 */
function bucketLabel(
  usage: Usage,
  categories: readonly { key: keyof TokenStack; label: string }[],
  bucket: Bucket,
  rate: number | null,
  zone: ZoneOffset,
): string {
  const parts = categories.map(
    (category) => `${category.label} ${formatExactCount(bucket.tokens[category.key])}`,
  );
  const tick = formatBucketTick(bucket.startMs, usage.bucketUnit, zone);
  return [
    `${tick}: total ${formatExactCount(bucket.tokens.total)} tokens`,
    ...parts,
    `cache rate ${formatPercentExact(rate)}`,
  ].join(", ");
}

/** One rate cell: a bar at the bucket's own rate, or the gap no traffic leaves. */
function rateCell(column: UsageChartColumn): StripCell {
  return {
    key: `${column.key}-rate`,
    ...(column.ratePct === null ? {} : { heightPct: column.ratePct }),
    fill: RATE_INK,
    label: `Cache hit rate ${column.rateText}`,
  };
}

/**
 * The chart itself: axis captions, plot, ticks, then the rate strip.
 *
 * v1.4.0 drew the rate over the plot on a right axis; it is its own strip here
 * so the same fixed 0–100% scale stays readable above the bucket ticks.
 */
export function renderUsageStackedChart(model: UsageStackedChartModel): UiNode {
  const body = ui.col(SECTION, { key: `${model.key}-body` }, [
    axisTitles(`${model.key}-axis-titles`, model.leftAxisTitle, model.rightAxisTitle),
    plotRow(
      `${model.key}-plot`,
      axisColumn(`${model.key}-left-axis`, model.leftTicks),
      model.columns,
      axisColumn(`${model.key}-right-axis`, model.rightTicks),
    ),
    tickRow(`${model.key}-bucket-ticks`, model.columns),
    stripRow(
      `${model.key}-rate-strip`,
      model.columns.map((column) => rateCell(column)),
    ),
  ]);
  return chartFrame({
    key: model.key,
    title: model.title,
    figures: model.figures,
    legend: model.legend,
    body,
    ...(model.caption === undefined ? {} : { caption: model.caption }),
    ...(model.empty === undefined ? {} : { empty: model.empty }),
  });
}
