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
import type {
  Bucket,
  CostedTokens,
  TokenStack,
  Usage,
  UtcOffsetSpan,
} from "../../../contracts/dashboard.js";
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
import {
  compositionBucket,
  compositionTokenShare,
  costContribution,
  type ProjectChartComposition,
} from "../../../ui/project-composition.js";
import type { ChartDetail, ChartFigure, ChartLegendItem } from "./chart-frame.js";
import {
  API_EQUIVALENT_FIGURE_NAME,
  bucketEndText,
  lastIncludedMs,
} from "./models-ranking-chart.js";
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
   * One project's aligned contribution, shown transiently over the stack.
   *
   * v1.4.0's Project page passed the row the pointer was over
   * (`74e8fcfd:src/ui/views/home.tsx:248`): the selected project's share of each
   * segment is drawn over the quieted stack, so one project's part of every bar is
   * readable without a second plot.
   */
  composition?: ProjectChartComposition;
  /**
   * Reserve the composition summary slot even while nothing is highlighted, so
   * highlighting a row never moves the rows below the plot
   * (`74e8fcfd:src/ui/components/usage-chart.tsx:196-232`).
   */
  compositionSlot?: boolean;
  /**
   * The raster density the host will draw the figure at, when a caller knows it.
   *
   * Contract 1.21 exposes no device scale, so the figure is drawn in chart units
   * and the surface scales it; a caller whose raster density differs keys its own
   * rebuild through this rather than through a second chart.
   */
  deviceScale?: number;
}

/**
 * One legend entry, with the category it stands for.
 *
 * v1.4.0's badges carried a swatch at the category's own ink and a press that
 * emphasised that category, so the entry knows which key it pins
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:176-206`).
 */
export interface UsageChartLegendItem extends ChartLegendItem {
  /** The token category the entry stands for, which its press pins. */
  category: keyof TokenStack;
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
  legend: readonly UsageChartLegendItem[];
  /** One reading per bucket, in the same order: the hit columns and the tooltips. */
  readings: readonly UsageBucketReading[];
  /** The project whose share is drawn over the stack, when one is selected. */
  composition?: ProjectChartComposition;
  /** The range's last instant, when the axis' final bucket is unlabelled. */
  caption?: string;
  /** The sentence a range with no bucket shows instead of a plot. */
  empty?: string;
}

/**
 * How far a segment the legend has not emphasised quietens.
 *
 * `.qg-chart[data-highlight] .qg-chart__segment:not([data-highlighted="true"])`
 * (`74e8fcfd:src/ui/styles.css:1370-1372`) dimmed every other series to `0.42`, so
 * one legend badge read as a filter over the same picture rather than a new one.
 */
const EMPHASIS_QUIET = 0.42;

/**
 * How far the stack quiets under a selected project's share.
 *
 * `.qg-chart__segment[data-composition="base"]` set `0.3` and drew the project's
 * own share over it at full ink, so the bars keep their geometry and only their
 * tone moves (`74e8fcfd:src/ui/styles.css:1331-1345`). The emphasis rule outranks
 * it for every *other* series; the segment a badge emphasises is still a base
 * segment, and nothing raises it back to full ink.
 */
const COMPOSITION_QUIET = 0.3;

