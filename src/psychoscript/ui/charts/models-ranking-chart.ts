/**
 * The Models and model-detail range chart's figure: v1.4.0's ranked token bars and
 * the API-equivalent cost line over them, drawn as one SVG.
 *
 * v1.4.0 drew both surfaces with one component,
 * `ModelUsageChart` (`74e8fcfd:src/ui/components/model-usage-chart.tsx:139-733`): a
 * stacked token bar per bucket with the series ranked by token volume, an
 * API-equivalent cost line over them on a right axis, and a legend carrying each
 * series' figure and — when the grouping is by provider — that provider's own mark.
 * The Models page is that chart plus a Provider/Model switch
 * (`74e8fcfd:src/ui/views/models.tsx:139-160`); the model detail page is the same
 * chart under a breadcrumb (`74e8fcfd:src/ui/views/model.tsx:76-112`).
 *
 * The host draws no line, path or circle (its whole member list is
 * `opencode.d.ts:11446-11610`), so the figure is serialized once and handed over as
 * an image (`Images.FromSvg`, `opencode.d.ts:10687`). The geometry is not
 * reimplemented: `buildModelChartGeometry` places every segment, chooses the tick
 * values and the label stride (`src/ui/model-chart-geometry.ts:65`), and
 * `buildModelCostOverlayGeometry` derives the cost line, its gaps and its own axis
 * from the same series and boundaries (`src/ui/model-cost-overlay.ts:70`).
 *
 * Every element is the one 1.4.0's stylesheet described, carried as attributes
 * because a rasterized SVG has no stylesheet to read:
 *
 * | element | 1.4.0 | here |
 * |---|---|---|
 * | grid line | `styles.css:1273-1276` | `data-part="grid"`, one unit wide |
 * | axis figure | `styles.css:1288-1292` | `data-part="axis"`, 10 px, tabular |
 * | axis title | `styles.css:1473-1479` | `data-part="axis-title"`, 550, `0.06em` |
 * | cost axis ink | `styles.css:1485-1488` | `data-axis="cost"`, amber, grey under emphasis |
 * | tick mark | `styles.css:1505-1508` | `data-part="tick-mark"`, the grid's ink |
 * | segment | `styles.css:1325-1331` | `data-part="segment"`, `rx`/`ry`, no stroke |
 * | child slice | `styles.css:1348-1366` | `data-part="child-slice"`, the shade ladder |
 * | cost line | `styles.css:1393-1402` | `data-part="cost-line"`, 1.25, round joins |
 * | lone cost point | `styles.css:1404-1406` | `data-part="cost-isolated"`, 1.5, ±3 units, the line's halo (`model-usage-chart.tsx:559`) |
 *
 * Four things 1.4.0 expressed as stylesheet rules rather than elements travel as
 * attribute values instead: a series the legend did not emphasise is `opacity`
 * 0.42 (`styles.css:1370-1372`), a subdivided envelope keeps its exact geometry
 * and quietens its own fill to `fill-opacity` 0.32
 * (`model-usage-chart.tsx:414`), an unselected child slice is `opacity` 0.38
 * (`styles.css:1354-1362`), and the selected one takes the text ink as a one-unit
 * stroke with `paint-order` `stroke` (`styles.css:1364-1368`).
 *
 * The cost line's dark halo (`styles.css:1399-1400`) is the fifth, and the one that
 * is not the same thing: `drop-shadow(0 0 1px rgb(0 0 0 / .75))` is CSS, and this
 * document has no stylesheet to read it from. What it means as SVG is a filter with
 * an `feDropShadow` that does not offset and blurs by half a unit — a CSS blur radius
 * is twice the standard deviation, so `1px` is `stdDeviation` 0.5 — which the figure
 * now declares and the line references (`costHalo`). Whether the host's rasterizer
 * honours it is unverified — the d.ts documents the *decoder* that takes the
 * document, not the renderer that paints it (`opencode.d.ts:10671`,
 * `:10686-10687`) — so this is listed for a manual check; if the filter is ignored,
 * the line draws exactly as it did before, with no second stroke.
 *
 * Dates and counts come from the shared formatters, which have no `Intl`:
 * `formatBucketTick` reads the payload's own offset table
 * (`src/shared/date-format.ts:157`) and `formatExactCount` groups the digits
 * (`src/shared/number-format.ts:45`). v1.4.0's own formatters in `src/ui/format.ts`
 * took an IANA zone name and called `toLocaleString`, which the window's VM does
 * not have.
 */
