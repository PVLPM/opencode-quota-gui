/**
 * The session chart's figure: v1.4.0's step series, drawn as one SVG.
 *
 * v1.4.0 drew one shared chart (`74e8fcfd:src/ui/components/session-chart.tsx`).
 * The main variant plotted the orchestrator's own steps with four series: context
 * on a left axis, own cumulative and tree cumulative on one shared right axis, and
 * the token-weighted cache rate on a fixed 0–100% scale, plus compaction markers,
 * model/effort transitions and prompt markers. The focus variant is one session's
 * individual chart, with no descendants at all
 * (`74e8fcfd:src/ui/views/session.tsx:135-140`, `focusSessionSnapshot`).
 *
 * The host draws no line, path or circle node (`opencode.d.ts:11446-11610`), so
 * the same figure is serialized once and handed over as an image
 * (`Images.FromSvg`, `opencode.d.ts:10687`); what a pointer or the keyboard does
 * to it — a crosshair, a tooltip, an inspected step — is a node over the surface
 * (`./session-chart-view.ts`).
 *
 * The geometry is not reimplemented. `buildSessionChartGeometry` builds the four
 * series, their axes, the ticks, the label stride, the compaction positions and
 * the cache rates (`src/ui/chart-geometry.ts:571`), `stepTimings` and
 * `sessionGapMetrics` own the observed idle/reuse gaps (`src/ui/session-gaps.ts:132`,
 * `:186`), and `modelTransitions` owns the recorded switches
 * (`src/ui/session-timing.ts:18`).
 *
 * Every element is the one 1.4.0's stylesheet described, carried as attributes
 * because a rasterized SVG has no stylesheet to read:
 *
 * | element | 1.4.0 | here |
 * |---|---|---|
 * | grid line | `styles.css:1273-1276` | `data-part="grid"`, `stroke-width` 1 |
 * | axis figure | `styles.css:1288-1292` | `data-part="axis"`, 10 px, tabular |
 * | axis title | `styles.css:1473-1479` | `data-part="axis-title"`, 550, `0.06em` |
 * | context ink | `styles.css:1497-1500` | `data-axis="context"`, the context ink |
 * | right axis ink | `styles.css:1502-1506` | `data-axis="cumulative"`, muted |
 * | tick mark | `styles.css:1508-1511` | `data-part="tick-mark"`, 4 units wide |
 * | compaction | `styles.css:1466-1470` | `data-part="marker"`, dashed `3 3` |
 * | area | `styles.css:1510-1527` | `data-part="area"`, its own fill opacity |
 * | line | `styles.css:1529-1554` | `data-part="line"`, both cumulatives dashed |
 * | lone point | `styles.css:1556-1566` | `data-part="point"`, r 3.5–4.5 |
 * | rate line | `styles.css:1415-1418` | `data-part="rate-line"`, 1.5 |
 * | rate halo | `styles.css:1413-1418` | `data-part="rate-line-halo"`, the shadow |
 * | rate point | `styles.css:1383-1386` | `data-part="rate-point"`, r 2.5 |
 * | model change | `styles.css:1418-1421` | `data-kind="model"`, a filled diamond |
 * | effort change | `styles.css:1430-1434` | `data-kind="effort"`, a hollow square |
 * | prompt marker | `styles.css:1436-1441` | `data-kind="input"`, a filled square |
 * | steps title | `styles.css:1508-1512` | 9 px, `0.02em`, no upper case |
 *
 * Dates and counts come from the window's own formatters: `formatTimestamp` reads
 * the payload's offset table (`src/shared/date-format.ts`), and `formatExactCount`
 * groups the digits (`src/shared/number-format.ts:45`). v1.4.0's formatters in
 * `src/ui/format.ts` took an IANA zone name and called `toLocaleString`, which the
 * window's VM does not have.
 */
import type { SessionSnapshot, StepPoint } from "../../../contracts/dashboard.js";
import {
  formatDateOnly,
  formatTimeOnly,
  formatTimestamp,
  type ZoneOffset,
} from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import {
  buildSessionChartGeometry,
  type ChartSize,
  DEFAULT_SESSION_SIZE,
  type SessionChartGeometry,
} from "../../../ui/chart-geometry.js";
import {
  formatElapsed,
  formatModelIdentity,
  formatPercentExact,
  formatTokenCount,
} from "../../../ui/format-no-intl.js";
import { modelAliasPricingSummary } from "../../../ui/model-alias-summary.js";
import {
  formatCacheReuse,
  SESSION_GAP_LABELS,
  type SessionGap,
  type StepTiming,
  sessionGapMetrics,
  stepTimings,
} from "../../../ui/session-gaps.js";
import { focusSessionSnapshot } from "../../../ui/session-scope.js";
import { type ModelTransition, modelTransitions } from "../../../ui/session-timing.js";
import type { ChartDetail, ChartFigure } from "./chart-frame.js";
import {
  AXIS_FONT_FAMILY,
  AXIS_TITLE_TYPE,
  asColor,
  axisFigure,
  gridLine,
  svgDocument,
  svgElement,
  svgNumber,
} from "./svg-chart-surface.js";

/**
 * The Steps title's type: `9px` and `0.02em`, and no `text-transform`
 * (`.qg-chart__axis-title--steps`, `74e8fcfd:src/ui/styles.css:1495-1499`).
 *
 * It is written as its own element rather than through `axisFigure` because the
 * axis figure's size is a fixed attribute: an element cannot carry `font-size`
 * twice, and this title is the one that is not 10 px.
 */
