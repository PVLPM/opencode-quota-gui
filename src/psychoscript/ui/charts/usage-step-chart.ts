/**
 * The Usage tab's per-window step chart, drawn as one SVG.
 *
 * v1.4.0 drew this figure as a live Solid subtree
 * (`74e8fcfd:src/ui/components/usage-window-chart.tsx:434-540`): a stage rect, a
 * percent grid, three time ticks, one path per epoch, the dashed runway
 * projection, a boundary mark per break, one dot per step, then the crosshair.
 * Everything it read is geometry, so the window draws the same figure once and
 * hands it to the host as an image — `Images.FromSvg` (`opencode.d.ts:10687`)
 * decodes it off the UI thread — instead of re-running a renderer on every frame.
 *
 * The drawing rules are the ones 1.4.0's stylesheet states, carried as attributes
 * because a rasterized SVG has no stylesheet to read:
 *
 * | element | 1.4.0 | here |
 * |---|---|---|
 * | stage | `styles.css:4039-4041` | `[data-part="stage"]`, `UsageStepChartPalette.stage` |
 * | percent grid | `styles.css:4043-4045` | `[data-part="grid"]` |
 * | axis figures | `styles.css:1288-1292` | `[data-part="axis"]`, 10 px figures |
 * | line | `styles.css:4056-4063` | `[data-part="line"]`, 2.4 wide, round joins |
 * | dot | `styles.css:4068-4072` | `[data-part="dot"]`, r 2.2, ringed in the stage ink |
 * | boundary | `styles.css:4076-4085` | `[data-part="boundary"]`, dashed 3 3, 0.7 |
 * | reset boundary | `styles.css:4087-4094` | `[data-part="boundary"][data-boundary="reset"]`, 0.9 |
 * | runway | `styles.css:4098-4105` | `[data-part="projection"]`, 1.25, dashed 2 3 |
 *
 * The crosshair is not in the image: the inspected step changes on every pointer
 * move, and a new image per move would be a new decode per move. It is a node over
 * the surface, positioned from the geometry this function returns
 * (`./usage-step-chart-view.ts`).
 *
 * Colours arrive as strings, because an SVG cannot read the window's theme: the
 * caller resolves the tokens v1.4.0's stylesheet named with `Theme.Resolve`
 * (`opencode.d.ts:10162`), which answers `#RRGGBBAA` for the theme in use. Nothing
 * here holds a palette of its own.
 */
import type { UsageRangeKey, UsageWindowSeries } from "../../../contracts/usage.js";
import { formatClock, formatDay, type ZoneOffset } from "../../../shared/date-format.js";
import type { ChartSize, PlotRect } from "../../../ui/chart-geometry.js";
import { plotRect } from "../../../ui/plot-rect.js";
import { USAGE_MEASUREMENT_DOT_RADIUS } from "../../../ui/usage-mark.js";
import { type UsageRunwayHint, usageRunwayProjection } from "../../../ui/usage-runway.js";
import {
  buildUsageStepGeometry,
  type UsageDisplayMode,
  type UsageStepAxis,
  type UsageStepGeometry,
} from "../../../ui/usage-step-geometry.js";
import { buildUsageChartGrid, usageStepNoun, usageWindowStepRule } from "./zoned-usage-steps.js";

/**
 * The size 1.4.0 gave a window plot (`usage-window-chart.tsx:66-70`): the compact
 * height holds at every width, and one chart unit is one CSS pixel.
 */
export const USAGE_STEP_CHART_SIZE: ChartSize = {
  width: 900,
  height: 132,
  padding: { top: 8, right: 16, bottom: 20, left: 34 },
};

/** The percent grid, coarsest first: 100% at the top of a remaining plot. */
const PERCENT_TICKS = [100, 50, 0] as const;

/** Three time ticks, at the axis start, its middle and its end. */
const AXIS_FRACTIONS = [0, 0.5, 1] as const;

/** A span this short labels its ticks with a clock rather than a date. */
const TIME_ONLY_SPAN_MS = 36 * 60 * 60 * 1_000;

/**
 * The axis figures' own size and stack, as 1.4.0's stylesheet set them: 10 px
 * (`styles.css:1288-1292`) in the app's sans stack — what `--font-family-sans`
 * resolved to when the app did not set it (`74e8fcfd:src/ui/base.css:28`).
 */