import type {
  AnalyticsBucketBoundary,
  AnalyticsDimension,
  AnalyticsGroupSnapshot,
  AnalyticsSeries,
  AnalyticsSeriesChildBucket,
  UtcOffsetSpan,
} from "../../../contracts/dashboard.js";
import { formatBucketTick, type ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import type { ChartSize, PlotRect } from "../../../ui/chart-geometry.js";
import {
  axisRangeCaption,
  formatApiEquivalentCostTick,
  formatTokenCount,
} from "../../../ui/format-no-intl.js";
import {
  API_EQUIVALENT_TOOLTIP,
  type CostBearingTokens,
  combineEstimates,
  costValueTitle,
  disambiguatedIdentityLabel,
  entityKey,
  formatCostText,
  oppositeDimension,
  rankSeries,
  seriesKey,
  usageTitle,
} from "../../../ui/model-analytics.js";
import {
  buildChildCompositionSlices,
  buildParentCompositionSlices,
  type CompositionSlice,
} from "../../../ui/model-chart-composition.js";
import {
  buildModelChartGeometry,
  DEFAULT_MODEL_USAGE_SIZE,
  type ModelChartGeometry,
  type ModelChartSegment,
} from "../../../ui/model-chart-geometry.js";
import {
  buildModelCostOverlayGeometry,
  type ModelCostOverlayGeometry,
} from "../../../ui/model-cost-overlay.js";
import { resolveProviderPresentation } from "../../../ui/provider-catalog.js";
import type { ChartDetail, ChartFigure, ChartLegendItem } from "./chart-frame.js";
import {
  AXIS_TITLE_TYPE,
  asColor,
  axisFigure,
  offsetSpansFingerprint,
  plotGridLine,
  type SvgAttribute,
  svgDocument,
  svgElement,
  svgNumber,
  zoneFingerprint,
} from "./svg-chart-surface.js";

/** The size 1.4.0 gave the chart at a desktop width (`model-chart-geometry.ts:20`). */
export const MODEL_USAGE_SIZE: ChartSize = DEFAULT_MODEL_USAGE_SIZE;

/**
 * The inks the figure draws with, one per token 1.4.0's stylesheet named, resolved
 * by the caller for the theme in use: an SVG cannot read the window's theme, so the
 * colours arrive as `#RRGGBBAA` strings (`Theme.Resolve`, `opencode.d.ts:10163`).
 */
export interface ModelUsageChartPalette {
  /**
   * One ink per rank, in rank order.
   *
   * v1.4.0 carried five CSS variables (`--qg-rank-1` and its siblings,
   * `src/ui/styles.css:65-69`): four of the token hues and one independent green. A
   * plugin has no style sheet, so the caller resolves the app's categorical tokens
   * in the same order and hands the answers over.
   */
  ranks: readonly string[];
  /** `--qg-rank-other`: the aggregate has no identity of its own, so no hue. */
  other: string;
  /** `--qg-chart-cost-strong`: the cost line, and the axis figures that annotate it. */
  cost: string;
  /**
   * `--qg-chart-cost`: the same line and figures while a legend entry is
   * emphasised. The line keeps its true geometry and only its tone moves
   * (`src/ui/styles.css:1994-2001`).
   */
  costQuiet: string;
  /** `--border-weaker-base`: the grid lines and the cost axis' tick marks. */
  grid: string;
  /** `--qg-text-muted`: every axis figure and both axis titles. */
  axisText: string;
  /** `--qg-text`: the stroke a selected child slice takes. */
  highlight: string;
}

/** A rank's ink: the ranked entities in order, then the aggregate's neutral. */
export function rankInk(
  palette: ModelUsageChartPalette,
  index: number,
  kind: AnalyticsSeries["kind"],
): string {
  if (kind === "other") return palette.other;
  return palette.ranks[index] ?? palette.other;
}

/**
 * What the breakdown is inspecting inside the emphasised series.
 *
 * v1.4.0 took this from the breakdown rows beside the chart: a hovered child of the
 * active series singled that child's slice out inside the parent's bar
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:145-176`), and a hovered
 * hidden parent did the same for the aggregate. The chart holds no rows, so the
 * page hands the selection over and the figure draws it.
 */
export interface ModelSeriesInspection {
  /** The opposite-dimension child the breakdown is inspecting. */
  child?: { seriesKey: string; childKey: string };
  /** The hidden same-dimension parent inside Other that the breakdown is inspecting. */
  parent?: { seriesKey: string; parentKey: string };
}

/** One bucket as a hit column presents it: its accessible name, and its tooltip. */
export interface ModelBucketReading {
  key: string;
  /**
   * The bucket's accessible name.
   *
   * It is v1.4.0's own chart-button label — `Inspect ` over the bucket's printed
   * range, its exact total, every series' exact count and cost, then the exact
   * API-equivalent total (`74e8fcfd:src/ui/components/model-usage-chart.tsx:229-243`,
   * `:609`).
   */
  ariaLabel: string;
  /** The tooltip's head: the bucket's printed range, and its exact total. */
  head: ChartDetail;
  /** One row per series with usage, then the API-equivalent estimate. */
  details: readonly ChartDetail[];
}

/** One legend entry, with the series it stands for. */
export interface ModelChartLegendItem extends ChartLegendItem {
  /** The series key the entry's emphasis pins, shared with the bars. */
  seriesKey: string;
}

export interface ModelUsageChartInput {
  snapshot: AnalyticsGroupSnapshot | undefined;
  /** The zone the payload dates its buckets in: `offsetFromSpans(snapshot.utcOffsets)`. */
  zone: ZoneOffset;
  /**
   * The payload's own offset table, when it has one.
   *
   * `zone` is the same answer as a function; the table is its exact source, so a
   * payload that moves a transition keys a different figure (`zoneFingerprint`).
   */
  utcOffsets?: readonly UtcOffsetSpan[];
  palette: ModelUsageChartPalette;
  /** The chart's own units; defaults to 1.4.0's desktop size. */
  size?: ChartSize;
  /** A page's own title; the dimension's own name otherwise. */
  title?: string;
  /**
   * A page's own figures, in place of the Models page's two.
   *
   * v1.4.0's detail page used the shared Analytics strip — total tokens, the
   * estimate and the session count — plus a cache hit rate
   * (`74e8fcfd:src/ui/views/model.tsx:63-72`), and the Models page its own two
   * (`74e8fcfd:src/ui/views/models.tsx:97-113`).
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

export interface ModelUsageChartModel {
  key: string;
  /**
   * What a rebuild turns on: the payload, the size, the resolved inks, the device
   * scale and the zone. Equal versions draw the same figure, which is what lets the
   * view keep one image instead of decoding per frame.
   */
  version: string;
  title: string;
  /** The figure's accessible name, as v1.4.0's `<svg role="img">` carried it. */
  label: string;
  dimension: AnalyticsDimension;
  /** The grouping's unit, which dates the axis figures. */
  bucketUnit: "hour" | "day";
  /** The zone the axis figures are dated in. */
  zone: ZoneOffset;
  /** The chart's own units: the figure is drawn at this size. */
  size: ChartSize;
  palette: ModelUsageChartPalette;
  /**
   * The ranked series, Other last: the figure's inks, its legend and its cost rows
   * all read this one order, and the geometry's segment indexes index into it.
   */
  ranked: readonly AnalyticsSeries[];
  /** One bar per bucket, in the payload's own boundaries. */
  buckets: readonly AnalyticsBucketBoundary[];
  /** Where every segment sits, and both axes' ticks: the figure's only input. */
  geometry: ModelChartGeometry;
  /** The cost line over the same plot, at the same bucket centres. */
  cost: ModelCostOverlayGeometry;
  figures: readonly ChartFigure[];
  legend: readonly ModelChartLegendItem[];
  /** One reading per bucket, in the same order: the hit columns and the tooltips. */
  readings: readonly ModelBucketReading[];
  /** The range's last instant, when the axis' final bucket is unlabelled. */
  caption?: string;
  /** The sentence a range with no bucket shows instead of a plot. */
  empty?: string;
}

/**
 * How far a series the legend has not emphasised quiets.
 *
 * `.qg-chart[data-highlight] .qg-chart__segment:not([data-highlighted="true"])`
 * (`74e8fcfd:src/ui/styles.css:1370-1372`) dimmed every other series to `0.42`, so
 * one legend badge read as a filter over the same picture rather than a new one.
 */
const EMPHASIS_QUIET = 0.42;

/**
 * How far a child slice the breakdown has not selected quiets.
 *
 * `.qg-model-chart__plot[data-child-highlight] .qg-chart__child-slice:not([data-highlighted="true"])`
 * set `0.38` under the child's own emphasis, and the aggregate's hidden parents used
 * the same rule (`74e8fcfd:src/ui/styles.css:1354-1362`).
 */
const SLICE_QUIET = 0.38;

/**
 * How far a subdivided envelope's own fill fades, so its slices read as parts of it:
 * `fill-opacity: 0.32` on the segment the compensation divides
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:414`).
 */
const ENVELOPE_FADE = 0.32;

/**
 * 1.4.0's `title` on the Other badge: what the aggregate is, in its own words
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:222`).
 */
const OTHER_TITLE =
  "Every entity outside the top five, combined exactly; usage and known cost are never dropped.";

/**
 * The instant a bucket's printed end names: the last one the half-open bucket
 * includes.
 *
 * A bucket is half-open, but its printed end is not a duration claim
 * (`74e8fcfd:src/ui/format.ts:228-231`): `endMs - 1` keeps a completed local day on
 * one date, and subtracting one millisecond is DST-aware without changing the
 * boundary the caller supplied.
 */
export function lastIncludedMs(startMs: number, endMs: number): number {
  return endMs > startMs ? endMs - 1 : endMs;
}

/**
 * A range caption's own figure: the final bucket's last included instant, dated.
 *
 * v1.4.0 captioned a range the axis could not finish labelling with that bucket's
 * *inclusive* end — `formatBucketEnd` (`74e8fcfd:src/ui/format.ts:234-241`) — and
 * both of its charts called that same function whatever the unit
 * (`usage-chart.tsx:256-265` for the range chart, `model-usage-chart.tsx:236-245`
 * for the Models one). Both charts here read the answer from this one function, so
 * the two cannot caption the same range at different minutes: an hourly range ends
 * at `09:59`, never at the next hour's boundary.
 */
export function bucketEndText(
  boundary: { startMs: number; endMs: number },
  unit: "hour" | "day",
  zone: ZoneOffset,
): string {
  return formatBucketTick(lastIncludedMs(boundary.startMs, boundary.endMs), unit, zone);
}

/** `15:04 – 16:04`, or the one date a completed day prints. */
function bucketRange(
  startMs: number,
  endMs: number,
  unit: "hour" | "day",
  zone: ZoneOffset,
  separator = " – ",
): string {
  const start = formatBucketTick(startMs, unit, zone);
  const end = formatBucketTick(unit === "day" ? lastIncludedMs(startMs, endMs) : endMs, unit, zone);
  return start === end ? start : `${start}${separator}${end}`;
}

/**
 * A digest of one series by identity, by bucket and by its own subdivisions.
 *
 * The keys travel because a slice's own key is written into the document, and the
 * counts because a replaced child moves a slice's height: a version that read only
 * the parent's totals would keep the old subdivision on screen.
 */
function seriesDigest(entry: AnalyticsSeries, dimension: AnalyticsDimension): number {
  let digest = 2_166_136_261;
  const fold = (value: number | string): void => {
    const text = typeof value === "number" ? String(Math.round(value * 1_000)) : value;
    for (const character of text) {
      digest = ((digest ^ (character.codePointAt(0) ?? 0)) * 16_777_619) % 2_147_483_647;
    }
  };
  const foldBuckets = (
    buckets: readonly (readonly AnalyticsSeriesChildBucket[])[] | undefined,
    entryDimension: AnalyticsDimension,
  ): void => {
    for (const bucket of buckets ?? []) {
      for (const child of bucket) {
        fold(entityKey(entryDimension, child.identity));
        fold(child.tokens.total);
      }
    }
  };
  fold(seriesKey(entry, dimension));
  for (const bucket of entry.buckets) {
    fold(bucket?.total ?? 0);
    fold(bucket?.apiEquivalentCostUsd ?? "unpriced");
  }
  foldBuckets(entry.childBuckets, oppositeDimension(dimension));
  foldBuckets(entry.kind === "other" ? entry.parentBuckets : undefined, dimension);
  return digest;
}

/**
 * Every figure's own contribution, so a payload that moved draws a new figure.
 *
 * The boundaries are half of it: they place every bar, label the axis and cap the
 * cost line, and a payload whose buckets moved but whose series did not would
 * otherwise keep a figure drawn for the old slots.
 */
function payloadDigest(
  ranked: readonly AnalyticsSeries[],
  buckets: readonly AnalyticsBucketBoundary[],
  dimension: AnalyticsDimension,
): string {
  const axis = buckets.map((boundary) => `${boundary.startMs}-${boundary.endMs}`).join(",");
  return [...ranked.map((entry) => String(seriesDigest(entry, dimension))), axis].join(".");
}

/** The instants the axis covers: the buckets' own span, first start to last end. */
function bucketAxis(
  snapshot: AnalyticsGroupSnapshot | undefined,
  buckets: readonly AnalyticsBucketBoundary[],
): { startMs: number; endMs: number } {
  const first = buckets[0];
  const last = buckets.at(-1);
  if (first !== undefined && last !== undefined) {
    return { startMs: first.startMs, endMs: last.endMs };
  }
  return { startMs: snapshot?.window.sinceMs ?? 0, endMs: snapshot?.window.untilMs ?? 0 };
}

/** The figure's name, which says what the right axis is drawing. */
function figureLabel(title: string, dimension: AnalyticsDimension): string {
  return `${title}. Stacked token usage by ${dimension}, with API-equivalent cost on the right axis.`;
}

/**
 * The chart's data: the ranked segments, both axes, the legend and each bucket's
 * reading.
 *
 * Pure — no `ui.*`, no clock, no zone of its own — so a test can compare it against
 * the two geometry modules v1.4.0 drew from.
 */
export function buildModelUsageChartModel(input: ModelUsageChartInput): ModelUsageChartModel {
  const snapshot = input.snapshot;
  const dimension: AnalyticsDimension = snapshot?.dimension ?? "model";
  const buckets = snapshot?.buckets ?? [];
  const ranked = snapshot === undefined ? [] : rankSeries(snapshot.series);
  const size = input.size ?? MODEL_USAGE_SIZE;
  const geometry = buildModelChartGeometry(ranked, buckets, size);
  const cost = buildModelCostOverlayGeometry(ranked, buckets, geometry);
  const unit = snapshot?.bucketUnit ?? "hour";
  const palette = input.palette;
  const labelIndexes = new Set(geometry.labelIndexes);
  const peers = ranked.flatMap((entry) => (entry.kind === "entity" ? [entry.identity] : []));
  const labelFor = (entry: AnalyticsSeries): string =>
    entry.kind === "other" ? "Other" : disambiguatedIdentityLabel(entry.identity, dimension, peers);
  const inkFor = (index: number): string => rankInk(palette, index, ranked[index]?.kind ?? "other");

  const readings: ModelBucketReading[] = buckets.map((boundary, bucketIndex) => {
    const estimate = combineEstimates(
      ranked.flatMap((entry) => {
        const tokens = entry.buckets[bucketIndex];
        return tokens === undefined ? [] : [tokens];
      }),
    );
    const rows = ranked.flatMap((entry, seriesIndex) => {
      const tokens = entry.buckets[bucketIndex];
      if (tokens === undefined || !(tokens.total > 0)) return [];
      const label = labelFor(entry);
      const cost = formatCostText(tokens);
      return [
        {
          key: `bucket-${bucketIndex}-series-${seriesIndex}`,
          label,
          // v1.4.0 printed the exact count and the estimate in two right-aligned
          // columns of one row (`model-usage-chart.tsx:640-663`): the count in the
          // text ink titled with its own unit, the estimate muted with its own
          // qualification (`src/ui/styles.css:2029-2049`). The estimate's ink was
          // `--qg-text-muted`, #969696 (`:2041`), which is this window's `text-weak`:
          // the body's quiet secondary text. `text-muted` is the chrome's own scale
          // (`opencode.d.ts:24`) and a tooltip is not chrome.
          value: formatExactCount(tokens.total),
          title: `${formatExactCount(tokens.total)} tokens`,
          trailing: {
            value: cost,
            color: "text-weak" as Color,
            // `Unpriced` is the one word longer than any estimate the column holds,
            // and 1.4.0 set it a point smaller so the row still fits its 320 px card
            // (`src/ui/styles.css:2048-2050`). Every other figure keeps the row's 12.
            ...(cost === "Unpriced" ? { size: 11 } : {}),
            title: costValueTitle(tokens, label),
          },
          swatch: { fill: asColor(inkFor(seriesIndex)) },
        },
      ];
    });
    const details: ChartDetail[] = [
      ...rows,
      {
        key: `bucket-${bucketIndex}-estimate`,
        label: "API-equivalent total",
        value: formatCostText(estimate),
        title: costValueTitle(estimate),
      },
    ];
    return {
      key: `bucket-${bucketIndex}`,
      ariaLabel: `Inspect ${bucketLabel(rows, boundary, unit, input.zone, estimate)}`,
      head: {
        key: `bucket-${bucketIndex}-head`,
        label: bucketRange(boundary.startMs, boundary.endMs, unit, input.zone),
        value: formatExactCount(estimate.total),
      },
      details,
    };
  });

  const totals = snapshot?.totals;
  const figures: readonly ChartFigure[] = input.figures ?? defaultFigures(totals);

  const legend: ModelChartLegendItem[] = ranked.map((entry, index) => {
    const key = seriesKey(entry, dimension);
    const logoKey =
      dimension === "provider" && entry.kind === "entity"
        ? resolveProviderPresentation(entry.identity.kind === "known" ? entry.identity.id : "")
            .logoKey
        : undefined;
    return {
      key: `legend-${key}`,
      seriesKey: key,
      label: labelFor(entry),
      value: formatTokenCount(entry.tokens.total),
      // A legend swatch is painted with the exact ink the figure drew the bar with,
      // so the badge and the segment can never disagree.
      fill: asColor(inkFor(index)),
      // The button's own name, as 1.4.0 spelled it (`model-usage-chart.tsx:211`).
      ariaLabel: `Highlight ${labelFor(entry)}, ${formatExactCount(entry.tokens.total)} tokens`,
      ...(logoKey === undefined ? {} : { logoKey }),
      // A by-provider aggregate has no mark of its own, so it keeps the column: 1.4.0
      // drew an empty 14 px box there (`model-usage-chart.tsx:299-301`,
      // `src/ui/styles.css:2009-2012`) and every label started at one edge.
      ...(logoKey === undefined && dimension === "provider" ? { logoGutter: true } : {}),
      ...(entry.kind === "other" ? { help: OTHER_TITLE } : {}),
    };
  });

  const last = buckets.at(-1);
  const caption =
    last === undefined
      ? undefined
      : axisRangeCaption(
          // The inclusive end, so a completed local day prints one date and an
          // hourly range ends at the last minute of its final hour.
          bucketEndText(last, unit, input.zone),
          buckets.length,
          geometry.labelIndexes,
        );
  const spans = input.utcOffsets;
  const title = input.title ?? usageTitle(dimension);

  return {
    key: input.key ?? "models-ranking",
    version: [
      dimension,
      // The figure's own name is written into the document it decodes: `svgDocument`
      // bakes `label` into its `aria-label`, and the label carries the title. A renamed
      // chart is therefore a different image, never the old one drawn again.
      title,
      size.width,
      size.height,
      size.padding.top,
      size.padding.right,
      size.padding.bottom,
      size.padding.left,
      spans === undefined
        ? zoneFingerprint(input.zone, bucketAxis(snapshot, buckets))
        : offsetSpansFingerprint(spans, bucketAxis(snapshot, buckets)),
      palette.ranks.join(","),
      palette.other,
      palette.cost,
      palette.costQuiet,
      palette.grid,
      palette.axisText,
      palette.highlight,
      input.deviceScale ?? 1,
      payloadDigest(ranked, buckets, dimension),
    ].join("|"),
    title,
    label: figureLabel(title, dimension),
    dimension,
    bucketUnit: unit,
    zone: input.zone,
    size,
    palette,
    ranked,
    buckets,
    geometry,
    cost,
    figures,
    legend,
    readings,
    ...(caption === undefined ? {} : { caption }),
    ...(ranked.length === 0 || buckets.length === 0
      ? { empty: input.empty ?? "No activity in this range." }
      : {}),
  };
}

/** The Models page's chart: the same model, named for that page. */
export function buildModelsRankingChartModel(input: ModelUsageChartInput): ModelUsageChartModel {
  return buildModelUsageChartModel({ ...input, key: input.key ?? "models-ranking" });
}

/**
 * The estimate's whole explanation, as one figure's title.
 *
 * v1.4.0 carried two explanations beside the same figure: a `CostInfo` — the Models
 * family's one sentence, "API-equivalent estimate based on model pricing. Not actual
 * billed spend." (`74e8fcfd:src/ui/components/cost-estimate.tsx:11-31`,
 * `src/ui/model-analytics.ts:21-22`), reachable from an info affordance with an
 * `sr-only` name — and `costValueTitle` on the value itself, which says what *this*
 * total is and what it leaves out (`74e8fcfd:src/ui/summary-items.tsx:19-27`,
 * `views/models.tsx:78-93`). A figure has one title here, so the two read as one
 * sentence: the shared explanation, then this total's own.
 */
export function apiEquivalentFigureTitle(tokens: CostBearingTokens): string {
  return `${API_EQUIVALENT_TOOLTIP} ${costValueTitle(tokens)}`;
}

/**
 * The estimate figure's short stop name, as 1.4.0 wrote it.
 *
 * Both of 1.4.0's estimate affordances carried the same `sr-only` sentence over their
 * tooltip's own text (`74e8fcfd:src/ui/components/estimate.tsx:40`,
 * `cost-estimate.tsx:23`), and the charts that print the estimate printed it from one
 * of the two. It is a name, not a tooltip: the tooltip stays
 * `apiEquivalentFigureTitle` above. It lives here, beside that title and in a module
 * with no host library, because a chart's model builds its own figures.
 */
export const API_EQUIVALENT_FIGURE_NAME = "About the API-equivalent estimate";

/**
 * The Models page's own two figures, as v1.4.0's summary strip carried them
 * (`74e8fcfd:src/ui/views/models.tsx:97-113`): the range's tokens, then the estimate
 * with the note that says what an estimate is.
 */
function defaultFigures(totals: AnalyticsGroupSnapshot["totals"] | undefined): ChartFigure[] {
  if (totals === undefined) return [];
  return [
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
      title: apiEquivalentFigureTitle(totals),
      // `CostInfo` named the trigger "About the API-equivalent estimate"
      // (`74e8fcfd:src/ui/components/cost-estimate.tsx:15-29`, `views/models.tsx:87`).
      name: API_EQUIVALENT_FIGURE_NAME,
    },
  ];
}