const STEPS_TITLE_TYPE = Object.freeze({
  size: 9,
  tracking: "0.02em",
});

/**
 * The rate line's halo: 1.4.0's `rgb(0 0 0 / 0.6)` shadow, as a stroke's ink.
 *
 * It is a second stroke rather than an SVG filter because the host's decoder makes no
 * promise about filters (`opencode.d.ts:10687`), and a halo that silently disappears
 * is worse than a crisper one.
 */
const RATE_HALO_INK = "#00000099";

/** The size 1.4.0 gave the chart at a desktop width (`chart-geometry.ts:427`). */
export const SESSION_CHART_SIZE: ChartSize = DEFAULT_SESSION_SIZE;

/**
 * The inks the figure draws with, resolved by the caller for the theme in use.
 *
 * An SVG cannot read the window's theme, so the colours arrive as `#RRGGBBAA`
 * strings (`Theme.Resolve`, `opencode.d.ts:10163`). 1.4.0 named them as fixed CSS
 * variables (`src/ui/styles.css:54-57`: blue context, gold rate, turquoise own,
 * orange tree) and the two neutral inks as app tokens; a plugin has no style
 * sheet, so the caller resolves the app's tokens into the same seven roles.
 */
export interface SessionChartPalette {
  /** `--qg-chart-context`: the context area, its line and the left axis' own ink. */
  context: string;
  /** `--qg-chart-own`: the own-cumulative area and its dashed line. */
  own: string;
  /**
   * `--qg-chart-total`: the tree-cumulative area and its dashed line. 1.4.0 set that
   * variable to a fixed orange, `#ff8904` (`74e8fcfd:src/ui/styles.css:57`), which is
   * the ink the note and the figure's name call orange.
   */
  tree: string;
  /** `--qg-chart-rate`: the cache-rate line and its points. */
  rate: string;
  /** `--border-weaker-base`: the plot's grid lines and the right axis' tick marks. */
  grid: string;
  /** `--qg-text-muted`: the right axis' figures, both other titles and the marks. */
  axisText: string;
  /** `--qg-text-secondary`: the transition diamonds, the prompt squares, compaction. */
  markerText: string;
  /** `--qg-surface-raised`: the paper an effort change's hollow square is cut out of. */
  surface: string;
}

/** One step, as the plot presents it: its marks, its slots and its whole reading. */
export interface SessionStepReading {
  key: string;
  /** The 1-based step number, which is also what the axis prints. */
  number: number;
  /** The axis tick under this step, or nothing when the stride skips it. */
  tick: string;
  /** The step's position across the plot, as a share of the plot's own width. */
  xPct: number;
  /**
   * The band whose every point is nearer this step than any other, as shares of
   * the plot's width.
   *
   * v1.4.0 mapped a pointer's x to the nearest step over the whole plot
   * (`chartIndexAt`, `src/ui/chart-inspection.ts:74-85`); a band that stops at the
   * midpoint between two step positions is that same rule, per step, so a hit slot
   * names the step the pointer would have selected.
   */
  slot: { left: number; width: number };
  /** The cache rate over the plot's height, `0`–`100`; `null` when it is unknown. */
  ratePct: number | null;
  /**
   * The step's whole reading in one sentence.
   *
   * It is v1.4.0's own `aria-valuetext` on the inspection slider
   * (`74e8fcfd:src/ui/components/session-chart.tsx:242-268`, `stepText`), which is
   * what a reader hears for a step: the number, when it happened, every series'
   * exact figure, the prompt marker, the rate and the message's own timing.
   */
  ariaLabel: string;
  /** The tooltip's head: `Step N`, and the model when the session used more than one. */
  head: ChartDetail;
  /** A switch recorded at this step, in the head, once the chart shows models. */
  headNote?: string;
  /** Context, both cumulatives, the rate, and this step's own details. */
  series: ChartDetail[];
  /** Late descendant traffic, and the compaction that opens this step. */
  seriesNotes: string[];
  /** When the message was created, completed, how long it took and what it waited. */
  timing: ChartDetail[];
}

/** One legend entry: v1.4.0's swatch or mark, and the words beside it. */
export interface SessionLegendEntry {
  key: string;
  label: string;
  fill: Color;
  /**
   * The mark's shape, as 1.4.0's stylesheet drew it: a filled swatch for a series
   * that is a line of one weight, a dashed rule for the two cumulative curves, and
   * the three marker glyphs (`74e8fcfd:src/ui/styles.css:1808-1851`, `:1444-1463`).
   */
  mark: "swatch" | "dashed" | "diamond" | "hollow-square" | "filled-square";
}