/**
 * `15:04 – 16:04`, or the one date a completed day prints.
 *
 * The printed end is the bucket's last included instant for a day, and its own
 * boundary for an hour: a range reads `15:04 – 16:04`, while the caption above the
 * plot prints only the instant the range stops including (`bucketEndText`).
 */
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
  const readings: UsageBucketReading[] = usage.buckets.map((bucket, bucketIndex) => {
    const rate = cacheHitRate(bucket.tokens);
    const project = compositionBucket(input.composition, bucketIndex);
    return {
      key: `bucket-${bucketIndex}`,
      ariaLabel: bucketLabel(
        bucket,
        geometry.visibleCategories,
        unit,
        input.zone,
        rate,
        input.composition,
        bucketIndex,
      ),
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
          swatch: { fill: asColor(input.palette.categories[category.key]) },
        })),
        ...(project === undefined || input.composition === undefined
          ? []
          : [
              {
                key: `bucket-${bucketIndex}-composition`,
                label: input.composition.label,
                value: `${formatExactCount(project.total)} · ${formatCostText(project)}`,
                swatch: { fill: asColor(input.palette.axisText), mark: "outline" as const },
              },
            ]),
        {
          key: `bucket-${bucketIndex}-rate`,
          label: "Cache rate",
          value: formatPercentExact(rate),
          swatch: { fill: asColor(input.palette.rate), mark: "line" as const },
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
      // 1.4.0 put an `EstimateInfo` beside this figure, over the range's own
      // totals: list prices, not billed spend, and the tokens left out
      // (`74e8fcfd:src/ui/components/usage-chart.tsx:213-218`,
      // `estimate.tsx:10-36`).
      title: estimateExplanation(usage.totals),
      // The trigger's own short name, which the tooltip never held
      // (`estimate.tsx:40`).
      name: API_EQUIVALENT_FIGURE_NAME,
    },
    ...(input.figures ?? []),
  ];
  const project = compositionFigure(input.composition, usage.totals);
  if (project !== undefined) figures.push(project);
  else if (input.compositionSlot === true) {
    // The slot keeps the panel's height while nothing is highlighted, so
    // highlighting a row never moves the rows under the plot.
    figures.push({ key: "composition-slot", label: "", value: "", emphasis: "secondary" });
  }
  /**
   * The strip's cells, with one note line locked into every one of them while the
   * composition slot is reserved.
   *
   * 1.4.0 set `noteSlot` on every cell of the strip, not only on the reserved one
   * (`74e8fcfd:src/ui/components/usage-chart.tsx:202-227`): the project's note
   * appears on highlight, so the whole row has to be as tall as its filled state
   * before anything is filled. A page's own figures are cells of the same strip and
   * take the same slot.
   */
  const cells =
    input.compositionSlot === true
      ? figures.map((figure): ChartFigure => ({ ...figure, noteSlot: true }))
      : figures;

  const legend: UsageChartLegendItem[] = geometry.visibleCategories.map((category) => ({
    key: category.key,
    category: category.key,
    label: category.label,
    value: formatTokenCount(usage.totals[category.key]),
    fill: asColor(input.palette.categories[category.key]),
  }));

  // 1.4.0 captioned the range's end when the axis could not label its last bucket
  // (`74e8fcfd:src/ui/components/usage-chart.tsx:256-265`), hourly or daily.
  const last = usage.buckets.at(-1);
  const caption =
    last === undefined
      ? undefined
      : axisRangeCaption(
          bucketEndText(last, unit, input.zone),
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
      // The overlay is drawn from the project's own buckets, so a selection that
      // moves redraws the figure rather than dimming nothing.
      input.composition === undefined
        ? ""
        : `${input.composition.projectId}|${input.composition.label}|${input.composition.totals.total}|${input.composition.buckets.length}`,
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
    figures: cells,
    legend,
    readings,
    ...(input.composition === undefined ? {} : { composition: input.composition }),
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
  composition: ProjectChartComposition | undefined,
  bucketIndex: number,
): string {
  const parts = categories.map(
    (category) => `${category.label} ${formatExactCount(bucket.tokens[category.key])}`,
  );
  const tick = formatBucketTick(bucket.startMs, unit, zone);
  const project = compositionBucket(composition, bucketIndex);
  // 1.4.0 read the selected project's own part last, after the rate
  // (`74e8fcfd:src/ui/components/usage-chart.tsx:242-254`).
  const share =
    project === undefined || composition === undefined
      ? ""
      : `, ${composition.label} ${formatExactCount(project.total)} tokens, API-equivalent ${formatCostText(project)}`;
  return [
    `${tick}: total ${formatExactCount(bucket.tokens.total)} tokens`,
    ...parts,
    `cache rate ${formatPercentExact(rate)}`,
  ]
    .join(", ")
    .concat(share);
}

/**
 * What the API-equivalent figure is, and what it leaves out of itself.
 *
 * This is v1.4.0's `estimateExplanation` verbatim
 * (`74e8fcfd:src/ui/components/estimate.tsx:10-28`), which travelled in an
 * `EstimateInfo` popover beside the figure it qualified (`estimate.tsx:30-46`,
 * `74e8fcfd:src/ui/components/usage-chart.tsx:214-219`). A host figure carries a
 * hover title instead of an info affordance, so the same words are the figure's
 * `title` (`chart-frame.ts:111-123`) and reach the keyboard as its stop's name
 * (`chart-frame.ts:256-277`), claiming nothing twice.
 *
 * The Models summary's `estimateNoteTitle` is a different sentence over a different
 * surface (`src/ui/model-analytics.ts:269-286`): it cites model pricing rather than
 * list prices, lists unpriced tokens before unknown ones, has no all-priced
 * sentence, and adds the recorded-cost and upper-bound notes, which the Analytics
 * range total does not carry.
 *
 * The wording is written here rather than imported because 1.4.0's own module is a
 * Solid component: importing it would pull the window's DOM and `Intl` formatters
 * (`estimate.tsx:1-4`, `src/ui/format.ts:52-53`), which this window has neither of.
 * `formatExactCount` is the same grouping without `Intl` (`src/shared/number-format.ts:45`).
 */
function estimateExplanation(
  totals: Pick<CostedTokens, "unpricedTokens" | "unknownTokens">,
): string {
  const parts = ["API-equivalent estimate from list prices, not actual subscription spend."];
  if (totals.unknownTokens > 0) {
    parts.push(
      `${formatExactCount(totals.unknownTokens)} unknown tokens are excluded from the estimate.`,
    );
  }
  if (totals.unpricedTokens > 0) {
    parts.push(
      `${formatExactCount(totals.unpricedTokens)} unpriced tokens are excluded from the estimate.`,
    );
  }
  if (totals.unknownTokens === 0 && totals.unpricedTokens === 0) {
    parts.push("All reported tokens are priced; the figure is still an estimate.");
  }
  return parts.join(" ");
}