/**
 * One bucket's accessible name, as v1.4.0 built it (`model-usage-chart.tsx:222-243`).
 *
 * The range prints with `" to "` between its ends, each row is `${count} tokens,
 * ${cost}` in that order and with that comma, and the aggregate's total closes the
 * sentence (`:225`, `:229`). The unit belongs to the sentence: a screen reader hears
 * no column, so "1,000" alone would not say what it counted.
 * A part that formats to nothing is dropped rather than read as an empty comma.
 */
function bucketLabel(
  rows: readonly ChartDetail[],
  boundary: AnalyticsBucketBoundary,
  unit: "hour" | "day",
  zone: ZoneOffset,
  estimate: CostBearingTokens,
): string {
  return [
    bucketRange(boundary.startMs, boundary.endMs, unit, zone, " to "),
    `total ${formatExactCount(estimate.total)} tokens`,
    ...rows.map(
      (row) =>
        // 1.4.0's own row words, verbatim: "1,000 tokens, ≈ $0.00"
        // (`model-usage-chart.tsx:225`). The unit is part of the sentence a reader
        // hears, not something the absent column implied.
        `${row.label} ${row.value} tokens${row.trailing === undefined ? "" : `, ${row.trailing.value}`}`,
    ),
    `API-equivalent total ${formatCostText(estimate)}`,
  ]
    .filter((part) => part.length > 0)
    .join(", ");
}