export interface SessionChartModel {
  key: string;
  /**
   * What a rebuild turns on: the payload, the variant, the size, the resolved inks
   * and the traffic the tree line misses.
   *
   * The zone is deliberately absent. No tick in this figure is dated — the axis is
   * the step number — so a zone that changes moves the tooltip's text and the
   * accessible names, which are nodes over the image, and not the drawing. Nothing
   * reads a raster density: the figure is drawn in chart units and the surface
   * scales it (`chartFigureBox`), so a density is not a reason to draw again.
   */
  version: string;
  title: string;
  /** The figure's accessible name, as 1.4.0's `<svg role="img">` carried it. */
  label: string;
  variant: "main" | "focus";
  size: ChartSize;
  palette: SessionChartPalette;
  /** The zone the tooltip's timestamps are dated in. */
  zone: ZoneOffset;
  /** Where every line, point, mark and tick sits: the figure's only input. */
  geometry: SessionChartGeometry;
  /**
   * Whether the chart draws the session-tree series at all.
   *
   * 1.4.0's `showsTree()`: the main variant of a session that has descendants
   * (`74e8fcfd:src/ui/components/session-chart.tsx:105`). The focus variant is one
   * session with no tree, and its tree cumulative equals its own, so without this
   * gate an orange area would be painted under the teal one; 1.4.0 gated the tree
   * area, its line and its lone point on it (`:481`, `:494`, `:509-511`).
   */
  showsTree: boolean;
  /** One reading per plotted step, in the axis' own order. */
  readings: readonly SessionStepReading[];
  /** The model and effort switches, at the step each was first seen. */
  transitions: readonly ModelTransition[];
  /** The step indexes whose message was the user's (or the parent agent's). */
  inputs: readonly number[];
  figures: readonly ChartFigure[];
  /** The aside's own counts: steps (own), steps (tree) and compactions. */
  totals: readonly { key: string; label: string; value: string }[];
  legend: readonly SessionLegendEntry[];
  /** A qualification the plot cannot show. */
  note?: string;
  empty?: string;
}

export interface SessionChartInput {
  snapshot: SessionSnapshot;
  /** The zone the payload dates its steps in: `offsetFromSpans(snapshot.utcOffsets)`. */
  zone: ZoneOffset;
  palette: SessionChartPalette;
  /** `main` is the project's session chart; `focus` is one session's own. */
  variant?: "main" | "focus";
  title?: string;
  /** The chart's own units; defaults to 1.4.0's desktop size. */
  size?: ChartSize;
  /** The model's identity in the tree; a page can name its own. */
  key?: string;
}

/** `1.2M` for an axis, but a small value keeps its own digits. */
function axisToken(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 100) return Number(value.toPrecision(3)).toString();
  return formatTokenCount(value);
}

function valueText(value: number | undefined): string {
  return value === undefined ? "—" : formatExactCount(value);
}

/** Whether the focused session is the project's root, which names its own prompts. */
function isRootOf(snapshot: SessionSnapshot): boolean {
  return (
    snapshot.nodes.find((node) => node.sessionId === snapshot.focusSessionId)?.parentId ===
    undefined
  );
}

function gapFigure(key: string, label: string, gap: SessionGap | null): ChartFigure {
  return {
    key,
    label,
    value: gap === null ? SESSION_GAP_LABELS.unavailable : formatElapsed(gap.idleMs),
    title:
      gap === null
        ? SESSION_GAP_LABELS.gapBasis
        : `${SESSION_GAP_LABELS.gapBasis} (steps ${gap.fromStepIndex + 1} → ${gap.toStepIndex + 1})`,
    ...(gap === null ? {} : { note: formatCacheReuse(gap.cacheReusePct) }),
  };
}

/** The digest's modulus: a prime below `2^31`, so every fold stays an exact integer. */
const DIGEST_MODULUS = 2_147_483_647;

function fold(digest: number, value: number): number {
  const safe = Number.isFinite(value) ? Math.round(value) : 0;
  return (digest * 31 + (safe % DIGEST_MODULUS) + DIGEST_MODULUS) % DIGEST_MODULUS;
}

/**
 * A digest of everything the figure is drawn from, so a frame that changes nothing
 * keeps the image it has.
 *
 * Every number below is read back out of the drawing, not counted: two payloads
 * with the same step count and different measurements draw different lines, and a
 * key that only counted steps would leave a stale figure on screen.
 */
function figureDigest(
  geometry: SessionChartGeometry,
  readings: readonly SessionStepReading[],
  transitions: readonly ModelTransition[],
  inputs: readonly number[],
): number {
  let digest = geometry.stepCount;
  digest = fold(digest, geometry.hasDescendants ? 1 : 0);
  digest = fold(digest, geometry.context.scaleMax);
  digest = fold(digest, geometry.tree.scaleMax);
  for (const [index, reading] of readings.entries()) {
    digest = fold(digest, geometry.contextValues[index] ?? 0);
    digest = fold(digest, geometry.ownCumulativeValues[index] ?? 0);
    digest = fold(digest, geometry.treeCumulativeValues[index] ?? 0);
    digest = fold(digest, reading.ratePct ?? -1);
    digest = fold(digest, reading.tick.length > 0 ? 1 : 0);
  }
  for (const marker of geometry.compaction) {
    digest = fold(digest, marker.stepIndex);
    digest = fold(digest, marker.atMs);
  }
  for (const change of transitions) {
    digest = fold(digest, change.stepIndex);
    digest = fold(digest, change.kind === "model" ? 1 : 2);
  }
  for (const index of inputs) digest = fold(digest, index);
  return digest;
}

/**
 * The session chart's data.
 *
 * Pure: the geometry, the timings, the gaps and the transitions all come from the
 * shared helpers v1.4.0 used, and no clock is read.
 */