const AXIS_FONT_SIZE = 10;
const AXIS_FONT_FAMILY = "ui-sans-serif, system-ui, sans-serif";
/**
 * `font-variant-numeric: tabular-nums`, which 1.4.0's `.qg-chart__axis-label`
 * set (`styles.css:1290`), so a percentage that changes keeps its width and the
 * axis figures do not jitter under a redraw. A raster asks CSS, not the SVG 1.1
 * presentation attributes — `font-variant-numeric` is not one of them — so it
 * travels in a `style` declaration.
 */
const AXIS_TEXT_STYLE = "font-variant-numeric: tabular-nums";

/**
 * The inks the figure draws with, one per token 1.4.0's stylesheet named, resolved
 * by the caller for the theme in use.
 */
export interface UsageStepChartPalette {
  /** `--qg-usage-stage`: the plot's fill, and the ring around every mark. */
  stage: string;
  /** `--qg-border`: the percent grid lines. */
  grid: string;
  /** `--qg-text-muted`: the percent and time figures. */
  axisText: string;
  /** `--qg-chart-context`: the line and its marks. */
  line: string;
  /** `--qg-warning`: the dashed runway projection. */
  projection: string;
  /** `--qg-text-secondary`: a break that is not a reset. */
  boundary: string;
  /** `--qg-success`: a boundary the provider proved to be a reset. */
  reset: string;
  /** `--qg-text`: the inspected point. */
  inspected: string;
}

/** One time tick: where it sits, in chart units, and what it says. */
export interface UsageStepChartTick {
  x: number;
  label: string;
}

/** A built figure: the image, and the geometry the overlay reads without redrawing. */
export interface UsageStepChart {
  /** The `<svg>` document, ready for `Images.FromSvg`. */
  svg: string;
  /** The figure's accessible name, as 1.4.0's `<svg role="img">` carried it. */
  label: string;
  /** Where every step, mark and marker sits: the overlay's only input. */
  geometry: UsageStepGeometry;
  /** The axis the figure was drawn on, extended to include a projection. */
  axis: UsageStepAxis;
  /** The percent grid and the time ticks, in chart units. */
  ticks: { percent: { value: number; y: number }[]; time: UsageStepChartTick[] };
  /** The size the figure was drawn at: the plot rect is `plotRect(size)`. */
  size: ChartSize;
  /** No stored reading in this range: the caller draws its own empty state. */
  empty: boolean;
}

export interface UsageStepChartInput {
  /** The window this plot belongs to: its axis, its steps and its readings. */
  window: Pick<
    UsageWindowSeries,
    "label" | "axis" | "points" | "links" | "intervals" | "conflicts" | "metric" | "rowId"
  >;
  /** The card the window belongs to, for the accessible name. */
  accountLabel: string;
  mode: UsageDisplayMode;
  range: UsageRangeKey;
  nowMs: number;
  /** The payload's zone, as the offset in force at an instant. */
  offsetAt: ZoneOffset;
  /** The card's own five-hour and weekly windows, when it reports them. */
  sessions?: Pick<UsageWindowSeries, "points" | "links">;
  weeks?: Pick<UsageWindowSeries, "points" | "links">;
  /** The card row's own runway hint, as the quota card already computed it. */
  runway?: UsageRunwayHint;
  palette: UsageStepChartPalette;
  /** The layout size; defaults to 1.4.0's compact window plot. */
  size?: ChartSize;
}

/** The XML a text or attribute value cannot carry unescaped. */
const XML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => XML_ENTITIES[character] ?? character);
}

/** A coordinate as the shortest figure the SVG syntax needs. */
function num(value: number): string {
  return String(Number.isFinite(value) ? Math.round(value * 100) / 100 : 0);
}

/** One attribute, or nothing when the value is absent. */
type Attribute = readonly [string, string | number | undefined];

/**
 * One element. Attributes keep the order they are listed in, so the same figure
 * always spells the same string and a caller can compare two of them.
 */
function element(tag: string, attributes: readonly Attribute[], content?: string): string {
  let written = "";
  for (const [name, value] of attributes) {
    if (value === undefined) continue;
    written += ` ${name}="${escapeXml(String(value))}"`;
  }
  return content === undefined ? `<${tag}${written}/>` : `<${tag}${written}>${content}</${tag}>`;
}

/**
 * The figure, from geometry alone.
 *
 * It is pure: the same geometry, size and palette always produce the same string,
 * which is what lets a caller hold one image until the data moves. The crosshair
 * and the inspected point are absent by design, because the overlay draws them.
 */