/**
 * What one segment's own composition is, under the current emphasis.
 *
 * A segment subdivides only while its series is the emphasised one, and only when
 * the payload carries the entries: an older snapshot with no `childBuckets` draws
 * the parent bar alone, exactly as 1.4.0's `createMemo` fell back
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:325-400`).
 */
interface SegmentComposition {
  kind: "child" | "parent";
  slices: readonly CompositionSlice[];
  /** The slice the breakdown's selection names, when it exists in this payload. */
  selectedKey?: string;
  /**
   * A sole hidden parent has no slices to divide, so the aggregate's own envelope
   * carries the selection instead: `true` keeps it at full ink, `false` quiets it as
   * a non-match (`model-usage-chart.tsx:363-388`).
   */
  envelopeEmphasis?: "true" | "false";
}

/** Whether one child key is really in the series' own subdivision table. */
function hasChild(entry: AnalyticsSeries, dimension: AnalyticsDimension, key: string): boolean {
  const childDimension = oppositeDimension(dimension);
  return (
    entry.childBuckets?.some((bucket) =>
      bucket.some((child) => entityKey(childDimension, child.identity) === key),
    ) === true
  );
}

/** Whether one hidden parent is really in the aggregate's own table. */
function hasParent(entry: AnalyticsSeries, dimension: AnalyticsDimension, key: string): boolean {
  if (entry.kind !== "other") return false;
  return (
    entry.parentBuckets?.some((bucket) =>
      bucket.some((parent) => entityKey(dimension, parent.identity) === key),
    ) === true
  );
}