export function buildSessionChartModel(input: SessionChartInput): SessionChartModel {
  const variant = input.variant ?? "main";
  const chartSnapshot = variant === "main" ? input.snapshot : focusSessionSnapshot(input.snapshot);
  const size = input.size ?? SESSION_CHART_SIZE;
  const geometry = buildSessionChartGeometry(chartSnapshot, size);
  const plot = geometry.plot;
  const steps = chartSnapshot.steps.filter(
    (step) => step.sessionId === chartSnapshot.focusSessionId,
  );
  const showsTree = variant === "main" && geometry.hasDescendants;
  const timings = stepTimings(steps);
  const transitions = modelTransitions(steps, chartSnapshot.focusSessionId);
  const transitionAt = (index: number): ModelTransition | undefined =>
    transitions.find((entry) => entry.stepIndex === index);
  const gaps = sessionGapMetrics({ ...chartSnapshot, steps });
  const labelIndexes = new Set(geometry.labelIndexes);
  const own = chartSnapshot.ownSummary;
  const tree = chartSnapshot.treeTotals;
  const compactionCount = chartSnapshot.compactionMarkers.filter(
    (marker) => marker.sessionId === chartSnapshot.focusSessionId,
  ).length;
  const inputs = steps.flatMap((step, index) => (step.inputMarker === true ? [index] : []));
  const multiDay = (() => {
    const first = steps[0];
    const last = steps.at(-1);
    if (first === undefined || last === undefined) return false;
    return formatDateOnly(first.atMs, input.zone) !== formatDateOnly(last.atMs, input.zone);
  })();
  const crossesMidnight = (timing: StepTiming): boolean =>
    timing.createdAtMs !== undefined &&
    formatDateOnly(timing.createdAtMs, input.zone) !==
      formatDateOnly(timing.completedAtMs, input.zone);
  const createdText = (timing: StepTiming): string => {
    if (timing.createdAtMs === undefined) return "—";
    return crossesMidnight(timing) || multiDay
      ? formatTimestamp(timing.createdAtMs, input.zone)
      : formatTimeOnly(timing.createdAtMs, input.zone);
  };
  const completedText = (timing: StepTiming): string =>
    crossesMidnight(timing)
      ? formatTimestamp(timing.completedAtMs, input.zone)
      : formatTimeOnly(timing.completedAtMs, input.zone);

  const isMain = variant === "main";
  const contextLabel = isMain ? "Context · Main session" : "Context";
  const ownLabel = isMain ? "Cumulative · Main session" : "Cumulative";
  const rateLabel = isMain ? "Cache Rate · Main session" : "Cache Rate";
  const treeLabel = "Cumulative · Session tree";
  const inputLabel = isMain || isRootOf(chartSnapshot) ? "User prompt" : "Orchestrator message";
  /** Distinct model identities; a single-model chart omits the per-step line. */
  const modelIdentities = (() => {
    const seen = new Set<string>();
    for (const step of steps) {
      if (step.model === undefined) continue;
      seen.add(formatModelIdentity(step.model));
    }
    return [...seen];
  })();
  const showsModel = modelIdentities.length > 1;
  const trailingTree = showsTree
    ? Math.max(0, tree.total - (geometry.treeCumulativeValues.at(-1) ?? 0))
    : 0;
  const stepX = geometry.stepX;
  /** A step's own share of the plot's width, and the band nearer it than any other. */
  const xPctOf = (index: number): number => ((stepX(index) - plot.left) / plot.width) * 100;
  const slotOf = (index: number): { left: number; width: number } => {
    if (geometry.stepCount <= 1) return { left: 0, width: 100 };
    const left = stepX(index - 0.5);
    const right = stepX(index + 0.5);
    return {
      left: ((left - plot.left) / plot.width) * 100,
      width: ((right - left) / plot.width) * 100,
    };
  };

  const readings: SessionStepReading[] = steps.map((step, index) => {
    const timing = timings[index];
    const change = transitionAt(index);
    const rate = geometry.cache.rates[index] ?? null;
    const compactions = geometry.compaction.filter((marker) => marker.stepIndex === index);
    const identity = showsModel && step.model !== undefined ? formatModelIdentity(step.model) : "";

    const series: ChartDetail[] = [
      {
        key: `step-${index}-context`,
        label: contextLabel,
        value: valueText(geometry.contextValues[index]),
        swatch: { fill: asColor(input.palette.context) },
      },
      {
        key: `step-${index}-own`,
        label: ownLabel,
        value: valueText(geometry.ownCumulativeValues[index]),
        swatch: { fill: asColor(input.palette.own) },
      },
    ];
    if (showsTree) {
      series.push({
        key: `step-${index}-tree`,
        label: treeLabel,
        value: valueText(geometry.treeCumulativeValues[index]),
        swatch: { fill: asColor(input.palette.tree) },
      });
    }
    series.push({
      key: `step-${index}-rate`,
      label: rateLabel,
      value: rate === null ? SESSION_GAP_LABELS.unavailable : formatPercentExact(rate),
      swatch: { fill: asColor(input.palette.rate) },
    });
    // A stored 0 with an unknown counter is missing data, not a measured zero.
    if (step.cacheReadUnknown !== true) {
      series.push({
        key: `step-${index}-cache-read`,
        label: SESSION_GAP_LABELS.cacheReadTokens,
        value: formatExactCount(step.stack.cacheRead),
      });
    }
    if (step.inputMarker === true) {
      series.push({
        key: `step-${index}-input`,
        label: "Input",
        value: inputLabel,
        swatch: { fill: asColor(input.palette.markerText) },
      });
    }
    const seriesNotes: string[] = [];
    if (trailingTree > 0 && index === steps.length - 1) {
      series.push({
        key: `step-${index}-tree-total`,
        label: "Session tree total",
        value: formatExactCount(tree.total),
      });
      seriesNotes.push("Descendants ran later; the tree line ends at this step.");
    }
    if (compactions.length > 0) {
      seriesNotes.push(
        `Compaction ${compactions
          .map((marker) =>
            multiDay
              ? formatTimestamp(marker.atMs, input.zone)
              : formatTimeOnly(marker.atMs, input.zone),
          )
          .join(", ")}`,
      );
    }

    const timingRows: ChartDetail[] = [];
    if (timing !== undefined) {
      if (timing.createdAtMs !== undefined) {
        timingRows.push({
          key: `step-${index}-created`,
          label: SESSION_GAP_LABELS.messageCreated,
          value: createdText(timing),
        });
      }
      timingRows.push({
        key: `step-${index}-completed`,
        label: SESSION_GAP_LABELS.messageCompleted,
        value: completedText(timing),
      });
      if (timing.durationMs !== undefined) {
        timingRows.push({
          key: `step-${index}-duration`,
          label: SESSION_GAP_LABELS.messageDuration,
          value: formatElapsed(timing.durationMs),
        });
      }
      if (timing.overlap) {
        timingRows.push({
          key: `step-${index}-overlap`,
          label: SESSION_GAP_LABELS.overlapsPrevious,
          value: timing.overlapMs === undefined ? "Yes" : formatElapsed(timing.overlapMs),
        });
      } else if (timing.idleMs !== undefined) {
        timingRows.push({
          key: `step-${index}-idle`,
          label: SESSION_GAP_LABELS.idleSincePrevious,
          value: formatElapsed(timing.idleMs),
        });
      }
    }

    return {
      key: `step-${index}`,
      number: index + 1,
      tick: labelIndexes.has(index) ? String(index + 1) : "",
      xPct: xPctOf(index),
      slot: slotOf(index),
      ratePct: rate === null ? null : Math.min(100, Math.max(0, rate)),
      ariaLabel: stepText({
        index,
        step,
        zone: input.zone,
        context: geometry.contextValues[index],
        own: geometry.ownCumulativeValues[index],
        tree: geometry.treeCumulativeValues[index],
        rate,
        showsTree,
        ownLabel,
        inputLabel,
        timing,
        change,
      }),
      head: { key: `step-${index}-head`, label: `Step ${index + 1}`, value: identity },
      ...(change === undefined || !showsModel
        ? {}
        : {
            headNote: `${change.kind === "model" ? "Model changed" : "Effort changed"} from ${formatModelIdentity(change.from)} to ${formatModelIdentity(change.to)}`,
          }),
      series,
      seriesNotes,
      timing: timingRows,
    };
  });

  const figures: ChartFigure[] = showsTree
    ? [
        {
          key: "tree-total",
          label: "Tree total tokens",
          value: formatExactCount(tree.total),
          emphasis: "primary",
        },
        {
          key: "own-total",
          label: "This session · own tokens",
          value: formatExactCount(own.total),
        },
      ]
    : [
        {
          key: "own-total",
          label: "Total tokens · this session",
          value: formatExactCount(own.total),
          emphasis: "primary",
        },
      ];
  figures.push(
    gapFigure("gap-idle", SESSION_GAP_LABELS.longestIdleGap, gaps.longestIdle),
    gapFigure("gap-reuse", SESSION_GAP_LABELS.longestHighReuseGap, gaps.longestHighReuse),
  );

  const totals = [
    {
      key: "steps-own",
      label: isMain ? "Steps (own)" : "Steps",
      value: formatExactCount(own.stepCount),
    },
  ];
  if (showsTree) {
    totals.push({
      key: "steps-tree",
      label: "Steps (tree)",
      value: formatExactCount(chartSnapshot.steps.length),
    });
  }
  totals.push({
    key: "compactions",
    label: isMain ? "Compactions (focus session)" : "Compactions",
    value: formatExactCount(compactionCount),
  });

  // 1.4.0's legend carried no press and no emphasis: a plain badge per series, then
  // one per marker kind the chart actually draws
  // (`74e8fcfd:src/ui/components/session-chart.tsx:552-612`).
  const legend: SessionLegendEntry[] = [
    {
      key: "legend-context",
      label: contextLabel,
      fill: asColor(input.palette.context),
      mark: "swatch",
    },
    { key: "legend-own", label: ownLabel, fill: asColor(input.palette.own), mark: "dashed" },
  ];
  if (showsTree) {
    legend.push({
      key: "legend-tree",
      label: treeLabel,
      fill: asColor(input.palette.tree),
      mark: "dashed",
    });
  }
  legend.push({
    key: "legend-rate",
    label: rateLabel,
    fill: asColor(input.palette.rate),
    mark: "swatch",
  });
  if (transitions.some((entry) => entry.kind === "model")) {
    legend.push({
      key: "legend-model",
      label: "Model change",
      fill: asColor(input.palette.markerText),
      mark: "diamond",
    });
  }
  if (transitions.some((entry) => entry.kind === "effort")) {
    legend.push({
      key: "legend-effort",
      label: "Effort change",
      fill: asColor(input.palette.markerText),
      mark: "hollow-square",
    });
  }
  if (inputs.length > 0) {
    legend.push({
      key: "legend-input",
      label: inputLabel,
      fill: asColor(input.palette.markerText),
      mark: "filled-square",
    });
  }

  const title = input.title ?? "Usage by step";
  return {
    key: input.key ?? "session-chart",
    version: [
      size.width,
      size.height,
      size.padding.top,
      size.padding.right,
      size.padding.bottom,
      size.padding.left,
      Object.values(input.palette).join(","),
      variant,
      chartSnapshot.focusSessionId,
      chartSnapshot.steps.length,
      // The name and the note are inside the drawn string, so the total they name is
      // part of the drawing: `figureDigest` folds the plotted values, not this tail.
      trailingTree,
      figureDigest(geometry, readings, transitions, inputs),
    ].join("|"),
    title,
    label: figureLabel(chartSnapshot, variant, geometry, trailingTree),
    variant,
    size,
    palette: input.palette,
    zone: input.zone,
    geometry,
    showsTree,
    readings,
    transitions,
    inputs,
    figures,
    totals,
    legend,
    ...(trailingTree > 0
      ? {
          note: `Descendants added ${formatExactCount(trailingTree)} tokens after the last main session step; the orange Session tree line ends there. Tree total tokens in the summary is the final total.`,
        }
      : {}),
    ...(geometry.stepCount === 0
      ? { empty: `No completed steps in the ${isMain ? "main session" : "session"} yet.` }
      : {}),
  };
}