/**
 * The selected project's figure in the summary strip.
 *
 * v1.4.0 added one row while a project was highlighted: its tokens and its share
 * of the range, then its cost and its share of the estimate
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:196-232`). The estimate's own
 * explanation was an `EstimateInfo` popover beside the figure, over the *project's*
 * totals rather than the range's (`usage-chart.tsx:192`), so it is this figure's
 * title; the note keeps the cost and the share.
 */
function compositionFigure(
  composition: ProjectChartComposition | undefined,
  totals: Usage["totals"],
): ChartFigure | undefined {
  if (composition === undefined) return undefined;
  const tokenShare = compositionTokenShare(composition.totals.total, totals.total);
  const contribution = costContribution(composition.totals, totals);
  const costShare =
    contribution.share === undefined
      ? ""
      : ` · ${formatPercentExact(contribution.share * 100)} of estimate`;
  return {
    key: "composition",
    label: composition.label,
    value: `${formatTokenCount(composition.totals.total)} tokens · ${formatPercentExact(tokenShare === undefined ? undefined : tokenShare * 100)}`,
    emphasis: "secondary",
    note: `${formatCostText(composition.totals)}${costShare}`,
    title: estimateExplanation(composition.totals),
    // The highlighted project's estimate was an `EstimateInfo` too
    // (`74e8fcfd:src/ui/views/project.tsx:47`), so it is named the same way.
    name: API_EQUIVALENT_FIGURE_NAME,
  };
}

/**
 * The figure, from the model alone.
 *
 * It is pure: the same model always produces the same string, which is what lets
 * the view hold one image until the payload moves. Tooltips, hit columns and the
 * legend are absent by design, because they are nodes over the surface.
 */
export function renderUsageStackedSvg(
  model: UsageStackedChartModel,
  emphasis?: keyof TokenStack,
): string {
  const { size, geometry, palette, bucketUnit, zone, buckets, composition } = model;
  const plot = geometry.plot;
  const parts: string[] = [];
  /**
   * One segment's share of the ink the stack keeps under the current emphasis.
   *
   * Two of 1.4.0's rules can apply, and its cascade chose between them by
   * specificity. `[data-composition="base"]` quietened every base segment to
   * `0.3` (`74e8fcfd:src/ui/styles.css:1331-1335`); `[data-highlight] … :not(
   * [data-highlighted="true"])` quietened every series but the emphasised one to
   * `0.42` and outranks the first rule (`styles.css:1370-1372`). So under both,
   * the other series read `0.42` — and the emphasised segment keeps the `0.3` its
   * composition rule still gives it: an emphasis never lifts a base segment back
   * to full ink while a project's share is drawn over it.
   */
  const segmentOpacity = (key: keyof TokenStack): number | undefined => {
    const base = composition === undefined ? undefined : COMPOSITION_QUIET;
    if (emphasis === undefined) return base;
    return key === emphasis ? base : EMPHASIS_QUIET;
  };
  const overlayOpacity = (key: keyof TokenStack): number | undefined =>
    emphasis !== undefined && key !== emphasis ? EMPHASIS_QUIET : undefined;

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
          ["data-composition", composition === undefined ? undefined : "base"],
          ["x", svgNumber(segment.x)],
          ["y", svgNumber(segment.y)],
          ["width", svgNumber(segment.width)],
          ["height", svgNumber(segment.height)],
          ["rx", svgNumber(segment.radius)],
          ["ry", svgNumber(segment.radius)],
          ["fill", palette.categories[segment.key]],
          ["opacity", segmentOpacity(segment.key)],
        ]),
      );
    }
  }

  // The selected project's part of every segment, drawn over the quieted stack at
  // its own bottom edge: v1.4.0's inset overlay, at the segment's own radius
  // (`74e8fcfd:src/ui/components/usage-chart.tsx:222-256`).
  for (const bar of geometry.bars) {
    for (const segment of bar.segments) {
      const bucket = compositionBucket(composition, segment.bucketIndex);
      if (bucket === undefined) continue;
      const share = compositionTokenShare(bucket[segment.key], segment.value);
      if (share === undefined) continue;
      const height = segment.height * share;
      if (!(height > 0)) continue;
      parts.push(
        svgElement("rect", [
          ["data-part", "composition"],
          ["data-category", segment.key],
          ["data-bucket", segment.bucketIndex],
          ["x", svgNumber(segment.x)],
          ["y", svgNumber(segment.y + segment.height - height)],
          ["width", svgNumber(segment.width)],
          ["height", svgNumber(height)],
          ["rx", svgNumber(Math.min(segment.radius, height / 2))],
          ["ry", svgNumber(Math.min(segment.radius, height / 2))],
          ["fill", palette.categories[segment.key]],
          ["opacity", overlayOpacity(segment.key)],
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