function segmentComposition(input: {
  entry: AnalyticsSeries | undefined;
  key: string;
  segment: ModelChartSegment;
  emphasis: string | undefined;
  dimension: AnalyticsDimension;
  inspection: ModelSeriesInspection | undefined;
}): SegmentComposition {
  const { entry, key, segment, emphasis, dimension, inspection } = input;
  if (entry === undefined || emphasis !== key) return { kind: "child", slices: [] };
  const parentTokens = entry.buckets[segment.bucketIndex];
  // New snapshots carry exact hidden parents for Other; an older one without them
  // keeps the opposite-dimension child composition.
  if (entry.kind === "other" && entry.parentBuckets !== undefined) {
    const parents = entry.parentBuckets[segment.bucketIndex];
    const selection = inspection?.parent;
    const selectedKey =
      selection !== undefined &&
      selection.seriesKey === key &&
      hasParent(entry, dimension, selection.parentKey)
        ? selection.parentKey
        : undefined;
    const slices = buildParentCompositionSlices({ segment, parentTokens, parents, dimension });
    const soleKey =
      parents !== undefined && parents.length === 1 && parents[0] !== undefined
        ? entityKey(dimension, parents[0].identity)
        : undefined;
    if (selectedKey === undefined) return { kind: "parent", slices };
    return {
      kind: "parent",
      slices,
      selectedKey,
      ...(slices.length === 0
        ? { envelopeEmphasis: soleKey === selectedKey ? "true" : "false" }
        : {}),
    };
  }
  const selection = inspection?.child;
  const selectedKey =
    selection !== undefined &&
    selection.seriesKey === key &&
    hasChild(entry, dimension, selection.childKey)
      ? selection.childKey
      : undefined;
  const slices = buildChildCompositionSlices({
    segment,
    parentTokens,
    children: entry.childBuckets?.[segment.bucketIndex],
    dimension,
  });
  return { kind: "child", slices, ...(selectedKey === undefined ? {} : { selectedKey }) };
}