/**
 * The figure's name, as 1.4.0's `<svg role="img">` carried it
 * (`74e8fcfd:src/ui/components/session-chart.tsx:404-419`).
 *
 * It says which session, what each axis draws, how many steps there are, and — when
 * descendants ran after the last plotted step — that the tree line stops there.
 */
function figureLabel(
  snapshot: SessionSnapshot,
  variant: "main" | "focus",
  geometry: SessionChartGeometry,
  trailingTree: number,
): string {
  const count = geometry.stepCount;
  const series =
    variant === "main" && geometry.hasDescendants
      ? "for this session and its session tree"
      : "for this session";
  const trailing =
    trailingTree > 0
      ? " The orange Session tree line ends at the last step shown; descendants that ran later are counted only in the final tree total in the summary."
      : "";
  return (
    `Step series for ${snapshot.focusSessionId}: ${variant === "main" ? "main-session" : "focus-session"} ` +
    `context on the left axis and cumulative consumption ${series} on the right axis, ` +
    `plus Cache rate from 0 to 100 percent of the plot height, over ${count} completed ` +
    `${count === 1 ? "step" : "steps"}.${trailing}`
  );
}

/**
 * 1.4.0's `stepText`: the whole reading of one step, in one sentence.
 *
 * It is copied sentence for sentence from
 * `74e8fcfd:src/ui/components/session-chart.tsx:242-268`, including its own choices:
 * the context row says `Context` even on the main chart whose legend says
 * `Context · Main session`, and the rate is named `Cache reuse` there, because a
 * slider's value text is read out on its own.
 *
 * Its last sentence is 1.4.0's too: `modelAliasPricingSummary` for a step whose model
 * carried a pricing alias (`:265-266`). That formatter used to live in
 * `src/ui/components/model-alias-pricing.tsx`, which reaches `src/ui/format.ts` — the
 * locale module the window may not load (`tests/psychoscript.format-boundary.test.ts`)
 * — so it moved to `src/ui/model-alias-summary.ts`, which reads no locale and which
 * the dashboard's component module re-exports.
 */
