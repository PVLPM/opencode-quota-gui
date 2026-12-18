/**
 * The Analytics range chart's figure: v1.4.0's stacked token bars, drawn as one SVG.
 *
 * v1.4.0's `UsageChart` (`74e8fcfd:src/ui/components/usage-chart.tsx`) drew five
 * additive categories stacked bottom to top in one fixed order, a derived
 * cache-hit-rate series on a second axis, a token axis, a rate axis and a tick per
 * labelled bucket, all inside a `<svg>` a renderer re-ran on every frame. The host
 * draws no lines or paths (`opencode.d.ts:11446-11610`), so the same figure is
 * serialized once and handed over as an image (`Images.FromSvg`,
 * `opencode.d.ts:10687`); what a pointer does to it — a tooltip, a highlighted
 * series — is a node over the surface (`./usage-stacked-chart-view.ts`).
 *
 * The geometry is not reimplemented. `buildUsageGeometry` still places every
 * segment, chooses which categories are visible, spaces the label stride and draws
 * the rate path (`src/ui/chart-geometry.ts:288`), and `cacheHitRate` still defines
 * the rate itself (`src/ui/chart-geometry.ts:416`), so this module is the drawing
 * around that geometry and nothing else.
 *
 * Every element is the one 1.4.0's stylesheet described, carried as attributes
 * because a rasterized SVG has no stylesheet to read:
 *
 * | element | 1.4.0 | here |
 * |---|---|---|
 * | grid line | `styles.css:1273-1276` | `data-part="grid"`, `stroke-width` 1 |
 * | axis figure | `styles.css:1288-1292` | `data-part="axis"`, 10 px, tabular |
 * | axis title | `styles.css:1473-1479` | `data-part="axis-title"`, 550, `0.06em` |
 * | rate axis ink | `styles.css:1408-1411` | `data-axis="rate"`, the rate's ink |
 * | segment | `styles.css:1325-1331` | `data-part="segment"`, `rx`/`ry`, no stroke |
 * | rate line | `styles.css:1374-1381` | `data-part="rate-line"`, 1.25, round joins |
 * | lone rate point | `styles.css:1383-1386` | `data-part="rate-point"`, r 2 |
 *
 * Dates and counts come from the shared formatters, which have no `Intl`:
 * `formatBucketTick` reads the payload's own offset table
 * (`src/shared/date-format.ts:157`) and `formatExactCount` groups the digits
 * (`src/shared/number-format.ts:45`). v1.4.0's own formatters in `src/ui/format.ts`
 * took an IANA zone name and called `toLocaleString`, which the window's VM does
 * not have.
 */