/** One token axis figure: the count at the plot's left edge, right-aligned. */
function tokenFigure(tick: { y: number; value: number }, plot: PlotRect, fill: string): string {
  return axisFigure({
    part: "axis",
    axis: "tokens",
    x: plot.left - 8,
    y: tick.y + 3,
    anchor: "end",
    fill,
    content: formatTokenCount(tick.value),
  });
}

/** One cost axis figure: the estimate at the plot's right edge, left-aligned. */
function costFigure(
  tick: { y: number; value: number },
  plot: PlotRect,
  fill: string,
  step: number,
): string {
  return axisFigure({
    part: "axis",
    axis: "cost",
    x: plot.right + 8,
    y: tick.y + 3,
    anchor: "start",
    fill,
    content: formatApiEquivalentCostTick(tick.value, step),
  });
}

/** 1.4.0's tick mark: a four-unit arm off the plot's right edge (`.qg-chart__tick-mark`). */
const TICK_ARM = 4;

/** One cost axis tick mark: the arm beside the figure that annotates it. */
function costMark(tick: { y: number }, plot: PlotRect, ink: string): string {
  const at = svgNumber(tick.y);
  const from = svgNumber(plot.right);
  const to = svgNumber(plot.right + TICK_ARM);
  return svgElement("line", [
    ["data-part", "tick-mark"],
    ["x1", from],
    ["x2", to],
    ["y1", at],
    ["y2", at],
    ["stroke", ink],
    ["stroke-width", 1],
  ]);
}

/** One axis title: the axis' own words, at the plot edge that axis belongs to. */
function titleFigure(input: {
  axis: string;
  x: number;
  y: number;
  anchor: "start" | "end";
  fill: string;
  content: string;
}): string {
  return axisFigure({ part: "axis-title", ...input, extra: AXIS_TITLE_TYPE });
}

/** One bucket label: the tick under its slot's centre, inside the figure's own foot. */
function bucketFigure(
  boundary: { startMs: number },
  index: number,
  model: ModelUsageChartModel,
): string {
  const { geometry, size, bucketUnit, zone, palette } = model;
  return axisFigure({
    part: "axis",
    axis: "buckets",
    x: geometry.slotX(index) + geometry.slot / 2,
    y: size.height - 8,
    anchor: "middle",
    fill: palette.axisText,
    content: formatBucketTick(boundary.startMs, bucketUnit, zone),
  });
}

/**
 * The rectangle every bar and slice carries: where it sits, and how round it is.
 *
 * A segment takes the geometry's own radius — 1.4.0's one unit, constrained by the
 * bar's size (`src/ui/model-chart-geometry.ts:28`) — while a child slice is drawn
 * with square corners, as `.qg-chart__child-slice` was: the slices tile inside the
 * envelope, and a corner on each would draw the gaps it is meant to avoid.
 */
function barAttributes(
  box: { x: number; y: number; width: number; height: number },
  radius?: number,
): readonly SvgAttribute[] {
  return [
    ["x", svgNumber(box.x)],
    ["y", svgNumber(box.y)],
    ["width", svgNumber(box.width)],
    ["height", svgNumber(box.height)],
    ["rx", radius === undefined ? undefined : svgNumber(radius)],
    ["ry", radius === undefined ? undefined : svgNumber(radius)],
  ];
}

/**
 * The figure, from the model alone.
 *
 * It is pure: the same model, emphasis and inspection always produce the same
 * string, which is what lets the view hold one image until one of them moves. The
 * legend, the hit columns and the tooltip are absent by design, because they are
 * nodes over the surface (`./models-ranking-chart-view.ts`).
 *
 * The elements are pushed in layers rather than bar by bar — every grid line, then
 * the figures that annotate them, then the bars, the line over them and the labels
 * beneath — which is also the order a raster paints them in.
 *
 * `emphasis` is the legend's active series key — v1.4.0's `data-highlight`, which
 * quieted every other bar and the cost line — and `inspection` is the breakdown's
 * own selection inside that series.
 */