function stepText(input: {
  index: number;
  step: StepPoint;
  zone: ZoneOffset;
  context: number | undefined;
  own: number | undefined;
  tree: number | undefined;
  rate: number | null;
  showsTree: boolean;
  ownLabel: string;
  inputLabel: string;
  timing: StepTiming | undefined;
  change: ModelTransition | undefined;
}): string {
  const parts = [
    `Step ${input.index + 1}`,
    formatTimestamp(input.step.atMs, input.zone),
    input.context === undefined ? "Context —" : `Context ${formatExactCount(input.context)}`,
    `${input.ownLabel} ${formatExactCount(input.own ?? 0)}`,
  ];
  if (input.step.inputMarker === true) parts.push(`Input ${input.inputLabel}`);
  if (input.showsTree) {
    parts.push(`Cumulative · Session tree ${formatExactCount(input.tree ?? 0)}`);
  }
  parts.push(
    `${SESSION_GAP_LABELS.cacheReuse} ${
      input.rate === null ? SESSION_GAP_LABELS.unavailable : formatPercentExact(input.rate)
    }`,
  );
  const timing = input.timing;
  if (timing !== undefined) {
    if (timing.durationMs !== undefined) {
      parts.push(`${SESSION_GAP_LABELS.messageDuration} ${formatElapsed(timing.durationMs)}`);
    }
    if (timing.overlap) parts.push(SESSION_GAP_LABELS.overlapsPrevious);
    else if (timing.idleMs !== undefined) {
      parts.push(`${SESSION_GAP_LABELS.idleSincePrevious} ${formatElapsed(timing.idleMs)}`);
    }
  }
  const change = input.change;
  if (change !== undefined) {
    parts.push(
      `${change.kind === "model" ? "Model changed" : "Effort changed"} from ${formatModelIdentity(change.from)} to ${formatModelIdentity(change.to)}`,
    );
  }
  if (input.step.model?.pricingAlias) {
    parts.push(modelAliasPricingSummary(input.step.model.pricingAlias));
  }
  return parts.join(", ");
}