export function renderUsageStepChartSvg(input: {
  size: ChartSize;
  plot: PlotRect;
  axis: UsageStepAxis;
  geometry: UsageStepGeometry;
  mode: UsageDisplayMode;
  offsetAt: ZoneOffset;
  palette: UsageStepChartPalette;
  label: string;
}): { svg: string; ticks: UsageStepChart["ticks"] } {
  const { size, plot, axis, geometry, mode, offsetAt, palette, label } = input;
  const span = axis.endMs - axis.startMs;
  const percent = PERCENT_TICKS.map((value) => ({
    value,
    y: geometry.yForPercent(mode === "used" ? 100 - value : value),
  }));
  const time = AXIS_FRACTIONS.map((fraction) => {
    const ms = axis.startMs + span * fraction;
    return {
      x: geometry.xForMs(ms),
      label: span <= TIME_ONLY_SPAN_MS ? formatClock(ms, offsetAt) : formatDay(ms, offsetAt),
    };
  });

  const parts: string[] = [
    element("rect", [
      ["data-part", "stage"],
      ["x", num(plot.left)],
      ["y", num(plot.top)],
      ["width", num(plot.width)],
      ["height", num(plot.height)],
      ["fill", palette.stage],
    ]),
  ];

  for (const tick of percent) {
    parts.push(
      element("line", [
        ["data-part", "grid"],
        ["x1", num(plot.left)],
        ["x2", num(plot.right)],
        ["y1", num(tick.y)],
        ["y2", num(tick.y)],
        ["stroke", palette.grid],
        ["stroke-width", 1],
      ]),
      element(
        "text",
        [
          ["data-part", "axis"],
          ["x", num(plot.left - 6)],
          ["y", num(tick.y + 3)],
          ["text-anchor", "end"],
          ["font-size", AXIS_FONT_SIZE],
          ["font-family", AXIS_FONT_FAMILY],
          ["style", AXIS_TEXT_STYLE],
          ["fill", palette.axisText],
        ],
        `${tick.value}%`,
      ),
    );
  }

  for (const tick of time) {
    parts.push(
      element(
        "text",
        [
          ["data-part", "axis"],
          ["x", num(tick.x)],
          ["y", num(size.height - 6)],
          ["text-anchor", "middle"],
          ["font-size", AXIS_FONT_SIZE],
          ["font-family", AXIS_FONT_FAMILY],
          ["style", AXIS_TEXT_STYLE],
          ["fill", palette.axisText],
        ],
        escapeXml(tick.label),
      ),
    );
  }

  for (const path of geometry.linePaths) {
    parts.push(
      element("path", [
        ["data-part", "line"],
        ["d", path],
        ["fill", "none"],
        ["stroke", palette.line],
        ["stroke-width", 2.4],
        ["stroke-linecap", "round"],
        ["stroke-linejoin", "round"],
        ["vector-effect", "non-scaling-stroke"],
      ]),
    );
  }

  if (geometry.projectionPath !== undefined) {
    parts.push(
      element("path", [
        ["data-part", "projection"],
        ["d", geometry.projectionPath],
        ["fill", "none"],
        ["stroke", palette.projection],
        ["stroke-width", 1.25],
        ["stroke-dasharray", "2 3"],
        ["stroke-linecap", "round"],
        ["vector-effect", "non-scaling-stroke"],
      ]),
    );
  }

  for (const marker of geometry.markers) {
    const ink = marker.boundary === "reset" ? palette.reset : palette.boundary;
    const opacity = marker.boundary === "reset" ? 0.9 : 0.7;
    parts.push(
      element("line", [
        ["data-part", "boundary"],
        ["data-boundary", marker.boundary],
        ["x1", num(marker.x)],
        ["x2", num(marker.x)],
        ["y1", num(plot.top)],
        ["y2", num(plot.bottom)],
        ["stroke", ink],
        ["stroke-width", 1],
        ["stroke-dasharray", "3 3"],
        ["opacity", opacity],
      ]),
      // The diamond: a six-unit square turned 45° about the plot's top edge.
      element("rect", [
        ["data-part", "boundary-mark"],
        ["data-boundary", marker.boundary],
        ["x", num(marker.x - 3)],
        ["y", num(plot.top + 2)],
        ["width", 6],
        ["height", 6],
        ["transform", `rotate(45 ${num(marker.x)} ${num(plot.top + 5)})`],
        ["fill", ink],
        ["opacity", opacity],
      ]),
    );
  }

  for (const dot of geometry.measurementDots) {
    parts.push(
      element("circle", [
        ["data-part", "dot"],
        ["cx", num(dot.x)],
        ["cy", num(dot.y)],
        ["r", USAGE_MEASUREMENT_DOT_RADIUS],
        ["fill", palette.line],
        ["stroke", palette.stage],
        ["stroke-width", 1],
      ]),
    );
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${num(size.width)}" height="${num(size.height)}" ` +
    `viewBox="0 0 ${num(size.width)} ${num(size.height)}" role="img" aria-label="${escapeXml(label)}">` +
    `${parts.join("")}</svg>`;

  return { svg, ticks: { percent, time } };
}

/**
 * The 1.4.0 figure's accessible name (`usage-window-chart.tsx:497-508`), which says
 * what one mark stands for so a reader who cannot see the dots still hears it.
 */
export function usageChartLabel(input: {
  accountLabel: string;
  windowLabel: string;
  mode: UsageDisplayMode;
  axis: UsageStepAxis;
  offsetAt: ZoneOffset;
  stepKind: UsageStepGeometry["stepKind"];
  stepMs: number;
  stepCount: number;
  projected: boolean;
}): string {
  const mode = input.mode === "used" ? "used" : "remaining";
  const from = formatDay(input.axis.startMs, input.offsetAt);
  const to = formatDay(input.axis.endMs, input.offsetAt);
  const readings = input.stepCount;
  const noun = usageStepNoun(input.stepKind, input.stepMs);
  const stepping =
    input.stepKind === "reading"
      ? `Each of its ${readings} stored ${readings === 1 ? "reading" : "readings"} is its own mark and its own inspection stop`
      : input.stepKind === "time"
        ? `The axis steps by ${noun}; one dot marks each step's latest stored measurement`
        : `One dot per ${noun} marks that step's latest stored measurement`;
  const estimate = input.projected ? " An amber dashed line projects runway." : "";
  return `${input.accountLabel} ${input.windowLabel}: ${mode} percent from ${from} to ${to}. ${stepping}, and time outside the stored history stays empty.${estimate}`;
}

/**
 * One window's figure: the runway projection first, because it extends the axis;
 * then the window's own step grid; then the geometry; then the drawing.
 *
 * The projection comes from the card row's own numbers (`../usage-runway`), so the
 * dashed line and the quota card can never disagree about where the burn lands.
 */
export function buildUsageStepChart(input: UsageStepChartInput): UsageStepChart {
  const { window, mode, offsetAt } = input;
  const size = input.size ?? USAGE_STEP_CHART_SIZE;
  const plot = plotRect(size);
  const last = window.points.at(-1);
  const projection = usageRunwayProjection({
    last,
    hint: input.runway,
    axis: window.axis,
    range: input.range,
    nowMs: input.nowMs,
  });
  // Current extends its axis to include the projection; every other range draws
  // only one that already fits, and its history band still stops at the axis end.
  const axis: UsageStepAxis =
    projection !== undefined && projection.endMs > window.axis.endMs
      ? { startMs: window.axis.startMs, endMs: projection.endMs }
      : window.axis;
  const grid = buildUsageChartGrid({
    axis,
    plotWidth: plot.width,
    offsetAt,
    rule: usageWindowStepRule(window),
    ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
    ...(input.weeks === undefined ? {} : { weeks: input.weeks }),
  });
  const geometry = buildUsageStepGeometry({
    axis,
    plot,
    mode,
    points: window.points,
    links: window.links,
    intervals: window.intervals,
    grid,
    ...(window.conflicts === undefined ? {} : { conflicts: window.conflicts }),
    historyEndMs: window.axis.endMs,
    ...(projection === undefined || last === undefined
      ? {}
      : {
          projection: {
            fromMs: last.endMs,
            fromRemainingPercent: last.remainingPercent,
            toMs: projection.endMs,
            toRemainingPercent: projection.toRemainingPercent,
          },
        }),
    // One knot per chart unit: the surface rasterizes the path at this plot's own
    // width, so a denser path is bytes the raster cannot show.
    knotBudget: Math.max(2, Math.round(plot.width)),
  });
  const label = usageChartLabel({
    accountLabel: input.accountLabel,
    windowLabel: window.label,
    mode,
    axis,
    offsetAt,
    stepKind: geometry.stepKind,
    stepMs: geometry.timeStepMs,
    stepCount: geometry.timeSteps.length,
    projected: projection !== undefined,
  });
  const { svg, ticks } = renderUsageStepChartSvg({
    size,
    plot,
    axis,
    geometry,
    mode,
    offsetAt,
    palette: input.palette,
    label,
  });
  return {
    svg,
    label,
    geometry,
    axis,
    ticks,
    size,
    empty: window.points.length === 0,
  };
}