export function renderModelUsageChartSvg(
  model: ModelUsageChartModel,
  emphasis?: string,
  inspection?: ModelSeriesInspection,
): string {
  const { size, geometry, cost, palette, ranked, buckets, dimension } = model;
  const plot = geometry.plot;
  const parts: string[] = [];
  /** The cost line's ink: its own amber at rest, the quiet grey under emphasis. */
  const costInk = emphasis === undefined ? palette.cost : palette.costQuiet;
  const keyAt = (seriesIndex: number): string => {
    const entry = ranked[seriesIndex];
    return entry === undefined ? "other" : seriesKey(entry, dimension);
  };
  const inkAt = (seriesIndex: number): string =>
    rankInk(palette, seriesIndex, ranked[seriesIndex]?.kind ?? "other");

  // The cost line's halo, as the one `<defs>` every element that names it shares.
  // 1.4.0 wrote it as a CSS `drop-shadow(0 0 1px rgb(0 0 0 / .75))` on
  // `.qg-chart__cost-line` (`74e8fcfd:src/ui/styles.css:1399-1400`) so the amber line
  // stayed legible over the pale Other bar; the equivalent SVG is a filter with a
  // shadow that does not offset and a 0.5-unit standard deviation, because a CSS blur
  // radius is twice the deviation that draws it — `1px` is `stdDeviation` 0.5, not 1.
  // A lone bucket's arm carried the same class as the line — `"qg-chart__cost-line
  // qg-chart__cost-isolated"` (`model-usage-chart.tsx:559`) — so it wore the halo too,
  // and it names it here for the same reason. Whether the host's rasterizer honours
  // `feDropShadow` is unverified — the d.ts documents no SVG *renderer* at all, only
  // the decoder that takes the document (`opencode.d.ts:10671`, `:10686-10687`) — so
  // this is listed for a manual check, and a decoder that ignores it draws both marks
  // exactly as they were.
  if (cost.runs.length + cost.isolated.length > 0) parts.push(costHalo(plot));

  // The token axis: its grid across the plot, then the counts it prints.
  for (const tick of geometry.ticks) parts.push(plotGridLine(plot, tick.y, palette.grid));
  for (const tick of geometry.ticks) parts.push(tokenFigure(tick, plot, palette.axisText));
  parts.push(
    titleFigure({
      axis: "tokens",
      x: plot.left,
      y: plot.top - 6,
      anchor: "start",
      fill: palette.axisText,
      content: "TOKEN USAGE",
    }),
  );

  // The cost axis exists only where a bucket carries a number for it: a range whose
  // every bucket is unpriced raises no right-hand axis at all
  // (`model-usage-chart.tsx:432-470`).
  if (cost.hasNumeric) {
    parts.push(
      titleFigure({
        axis: "cost",
        x: plot.right,
        y: plot.top - 6,
        anchor: "end",
        fill: costInk,
        content: "API-EQUIVALENT ($)",
      }),
    );
    for (const tick of cost.ticks) parts.push(costMark(tick, plot, palette.grid));
    for (const tick of cost.ticks) parts.push(costFigure(tick, plot, costInk, cost.tickStep));
  }

  // The bars: one envelope per segment, then the slices an emphasised series divides
  // its own envelope into.
  for (const bar of geometry.bars) {
    for (const segment of bar.segments) {
      parts.push(segmentShape(model, segment, emphasis, inspection, keyAt, inkAt));
      const composition = segmentComposition({
        entry: ranked[segment.seriesIndex],
        key: keyAt(segment.seriesIndex),
        segment,
        emphasis,
        dimension,
        inspection,
      });
      for (const slice of composition.slices) {
        parts.push(
          sliceShape({
            composition,
            slice,
            key: keyAt(segment.seriesIndex),
            bucketIndex: segment.bucketIndex,
            ink: inkAt(segment.seriesIndex),
            palette,
          }),
        );
      }
    }
  }

  // The API-equivalent line, over the bars it annotates, then a lone numeric bucket
  // as a three-unit arm either side rather than a dot
  // (`model-usage-chart.tsx:520-535`).
  for (const run of cost.runs) parts.push(costRunShape(run, costInk));
  for (const point of cost.isolated) parts.push(costPointShape(point, plot.bottom, costInk));

  for (const index of geometry.labelIndexes) {
    const boundary = buckets[index];
    if (boundary !== undefined) parts.push(bucketFigure(boundary, index, model));
  }

  return svgDocument({ size, label: model.label, parts });
}

/** One segment: its own geometry, its rank's ink, and how far it quietens. */
function segmentShape(
  model: ModelUsageChartModel,
  segment: ModelChartSegment,
  emphasis: string | undefined,
  inspection: ModelSeriesInspection | undefined,
  keyAt: (seriesIndex: number) => string,
  inkAt: (seriesIndex: number) => string,
): string {
  const key = keyAt(segment.seriesIndex);
  const composition = segmentComposition({
    entry: model.ranked[segment.seriesIndex],
    key,
    segment,
    emphasis,
    dimension: model.dimension,
    inspection,
  });
  const quieted =
    composition.envelopeEmphasis === "false" || (emphasis !== undefined && emphasis !== key);
  return svgElement("rect", [
    ["data-part", "segment"],
    ["data-series-key", key],
    ["data-bucket-index", segment.bucketIndex],
    ...barAttributes(segment, segment.radius),
    ["fill", inkAt(segment.seriesIndex)],
    // A subdivided envelope keeps its exact geometry and quietens its own fill, so
    // the slices read as parts of it (`model-usage-chart.tsx:414`).
    ["fill-opacity", composition.slices.length > 0 ? ENVELOPE_FADE : undefined],
    ["opacity", quieted ? EMPHASIS_QUIET : undefined],
  ]);
}