/**
 * The figure, from the model alone.
 *
 * It is pure: the same model always produces the same string, which is what lets
 * the view hold one image until the payload moves. The crosshair, the inspected
 * step's rate point, the legend and the tooltip are absent by design, because they
 * are nodes over the surface and move on every pointer and key event.
 *
 * The draw order is 1.4.0's own (`74e8fcfd:src/ui/components/session-chart.tsx:420-620`):
 * the axis titles, then the left axis' grid and figures, the right axis' tick marks
 * and figures, the compaction rules, the areas, the lines, the lone points, the
 * rate, the marks, the step numbers and the Steps title. The tree area, the tree
 * line and the tree point are the main variant's alone (`model.showsTree`).
 */
export function renderSessionSvg(model: SessionChartModel): string {
  const { size, geometry, palette } = model;
  const plot = geometry.plot;
  // 1.4.0 drew its `<svg>` only while there was a step to plot
  // (`74e8fcfd:src/ui/components/session-chart.tsx:396-404`); with none, the empty
  // sentence takes the plot's place and this document holds no element at all.
  if (model.readings.length === 0) return svgDocument({ size, label: model.label, parts: [] });
  const parts: string[] = [];
  // 1.4.0 dropped the repeated word from both headings when the plot was too narrow
  // for the pair, and kept the full wording in the figure's accessible name.
  const compact = plot.width < 210;
  const series = {
    context: palette.context,
    own: palette.own,
    tree: palette.tree,
  };
  /**
   * Whether this variant draws a series' mark at all.
   *
   * The tree series is the main variant's, and only when the session has
   * descendants: 1.4.0 wrapped its area, line and lone point in
   * `<Show when={showsTree() && …}>` (`74e8fcfd:src/ui/components/session-chart.tsx:481`,
   * `:494`, `:509-511`). A focus chart's tree cumulative equals its own, so the
   * ungated marks would be a second area in the tree's ink under the own one.
   */
  const draws = (key: keyof typeof series): boolean => key !== "tree" || model.showsTree;

  parts.push(
    axisFigure({
      part: "axis-title",
      axis: "context",
      x: plot.left,
      y: plot.top - 12,
      anchor: "start",
      fill: palette.context,
      content: compact ? "Context" : "Context tokens",
      extra: AXIS_TITLE_TYPE,
    }),
    axisFigure({
      part: "axis-title",
      axis: "cumulative",
      x: plot.right,
      y: plot.top - 12,
      anchor: "end",
      fill: palette.axisText,
      content: compact ? "Cumulative" : "Cumulative tokens",
      extra: AXIS_TITLE_TYPE,
    }),
  );

  /**
   * The right axis' tick mark: four units of the grid's ink pointing away from the
   * plot, as `.qg-chart__tick-mark` drew it (`74e8fcfd:src/ui/styles.css:1508-1511`).
   */
  const tickMark = (from: number, y: number): string =>
    svgElement("line", [
      ["data-part", "tick-mark"],
      ["x1", svgNumber(from)],
      ["x2", svgNumber(from + 4)],
      ["y1", svgNumber(y)],
      ["y2", svgNumber(y)],
      ["stroke", palette.grid],
      ["stroke-width", 1],
    ]);

  /** One tick's figure: the left axis' inside the plot, the right axis' outside it. */
  const tickFigure = (axis: "context" | "cumulative", at: number, y: number, value: number) =>
    axisFigure({
      part: "axis",
      axis,
      x: at,
      y: y + 3,
      anchor: axis === "context" ? "end" : "start",
      fill: axis === "context" ? palette.context : palette.axisText,
      content: axisToken(value),
    });

  for (const tick of geometry.context.ticks) {
    parts.push(
      gridLine({ x1: plot.left, x2: plot.right, y1: tick.y, y2: tick.y, ink: palette.grid }),
      tickFigure("context", plot.left - 8, tick.y, tick.value),
    );
  }

  for (const tick of geometry.cumulativeTicks) {
    parts.push(
      tickMark(plot.right, tick.y),
      tickFigure("cumulative", plot.right + 8, tick.y, tick.value),
    );
  }

  for (const marker of geometry.compaction) {
    parts.push(
      svgElement("line", [
        ["data-part", "marker"],
        ["x1", svgNumber(marker.x)],
        ["x2", svgNumber(marker.x)],
        ["y1", svgNumber(plot.top)],
        ["y2", svgNumber(plot.bottom)],
        ["stroke", palette.axisText],
        ["stroke-width", 1],
        ["stroke-dasharray", "3 3"],
      ]),
    );
  }

  const areas: readonly (readonly [keyof typeof series, string, number])[] = [
    ["tree", geometry.tree.areaPath, 0.1],
    ["own", geometry.own.areaPath, 0.07],
    ["context", geometry.context.areaPath, 0.14],
  ];
  for (const [key, path, opacity] of areas) {
    if (!draws(key) || path.length === 0) continue;
    parts.push(
      svgElement("path", [
        ["data-part", "area"],
        ["data-series", key],
        ["d", path],
        ["fill", series[key]],
        ["fill-opacity", opacity],
        ["stroke", "none"],
      ]),
    );
  }

  const lines: readonly (readonly [keyof typeof series, string, "none" | "6 3"])[] = [
    ["tree", geometry.tree.linePath, "6 3"],
    ["own", geometry.own.linePath, "6 3"],
    ["context", geometry.context.linePath, "none"],
  ];
  for (const [key, path, dash] of lines) {
    if (!draws(key) || path.length === 0) continue;
    parts.push(
      svgElement("path", [
        ["data-part", "line"],
        ["data-series", key],
        ["d", path],
        ["fill", "none"],
        ["stroke", series[key]],
        ["stroke-width", 1],
        ["stroke-linecap", "round"],
        ["stroke-linejoin", "round"],
        ["stroke-dasharray", dash === "none" ? undefined : dash],
      ]),
    );
  }

  // A series that measured exactly one step has no line to read, so 1.4.0 drew the
  // point it is made of, at each series' own radius.
  const lonePoints: readonly (readonly [keyof typeof series, number])[] = [
    ["tree", 4.5],
    ["context", 3.5],
    ["own", 2.5],
  ];
  for (const [key, radius] of lonePoints) {
    if (!draws(key)) continue;
    const points = geometry[key].points;
    if (points.length !== 1) continue;
    const only = points[0]!;
    parts.push(
      svgElement("circle", [
        ["data-part", "point"],
        ["data-series", key],
        ["cx", svgNumber(only.x)],
        ["cy", svgNumber(only.y)],
        ["r", radius],
        ["fill", series[key]],
      ]),
    );
  }

  for (const path of geometry.cache.paths) {
    // 1.4.0 gave this line a dark halo so the gold reads where it crosses the filled
    // series: `filter: drop-shadow(0 0 1px rgb(0 0 0 / 0.6))`
    // (`74e8fcfd:src/ui/styles.css:1413-1418`). The host's SVG decoder promises
    // nothing about `<filter>` -- `Images.FromSvg` says only "An SVG image"
    // (`opencode.d.ts:10687`) -- so the shadow is a second stroke under the line,
    // 1 point wider on each side, in the shadow's own ink and alpha.
    parts.push(
      svgElement("path", [
        ["data-part", "rate-line-halo"],
        ["d", path],
        ["fill", "none"],
        ["stroke", RATE_HALO_INK],
        ["stroke-width", 3.5],
        ["stroke-linecap", "round"],
        ["stroke-linejoin", "round"],
      ]),
      svgElement("path", [
        ["data-part", "rate-line"],
        ["d", path],
        ["fill", "none"],
        ["stroke", palette.rate],
        ["stroke-width", 1.5],
        ["stroke-linecap", "round"],
        ["stroke-linejoin", "round"],
      ]),
    );
  }
  for (const point of geometry.cache.singles) {
    parts.push(
      svgElement("circle", [
        ["data-part", "rate-point"],
        ["cx", svgNumber(point.x)],
        ["cy", svgNumber(point.y)],
        ["r", 2.5],
        ["fill", palette.rate],
      ]),
    );
  }

  for (const change of model.transitions) {
    const x = svgNumber(geometry.stepX(change.stepIndex));
    const top = svgNumber(plot.top + 1);
    parts.push(
      change.kind === "model"
        ? svgElement("path", [
            ["data-part", "transition"],
            ["data-kind", "model"],
            ["d", `M ${x} ${top} l 4 4 l -4 4 l -4 -4 Z`],
            ["fill", palette.markerText],
            ["stroke", "none"],
          ])
        : svgElement("path", [
            ["data-part", "transition"],
            ["data-kind", "effort"],
            ["d", `M ${svgNumber(geometry.stepX(change.stepIndex) - 3.5)} ${top} h 7 v 7 h -7 Z`],
            ["fill", palette.surface],
            ["stroke", palette.markerText],
            ["stroke-width", 1.25],
          ]),
    );
  }

  // The prompt markers sit one row below the switches, so a step that carries both
  // shows both (`74e8fcfd:src/ui/components/session-chart.tsx:592-604`).
  for (const index of model.inputs) {
    parts.push(
      svgElement("path", [
        ["data-part", "transition"],
        ["data-kind", "input"],
        [
          "d",
          `M ${svgNumber(geometry.stepX(index) - 3.5)} ${svgNumber(plot.top + 10)} h 7 v 7 h -7 Z`,
        ],
        ["fill", palette.markerText],
        ["stroke", "none"],
      ]),
    );
  }

  for (const reading of model.readings) {
    if (reading.tick.length === 0) continue;
    parts.push(
      axisFigure({
        part: "axis",
        axis: "steps",
        x: geometry.stepX(reading.number - 1),
        y: geometry.axisLabelY,
        anchor: "middle",
        fill: palette.axisText,
        content: reading.tick,
      }),
    );
  }

  // The one axis title that is not 10 px: `axisFigure` sets a size, and an element
  // cannot carry `font-size` twice, so the Steps title is written out here.
  parts.push(
    svgElement(
      "text",
      [
        ["data-part", "axis-title"],
        ["data-axis", "steps"],
        ["x", svgNumber(plot.left)],
        ["y", svgNumber(geometry.viewHeight - 4)],
        ["text-anchor", "start"],
        ["font-size", STEPS_TITLE_TYPE.size],
        ["font-family", AXIS_FONT_FAMILY],
        ["style", "font-variant-numeric: tabular-nums"],
        ["fill", palette.axisText],
        ["font-weight", 550],
        ["letter-spacing", STEPS_TITLE_TYPE.tracking],
      ],
      "Steps",
    ),
  );

  return svgDocument({ size, label: model.label, parts });
}