import type { Bucket, TokenStack, Usage, UtcOffsetSpan } from "../../../contracts/dashboard.js";
import type { BucketUnit } from "../../../contracts/ranges.js";
import { formatBucketTick, type ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import {
  buildUsageGeometry,
  type ChartSize,
  cacheHitRate,
  DEFAULT_USAGE_SIZE,
  type UsageGeometry,
} from "../../../ui/chart-geometry.js";
import {
  axisRangeCaption,
  formatPercentExact,
  formatPercentTick,
  formatTokenCount,
  usageChartTitle,
} from "../../../ui/format-no-intl.js";
import { formatCostText } from "../../../ui/model-analytics.js";
import type { ChartDetail, ChartFigure, ChartLegendItem } from "./chart-frame.js";
import {
  asColor,
  axisFigure,
  gridLine,
  offsetSpansFingerprint,
  type SvgAttribute,
  svgDocument,
  svgElement,
  svgNumber,
  zoneFingerprint,
} from "./svg-chart-surface.js";

/**
 * An axis title's own type: `.qg-chart__axis-title` set it 550 with a `0.06em`
 * tracking (`74e8fcfd:src/ui/styles.css:1473-1479`). The words themselves are
 * already upper case, so the rule's `text-transform` has nothing to do.
 */
const TITLE_TYPE: readonly SvgAttribute[] = Object.freeze([
  ["font-weight", 550],
  ["letter-spacing", "0.06em"],
] as SvgAttribute[]);

/** The size 1.4.0 gave the chart at a desktop width (`chart-geometry.ts:26`). */
export const USAGE_STACKED_SIZE: ChartSize = DEFAULT_USAGE_SIZE;

/**
 * The inks the figure draws with, one per token 1.4.0's stylesheet named, resolved
 * by the caller for the theme in use: an SVG cannot read the window's theme, so the
 * colours arrive as `#RRGGBBAA` strings (`Theme.Resolve`, `opencode.d.ts:10163`).
 */
export interface UsageStackedChartPalette {
  /**
   * One ink per token category, keyed as `TokenStack` keys them.
   *
   * v1.4.0 carried five fixed CSS variables (`--qg-token-cache-read` and its
   * siblings, `src/ui/styles.css:45-50`); a plugin has no style sheet, so the
   * caller resolves the app's categorical tokens for the same five categories.
   */
  categories: Readonly<Record<keyof TokenStack, string>>;
  /** `--qg-chart-rate`: the cache-hit line, its point and the rate axis' own ink. */
  rate: string;
  /** `--border-weaker-base`: the plot's grid lines and tick marks. */
  grid: string;
  /** `--qg-text-muted`: every axis figure, and both axis titles. */
  axisText: string;
}

/**
 * One bucket as the plot presents it: the hit column over it, and the tooltip
 * under it.
 */
export interface UsageBucketReading {
  key: string;
  /**
   * The bucket's accessible name.
   *
   * It is v1.4.0's own `bucketLabel`: the bucket's tick, the exact total, every
   * visible category's exact count, and the exact cache rate
   * (`74e8fcfd:src/ui/components/usage-chart.tsx:242-254`).
   */
  ariaLabel: string;
  /** The tooltip's head: the bucket's printed range, and its exact total. */
  head: ChartDetail;
  /** Every visible category by exact count, then the cache rate. */
  details: readonly ChartDetail[];
  /** The derived rate as v1.4.0 printed it: two decimals, or `—` when it is unknown. */
  rateText: string;
}

export interface UsageStackedChartInput {
  usage: Usage;
  /** The zone the payload dates its buckets in: `offsetFromSpans(usage.utcOffsets)`. */
  zone: ZoneOffset;
  /**
   * The payload's own offset table, when it has one.
   *
   * `zone` is the same answer as a function; the table is its exact source, so a
   * payload that moves a transition keys a different figure (`zoneFingerprint`).
   */
  utcOffsets?: readonly UtcOffsetSpan[];
  palette: UsageStackedChartPalette;
  /** The chart's own units; defaults to 1.4.0's desktop size. */
  size?: ChartSize;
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
  /**
   * The raster density the host will draw the figure at, when a caller knows it.
   *
   * Contract 1.21 exposes no device scale, so the figure is drawn in chart units
   * and the surface scales it; a caller whose raster density differs keys its own
   * rebuild through this rather than through a second chart.
   */
  deviceScale?: number;
}

export interface UsageStackedChartModel {
  key: string;
  /**
   * What a rebuild turns on: the payload, the size, the resolved inks, the device
   * scale and the zone. Equal versions draw the same figure, which is what lets the
   * view keep one image instead of decoding per frame.
   */
  version: string;
  title: string;
  /** The figure's accessible name, as 1.4.0's `<svg role="img">` carried it. */
  label: string;
  bucketUnit: BucketUnit;
  /** The zone the axis figures are dated in. */
  zone: ZoneOffset;
  /** The chart's own units: the figure is drawn at this size. */
  size: ChartSize;
  palette: UsageStackedChartPalette;
  /** Where every bar, tick and rate point sits: the figure's only input. */
  geometry: UsageGeometry;
  /** The buckets, in the payload's order, left to right. */
  buckets: readonly Bucket[];
  figures: readonly ChartFigure[];
  legend: readonly ChartLegendItem[];
  /** One reading per bucket, in the same order: the hit columns and the tooltips. */
  readings: readonly UsageBucketReading[];
  /** The range's last instant, when the axis' final bucket is unlabelled. */
  caption?: string;
  /** The sentence a range with no bucket shows instead of a plot. */
  empty?: string;
}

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

/** A digest of every figure's count by category, so a replaced bucket moves it. */
function bucketDigest(
  buckets: readonly Bucket[],
  categories: readonly { key: keyof TokenStack }[],
): number {
  let digest = buckets.length;
  for (const bucket of buckets) {
    digest = (digest * 31 + bucket.startMs + bucket.endMs) % 2_147_483_647;
    for (const category of categories) {
      digest = (digest * 31 + bucket.tokens[category.key]) % 2_147_483_647;
    }
  }
  return digest;
}

/**
 * The chart's data: the figure's geometry, what the frame draws around it, and one
 * reading per bucket.
 *
 * Pure — no `ui.*`, no clock, no zone of its own — so a test can compare it against
 * the geometry v1.4.0 drew from.
 */
export function buildUsageStackedChartModel(input: UsageStackedChartInput): UsageStackedChartModel {
  const usage = input.usage;
  const unit = usage.bucketUnit;
  const size = input.size ?? USAGE_STACKED_SIZE;
  const geometry = buildUsageGeometry([...usage.buckets], size);
  const labelIndexes = new Set(geometry.labelIndexes);
  const readings: UsageBucketReading[] = usage.buckets.map((bucket, bucketIndex) => {
    const rate = cacheHitRate(bucket.tokens);
    return {
      key: `bucket-${bucketIndex}`,
      ariaLabel: bucketLabel(bucket, geometry.visibleCategories, unit, input.zone, rate),
      head: {
        key: `bucket-${bucketIndex}-head`,
        label: bucketRangeText(bucket.startMs, bucket.endMs, unit, input.zone),
        value: formatExactCount(bucket.tokens.total),
      },
      details: [
        ...geometry.visibleCategories.map((category) => ({
          key: `bucket-${bucketIndex}-${category.key}`,
          label: category.label,
          value: formatExactCount(bucket.tokens[category.key]),
        })),
        {
          key: `bucket-${bucketIndex}-rate`,
          label: "Cache rate",
          value: formatPercentExact(rate),
        },
      ],
      rateText: formatPercentExact(rate),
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
    key: category.key,
    label: category.label,
    value: formatTokenCount(usage.totals[category.key]),
    fill: asColor(input.palette.categories[category.key]),
  }));

  // 1.4.0 captioned the range's end when the axis could not label its last bucket
  // (`74e8fcfd:src/ui/components/usage-chart.tsx:259-266`).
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
  const spans = input.utcOffsets;

  return {
    key: input.key ?? "usage-stacked",
    version: [
      usage.bucketUnit,
      size.width,
      size.height,
      size.padding.top,
      size.padding.right,
      size.padding.bottom,
      size.padding.left,
      spans === undefined
        ? zoneFingerprint(input.zone, bucketAxis(usage))
        : offsetSpansFingerprint(spans, bucketAxis(usage)),
      Object.values(input.palette.categories).join(","),
      input.palette.rate,
      input.palette.grid,
      input.palette.axisText,
      input.deviceScale ?? 1,
      bucketDigest(usage.buckets, geometry.visibleCategories),
    ].join("|"),
    title: usageChartTitle(unit),
    label: figureLabel(usageChartTitle(unit)),
    bucketUnit: unit,
    zone: input.zone,
    size,
    palette: input.palette,
    geometry,
    buckets: usage.buckets,
    figures,
    legend,
    readings,
    ...(caption === undefined ? {} : { caption }),
    ...(usage.buckets.length === 0 ? { empty: input.empty ?? "No activity in this range." } : {}),
  };
}

/** The instants the axis covers: the buckets' own span, first start to last end. */
function bucketAxis(usage: Usage): { startMs: number; endMs: number } {
  const first = usage.buckets[0];
  const last = usage.buckets.at(-1);
  if (first === undefined || last === undefined) {
    return { startMs: usage.window.sinceMs ?? 0, endMs: usage.window.untilMs ?? 0 };
  }
  return { startMs: first.startMs, endMs: last.endMs };
}

/** The figure's name, which says what the right axis is drawing. */
function figureLabel(title: string): string {
  return `${title}. Stacked token usage with a cache hit rate on the right axis.`;
}

/**
 * One bucket's accessible name.
 *
 * It is v1.4.0's own `bucketLabel`: the bucket's tick, the exact total, every
 * visible category's exact count, and the exact cache rate
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:242-254`).
 */
function bucketLabel(
  bucket: Bucket,
  categories: UsageGeometry["visibleCategories"],
  unit: BucketUnit,
  zone: ZoneOffset,
  rate: number | null,
): string {
  const parts = categories.map(
    (category) => `${category.label} ${formatExactCount(bucket.tokens[category.key])}`,
  );
  const tick = formatBucketTick(bucket.startMs, unit, zone);
  return [
    `${tick}: total ${formatExactCount(bucket.tokens.total)} tokens`,
    ...parts,
    `cache rate ${formatPercentExact(rate)}`,
  ].join(", ");
}

/**
 * The figure, from the model alone.
 *
 * It is pure: the same model always produces the same string, which is what lets
 * the view hold one image until the payload moves. Tooltips, hit columns and the
 * legend are absent by design, because they are nodes over the surface.
 */
export function renderUsageStackedSvg(model: UsageStackedChartModel): string {
  const { size, geometry, palette, bucketUnit, zone, buckets } = model;
  const plot = geometry.plot;
  const parts: string[] = [];

  for (const tick of geometry.ticks) {
    parts.push(
      gridLine({ x1: plot.left, x2: plot.right, y1: tick.y, y2: tick.y, ink: palette.grid }),
      axisFigure({
        part: "axis",
        axis: "tokens",
        x: plot.left - 8,
        y: tick.y + 3,
        anchor: "end",
        fill: palette.axisText,
        content: formatTokenCount(tick.value),
      }),
    );
  }

  parts.push(
    axisFigure({
      part: "axis-title",
      axis: "tokens",
      x: plot.left,
      y: plot.top - 6,
      anchor: "start",
      fill: palette.axisText,
      content: "TOKEN USAGE",
      extra: TITLE_TYPE,
    }),
    axisFigure({
      part: "axis-title",
      axis: "rate",
      x: plot.right,
      y: plot.top - 6,
      anchor: "end",
      fill: palette.rate,
      content: "CACHE HIT RATE",
      extra: TITLE_TYPE,
    }),
  );

  for (const tick of geometry.cacheRateTicks) {
    parts.push(
      svgElement("line", [
        ["data-part", "tick-mark"],
        ["x1", svgNumber(plot.right)],
        ["x2", svgNumber(plot.right + 4)],
        ["y1", svgNumber(tick.y)],
        ["y2", svgNumber(tick.y)],
        ["stroke", palette.grid],
        ["stroke-width", 1],
      ]),
      axisFigure({
        part: "axis",
        axis: "rate",
        x: plot.right + 8,
        y: tick.y + 3,
        anchor: "start",
        fill: palette.rate,
        content: formatPercentTick(tick.value),
      }),
    );
  }

  for (const bar of geometry.bars) {
    for (const segment of bar.segments) {
      parts.push(
        svgElement("rect", [
          ["data-part", "segment"],
          ["data-category", segment.key],
          ["x", svgNumber(segment.x)],
          ["y", svgNumber(segment.y)],
          ["width", svgNumber(segment.width)],
          ["height", svgNumber(segment.height)],
          ["rx", svgNumber(segment.radius)],
          ["ry", svgNumber(segment.radius)],
          ["fill", palette.categories[segment.key]],
        ]),
      );
    }
  }

  if (geometry.cacheRatePath.length > 0) {
    parts.push(
      svgElement("path", [
        ["data-part", "rate-line"],
        ["d", geometry.cacheRatePath],
        ["fill", "none"],
        ["stroke", palette.rate],
        ["stroke-width", 1.25],
        ["stroke-linecap", "round"],
        ["stroke-linejoin", "round"],
      ]),
    );
  }
  const lone = geometry.cacheRatePoints.length === 1 ? geometry.cacheRatePoints[0] : undefined;
  if (lone !== undefined) {
    parts.push(
      svgElement("circle", [
        ["data-part", "rate-point"],
        ["cx", svgNumber(lone.x)],
        ["cy", svgNumber(lone.y)],
        ["r", 2],
        ["fill", palette.rate],
      ]),
    );
  }

  for (const index of geometry.labelIndexes) {
    const bucket = buckets[index];
    if (bucket === undefined) continue;
    parts.push(
      axisFigure({
        part: "axis",
        axis: "buckets",
        x: geometry.slotX(index) + geometry.slot / 2,
        y: size.height - 8,
        anchor: "middle",
        fill: palette.axisText,
        content: formatBucketTick(bucket.startMs, bucketUnit, zone),
      }),
    );
  }

  return svgDocument({ size, label: model.label, parts });
}