/** One slice of a subdivided envelope: the shade ladder, and the selection's stroke. */
function sliceShape(input: {
  composition: SegmentComposition;
  slice: CompositionSlice;
  key: string;
  bucketIndex: number;
  ink: string;
  palette: ModelUsageChartPalette;
}): string {
  const { composition, slice, palette } = input;
  const selected = composition.selectedKey === slice.key;
  return svgElement("rect", [
    ["data-part", "child-slice"],
    ["data-slice-kind", composition.kind],
    ["data-series-key", input.key],
    ["data-bucket-index", input.bucketIndex],
    [composition.kind === "child" ? "data-child-key" : "data-parent-key", slice.key],
    ["data-highlighted", composition.selectedKey === undefined ? undefined : String(selected)],
    ...barAttributes(slice),
    ["fill", input.ink],
    // The neutral shade ladder: it depends on slice order, never on the entity's own
    // palette, so a child can never borrow a rank's hue.
    ["fill-opacity", svgNumber(slice.fillOpacity)],
    ["stroke", selected ? palette.highlight : undefined],
    ["stroke-width", selected ? 1 : undefined],
    // The mark is painted inside the slice, as `.qg-chart__child-slice[data-highlighted]`
    // set `paint-order: stroke` (`74e8fcfd:src/ui/styles.css:1364-1368`): half a unit of
    // the stroke would otherwise sit over the neighbour's share.
    ["paint-order", selected ? "stroke" : undefined],
    ["opacity", composition.selectedKey !== undefined && !selected ? SLICE_QUIET : undefined],
  ]);
}

/** The halo's name inside one document, which is the only scope an SVG id has. */
const COST_HALO = "qg-cost-halo";

/**
 * How far the halo's region reaches past the plot.
 *
 * The blur is 1.5 units of a 0.5 standard deviation — three deviations, the span a
 * Gaussian's shadow is drawn over — plus the half of the 1.25 stroke that sits
 * outside the path. Four units covers both and stays well inside the figure.
 */
const COST_HALO_REACH = 4;

/**
 * The cost line's halo, as the `defs` that describe it.
 *
 * The blur is 0.5, not 1: CSS measures a shadow's blur by its radius, which is twice
 * the standard deviation a Gaussian uses — `drop-shadow(0 0 1px …)` is one pixel of
 * blur radius, so `stdDeviation` 0.5 draws the same halo
 * (`74e8fcfd:src/ui/styles.css:1399-1400`).
 *
 * The region is the plot padded by `COST_HALO_REACH` in user space, never a
 * percentage of the element's own bounds: a percentage region is measured on the
 * path's bounding box, and a run whose buckets all cost the same draws a horizontal
 * path whose box has no height at all. An empty filter region makes the renderer
 * skip the filtered element outright — the line would vanish at exactly the payload
 * that most needs it. The plot's own rect is not degenerate, so the region never is.
 *
 * `svgElement` escapes content, so the two nested elements are joined here rather
 * than nested through it: both attribute sets are literals, so there is nothing in
 * them to escape.
 */
function costHalo(plot: PlotRect): string {
  const shadow = svgElement("feDropShadow", [
    ["dx", 0],
    ["dy", 0],
    ["stdDeviation", 0.5],
    ["flood-color", "#000000"],
    ["flood-opacity", 0.75],
  ]);
  return (
    `<defs><filter id="${COST_HALO}" filterUnits="userSpaceOnUse"` +
    ` x="${svgNumber(plot.left - COST_HALO_REACH)}"` +
    ` y="${svgNumber(plot.top - COST_HALO_REACH)}"` +
    ` width="${svgNumber(plot.width + COST_HALO_REACH * 2)}"` +
    ` height="${svgNumber(plot.height + COST_HALO_REACH * 2)}">` +
    `${shadow}</filter></defs>`
  );
}

/** One contiguous numeric run of the cost line, as its own smooth path. */
function costRunShape(run: ModelCostOverlayGeometry["runs"][number], ink: string): string {
  return svgElement("path", [
    ["data-part", "cost-line"],
    ["data-partial", run.partial ? "true" : undefined],
    ["data-buckets", `${run.firstBucketIndex}-${run.lastBucketIndex}`],
    ["d", run.path],
    ["fill", "none"],
    ["stroke", ink],
    ["stroke-width", 1.25],
    ["stroke-linecap", "round"],
    ["stroke-linejoin", "round"],
    // The halo above, so the line reads over the bars it annotates.
    ["filter", `url(#${COST_HALO})`],
  ]);
}

/**
 * One isolated cost bucket: a short arm at the plot's baseline when it has no y.
 *
 * It wore both of 1.4.0's classes — `"qg-chart__cost-line qg-chart__cost-isolated"`
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:559`) — so the 1.5-wide arm and
 * the halo the line carries are both the line's, and only the width is its own
 * (`styles.css:1404-1406`).
 */
function costPointShape(
  point: ModelCostOverlayGeometry["isolated"][number],
  baseline: number,
  ink: string,
): string {
  const y = point.y ?? baseline;
  return svgElement("line", [
    ["data-part", "cost-isolated"],
    ["data-status", point.status],
    ["data-bucket-index", point.bucketIndex],
    ["x1", svgNumber(point.x - 3)],
    ["x2", svgNumber(point.x + 3)],
    ["y1", svgNumber(y)],
    ["y2", svgNumber(y)],
    ["stroke", ink],
    ["stroke-width", 1.5],
    ["stroke-linecap", "round"],
    ["filter", `url(#${COST_HALO})`],
  ]);
}

/**
 * The figure's variant: which series the legend emphasises, and which slice the
 * breakdown selects inside it.
 *
 * It is part of the image's key rather than of the model's version, because the
 * payload can draw two of them — the quiet figure and the emphasised one — and the
 * view holds both across the enter and leave edges a badge reports.
 */
export function modelChartVariant(
  emphasis: string | undefined,
  inspection: ModelSeriesInspection | undefined,
): string {
  const child = inspection?.child;
  const parent = inspection?.parent;
  return [
    emphasis ?? "",
    child === undefined ? "" : `${child.seriesKey}:${child.childKey}`,
    parent === undefined ? "" : `${parent.seriesKey}:${parent.parentKey}`,
  ].join("|");
}
