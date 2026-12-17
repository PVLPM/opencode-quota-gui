/**
 * The session chart: one session's steps as per-series tracks of sized boxes.
 *
 * v1.4.0 drew one shared chart (`74e8fcfd:src/ui/components/session-chart.tsx`).
 * The main variant plotted the orchestrator's own steps with four series: context
 * on a left axis, own cumulative and tree cumulative on one shared right axis,
 * and the token-weighted cache rate on a fixed 0–100% scale, plus compaction
 * markers, model/effort transitions and prompt markers. The focus variant is one
 * session's individual chart, with no descendants at all
 * (`74e8fcfd:src/ui/views/session.tsx:135-140`, `focusSessionSnapshot`). Its summary carried the tree
 * total, the own total and the two observed gap metrics, and its aside carried
 * the step counts and the compaction count.
 *
 * The derivation is reused whole: `buildSessionChartGeometry` builds the four
 * series, the ticks, the label stride, the compaction positions and the cache
 * rates (`src/ui/chart-geometry.ts:644`), `stepTimings` and `sessionGapMetrics`
 * own the observed idle/reuse gaps (`src/ui/session-gaps.ts:132`, `:186`), and
 * `modelTransitions` owns the recorded switches (`src/ui/session-timing.ts:18`).
 *
 * What changes is only the ink: `UiLibrary` has no line, path, circle or marker
 * node (`opencode.d.ts:11446-11610`), so each series becomes its own track — a row
 * of boxes whose heights are shares of that series' own axis
 * (`opencode.d.ts:355`) — and a marker becomes a small box in the marker row at
 * its step. Each step's tooltip is the host's own `ui.tooltip`
 * (`opencode.d.ts:11548`), carrying the lines 1.4.0's `<output>` carried.
 */
import type { SessionSnapshot, StepPoint } from "../../../contracts/dashboard.js";
import {
  formatDateOnly,
  formatTimeOnly,
  formatTimestamp,
  type ZoneOffset,
} from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import { buildSessionChartGeometry, DEFAULT_SESSION_SIZE } from "../../../ui/chart-geometry.js";
import {
  formatElapsed,
  formatModelIdentity,
  formatPercentExact,
  formatTokenCount,
} from "../../../ui/format-no-intl.js";
import {
  formatCacheReuse,
  SESSION_GAP_LABELS,
  type SessionGap,
  type StepTiming,
  sessionGapMetrics,
  stepTimings,
} from "../../../ui/session-gaps.js";
import { focusSessionSnapshot } from "../../../ui/session-scope.js";
import { modelTransitions } from "../../../ui/session-timing.js";
import { HINT, SECTION } from "../design.js";
import {
  type ChartDetail,
  type ChartFigure,
  type ChartLegendItem,
  chartFrame,
  percentSize,
  type StripCell,
  sharePercent,
  TICK_TEXT,
  tooltipNode,
} from "./chart-frame.js";

const ui: UiLibrary = require("@opencode/ui");

/** A track's height: one series' plot, a quarter of a shared 260-unit chart. */
const TRACK_HEIGHT = 52;
/** The marker row above the tracks: small enough to read as an annotation. */
const MARKER_HEIGHT = 10;
const TRACK_ROW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, align: "end" });
const TRACK_LABEL: UiTextProps = Object.freeze<UiTextProps>({
  size: 9,
  color: "text-weak",
  w: 132,
  truncate: true,
  noWrap: true,
});
const TRACK_SCALE: UiTextProps = Object.freeze<UiTextProps>({
  size: 9,
  color: "text-weaker",
  w: 48,
  noWrap: true,
  textAlign: "end",
});
const TRACK: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 0, align: "end" });
const CELL: UiBoxProps = Object.freeze<UiBoxProps>({
  grow: 1,
  h: TRACK_HEIGHT,
  justify: "end",
  gap: 0,
  minW: 0,
});
const MARKER_ROW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 0,
  h: MARKER_HEIGHT,
  align: "end",
});

/** The four series' ink: one categorical token each, in v1.4.0's own order. */
const CONTEXT_INK: Color = "avatar-blue";
const OWN_INK: Color = "avatar-orange";
const TREE_INK: Color = "avatar-cyan";
const RATE_INK: Color = "avatar-green";
/** A marker's ink: a compaction, and each recorded switch. */
const COMPACTION_INK: Color = "status-warning";
const MODEL_INK: Color = "avatar-purple";
const EFFORT_INK: Color = "avatar-yellow";
const INPUT_INK: Color = "surface-4";

/** One cell of a track: a bar at this step's own value, or a gap. */
export interface SessionTrackCell extends StripCell {
  /** The step this cell belongs to, `0`-based. */
  stepIndex: number;
}

/** One series' track: its cells, its own axis ceiling and its printed scale. */
export interface SessionTrack {
  key: "context" | "own" | "tree" | "rate";
  label: string;
  fill: Color;
  /** The track's own ceiling as v1.4.0's axis printed it. */
  scaleText: string;
  cells: SessionTrackCell[];
}

/** One step's tooltip: its head and the lines 1.4.0's `<output>` carried. */
export interface SessionStep {
  key: string;
  /** The axis tick, when the stride labels this step. */
  label: string;
  /** The bar's accessible name: everything the tooltip says, in one sentence. */
  ariaLabel: string;
  head: ChartDetail;
  details: ChartDetail[];
}

/** One step's markers, in the annotation row above the tracks. */
export interface SessionMarkerCell {
  key: string;
  marks: { key: string; fill: Color; label: string }[];
}

export interface SessionChartModel {
  key: string;
  title: string;
  variant: "main" | "focus";
  figures: ChartFigure[];
  /** The aside's own counts: steps (own), steps (tree) and compactions. */
  totals: { key: string; label: string; value: string }[];
  legend: ChartLegendItem[];
  tracks: SessionTrack[];
  /** One cell per step: the markers that sit at it. */
  markers: SessionMarkerCell[];
  steps: SessionStep[];
  /**
   * A qualification the plot cannot show.
   *
   * There is no axis caption: `stepLabelIndexes` always keeps the final step's
   * tick (`src/ui/chart-geometry.ts:214-250`), so v1.4.0's `axisRangeCaption`
   * could never produce one for a step axis.
   */
  note?: string;
  empty?: string;
}

export interface SessionChartInput {
  snapshot: SessionSnapshot;
  /** The zone the payload dates its steps in: `offsetFromSpans(snapshot.utcOffsets)`. */
  zone: ZoneOffset;
  /** `main` is the project's session chart; `focus` is one session's own. */
  variant?: "main" | "focus";
  title?: string;
}

/** `1.2M` for an axis, but a small value keeps its own digits. */
function axisToken(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 100) return Number(value.toPrecision(3)).toString();
  return formatTokenCount(value);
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

/**
 * The session chart's data.
 *
 * Pure: the geometry, the timings, the gaps and the transitions all come from
 * the shared helpers v1.4.0 used, and no clock is read.
 */
export function buildSessionChartModel(input: SessionChartInput): SessionChartModel {
  const variant = input.variant ?? "main";
  const chartSnapshot = variant === "main" ? input.snapshot : focusSessionSnapshot(input.snapshot);
  const geometry = buildSessionChartGeometry(chartSnapshot, DEFAULT_SESSION_SIZE);
  const steps = chartSnapshot.steps.filter(
    (step) => step.sessionId === chartSnapshot.focusSessionId,
  );
  const showsTree = variant === "main" && geometry.hasDescendants;
  const timings = stepTimings(steps);
  const transitions = modelTransitions(steps, chartSnapshot.focusSessionId);
  const transitionAt = (index: number) => transitions.find((entry) => entry.stepIndex === index);
  const gaps = sessionGapMetrics({ ...chartSnapshot, steps });
  const labelIndexes = new Set(geometry.labelIndexes);
  const own = chartSnapshot.ownSummary;
  const tree = chartSnapshot.treeTotals;
  const compactionCount = chartSnapshot.compactionMarkers.filter(
    (marker) => marker.sessionId === chartSnapshot.focusSessionId,
  ).length;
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

  const isMain = (): boolean => variant === "main";
  const contextLabel = isMain() ? "Context · Main session" : "Context";
  const ownLabel = isMain() ? "Cumulative · Main session" : "Cumulative";
  const rateLabel = isMain() ? "Cache Rate · Main session" : "Cache Rate";
  const treeLabel = "Cumulative · Session tree";
  const inputLabel = isMain() || isRoot(chartSnapshot) ? "User prompt" : "Orchestrator message";

  const contextMax = geometry.context.scaleMax;
  const cumulativeMax = geometry.tree.scaleMax;

  /** One series' track: a bar per step at that step's share of `max`. */
  const track = (
    key: SessionTrack["key"],
    label: string,
    fill: Color,
    max: number,
    scaleText: string,
    valueAt: (index: number) => number | null,
  ): SessionTrack => ({
    key,
    label,
    fill,
    scaleText,
    cells: steps.map((step, index) => {
      const value = valueAt(index);
      return {
        key: `step-${index}-${key}`,
        stepIndex: index,
        fill,
        label:
          value === null
            ? `${label}, step ${index + 1}: ${SESSION_GAP_LABELS.unavailable}`
            : `${label}, step ${index + 1}: ${formatExactCount(value)}`,
        ...(value === null ? {} : { heightPct: sharePercent(value, max) }),
      };
    }),
  });

  const tracks: SessionTrack[] = [
    track("context", contextLabel, CONTEXT_INK, contextMax, axisToken(contextMax), (index) => {
      const value = geometry.contextValues[index];
      return value === undefined ? null : value;
    }),
    track("own", ownLabel, OWN_INK, cumulativeMax, axisToken(cumulativeMax), (index) => {
      const value = geometry.ownCumulativeValues[index];
      return value === undefined ? null : value;
    }),
  ];
  if (showsTree) {
    tracks.push(
      track("tree", treeLabel, TREE_INK, cumulativeMax, axisToken(cumulativeMax), (index) => {
        const value = geometry.treeCumulativeValues[index];
        return value === undefined ? null : value;
      }),
    );
  }
  tracks.push(
    track("rate", rateLabel, RATE_INK, 100, "100%", (index) => geometry.cache.rates[index] ?? null),
  );

  const markerCells: SessionMarkerCell[] = steps.map((step, index) => {
    const marks: SessionMarkerCell["marks"] = [];
    const compactions = geometry.compaction.filter((marker) => marker.stepIndex === index);
    if (compactions.length > 0) {
      marks.push({
        key: `mark-${index}-compaction`,
        fill: COMPACTION_INK,
        label: `Compaction at ${formatTimeOnly(compactions[0]!.atMs, input.zone)}`,
      });
    }
    const change = transitionAt(index);
    if (change !== undefined) {
      marks.push({
        key: `mark-${index}-${change.kind}`,
        fill: change.kind === "model" ? MODEL_INK : EFFORT_INK,
        label:
          change.kind === "model"
            ? `Model changed from ${formatModelIdentity(change.from)} to ${formatModelIdentity(change.to)}`
            : `Effort changed from ${formatModelIdentity(change.from)} to ${formatModelIdentity(change.to)}`,
      });
    }
    if (step.inputMarker === true) {
      marks.push({ key: `mark-${index}-input`, fill: INPUT_INK, label: inputLabel });
    }
    return { key: `markers-${index}`, marks };
  });

  const stepNodes: SessionStep[] = steps.map((step, index) => {
    const timing = timings[index];
    const change = transitionAt(index);
    const details: ChartDetail[] = [
      detail(`step-${index}-context`, contextLabel, valueText(geometry.contextValues[index])),
      detail(`step-${index}-own`, ownLabel, valueText(geometry.ownCumulativeValues[index])),
    ];
    if (showsTree) {
      details.push(
        detail(`step-${index}-tree`, treeLabel, valueText(geometry.treeCumulativeValues[index])),
      );
    }
    const rate = geometry.cache.rates[index] ?? null;
    details.push(
      detail(
        `step-${index}-rate`,
        rateLabel,
        rate === null ? SESSION_GAP_LABELS.unavailable : formatPercentExact(rate),
      ),
    );
    if (step.cacheReadUnknown !== true) {
      details.push(
        detail(
          `step-${index}-cache-read`,
          SESSION_GAP_LABELS.cacheReadTokens,
          formatExactCount(step.stack.cacheRead),
        ),
      );
    }
    if (step.inputMarker === true) {
      details.push(detail(`step-${index}-input`, "Input", inputLabel));
    }
    if (change !== undefined) {
      details.push(
        detail(
          `step-${index}-change`,
          change.kind === "model" ? "Model changed" : "Effort changed",
          `${formatModelIdentity(change.from)} → ${formatModelIdentity(change.to)}`,
        ),
      );
    }
    if (timing !== undefined) {
      if (timing.createdAtMs !== undefined) {
        details.push(
          detail(`step-${index}-created`, SESSION_GAP_LABELS.messageCreated, createdText(timing)),
        );
      }
      details.push(
        detail(
          `step-${index}-completed`,
          SESSION_GAP_LABELS.messageCompleted,
          completedText(timing),
        ),
      );
      if (timing.durationMs !== undefined) {
        details.push(
          detail(
            `step-${index}-duration`,
            SESSION_GAP_LABELS.messageDuration,
            formatElapsed(timing.durationMs),
          ),
        );
      }
      if (timing.overlap) {
        details.push(
          detail(
            `step-${index}-overlap`,
            SESSION_GAP_LABELS.overlapsPrevious,
            timing.overlapMs === undefined ? "Yes" : formatElapsed(timing.overlapMs),
          ),
        );
      } else if (timing.idleMs !== undefined) {
        details.push(
          detail(
            `step-${index}-idle`,
            SESSION_GAP_LABELS.idleSincePrevious,
            formatElapsed(timing.idleMs),
          ),
        );
      }
    }
    return {
      key: `step-${index}`,
      label: labelIndexes.has(index) ? String(index + 1) : "",
      ariaLabel: ariaLabelOf(index, step, details),
      head: {
        key: `step-${index}-head`,
        label: `Step ${index + 1}`,
        value: formatTimestamp(step.atMs, input.zone),
      },
      details,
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
      label: isMain() ? "Steps (own)" : "Steps",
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
    label: isMain() ? "Compactions (focus session)" : "Compactions",
    value: formatExactCount(compactionCount),
  });

  const legend: ChartLegendItem[] = tracks.map((entry) => ({
    key: `legend-${entry.key}`,
    label: entry.label,
    fill: entry.fill,
  }));
  if (markerCells.some((cell) => cell.marks.some((mark) => mark.key.endsWith("-compaction")))) {
    legend.push({
      key: "legend-compaction",
      label: "Compaction",
      fill: COMPACTION_INK,
    });
  }
  if (transitions.some((entry) => entry.kind === "model")) {
    legend.push({ key: "legend-model", label: "Model change", fill: MODEL_INK });
  }
  if (transitions.some((entry) => entry.kind === "effort")) {
    legend.push({ key: "legend-effort", label: "Effort change", fill: EFFORT_INK });
  }
  if (steps.some((step) => step.inputMarker === true)) {
    legend.push({ key: "legend-input", label: inputLabel, fill: INPUT_INK });
  }

  const trailingTree = showsTree
    ? Math.max(0, tree.total - (geometry.treeCumulativeValues.at(-1) ?? 0))
    : 0;

  return {
    key: "session-chart",
    title: input.title ?? "Usage by step",
    variant,
    figures,
    totals,
    legend,
    tracks,
    markers: markerCells,
    steps: stepNodes,
    ...(trailingTree > 0
      ? {
          note: `Descendants added ${formatExactCount(trailingTree)} tokens after the last main session step; the Session tree track ends there, and the tree total in the summary is the final total.`,
        }
      : {}),
    ...(geometry.stepCount === 0
      ? {
          empty: `No completed steps in the ${variant === "main" ? "main session" : "session"} yet.`,
        }
      : {}),
  };
}

function detail(key: string, label: string, value: string): ChartDetail {
  return { key, label, value };
}

function valueText(value: number | undefined): string {
  return value === undefined ? "—" : formatExactCount(value);
}

/** Whether the focused session is the project's root, which names its own prompts. */
function isRoot(snapshot: SessionSnapshot): boolean {
  return (
    snapshot.nodes.find((node) => node.sessionId === snapshot.focusSessionId)?.parentId ===
    undefined
  );
}

/** The bar's one-sentence name: the step number and every tooltip line. */
function ariaLabelOf(index: number, step: StepPoint, details: readonly ChartDetail[]): string {
  return [
    `Step ${index + 1}`,
    ...details.map((entry) => `${entry.label} ${entry.value}`),
    step.inputMarker === true ? "input marker" : "",
  ]
    .filter((part) => part.length > 0)
    .join(", ");
}

/** The step axis under the tracks: one cell per step, labelled by the stride. */
function stepTicks(model: SessionChartModel): UiNode {
  return ui.row({ ...TRACK_ROW, gap: 6 }, { key: `${model.key}-step-ticks` }, [
    ui.box({ w: 132, key: "axis-gutter" }),
    ui.row(
      { gap: 0, cols: Math.max(1, model.steps.length) },
      { key: "step-numbers", role: "group" },
      model.steps.map((step) => ui.text(step.label, TICK_TEXT, { key: `tick-${step.key}` })),
    ),
    ui.box({ w: 48, key: "axis-gutter-end" }),
  ]);
}

/** One track's cells: a labelled box per step, with the primary series' tooltips. */
function trackRow(track: SessionTrack, model: SessionChartModel): UiNode {
  const cells = track.cells.map((cell) => {
    const column = ui.col({ ...CELL, key: cell.key }, { role: "img", label: cell.label }, [
      cell.heightPct === undefined
        ? null
        : ui.box({
            key: `${cell.key}-bar`,
            w: percentSize(72),
            h: percentSize(cell.heightPct),
            radius: 1,
            fill: cell.fill,
          }),
    ]);
    // The cumulative series is the plot's primary one: it carries the step's
    // whole tooltip, which is where v1.4.0's one `<output>` lived.
    if (track.key !== "own") return column;
    const step = model.steps[cell.stepIndex];
    if (step === undefined) return column;
    return tooltipNode(`tip-${cell.key}`, column, step.head, step.details);
  });
  return ui.row(TRACK_ROW, { key: `track-${track.key}` }, [
    ui.text(track.label, TRACK_LABEL, { key: "label" }),
    ui.row(
      { ...TRACK, h: TRACK_HEIGHT, cols: Math.max(1, track.cells.length) },
      { key: `track-${track.key}-cells`, role: "group" },
      cells,
    ),
    ui.text(track.scaleText, TRACK_SCALE, { key: "scale" }),
  ]);
}

/** The marker row: one cell per step, and a small box per marker that sits there. */
function markerRow(model: SessionChartModel): UiNode {
  return ui.row({ ...TRACK_ROW, gap: 6 }, { key: "markers" }, [
    ui.text("Markers", TRACK_LABEL, { key: "label" }),
    ui.row(
      { ...MARKER_ROW, cols: Math.max(1, model.markers.length) },
      { key: "marker-cells", role: "group" },
      model.markers.map((cell) =>
        ui.row(
          { ...MARKER_ROW, key: cell.key, grow: 1, gap: 1 },
          cell.marks.map((mark) =>
            ui.box(
              { key: mark.key, w: 5, h: 5, radius: 1, fill: mark.fill },
              { role: "img", label: mark.label },
              [],
            ),
          ),
        ),
      ),
    ),
    ui.box({ w: 48, key: "marker-spacer" }),
  ]);
}

/** The aside's counts, one line each, under the plot where the column once sat. */
function totalsRow(model: SessionChartModel): UiNode {
  return ui.row(
    { gap: 14, align: "center", wrap: true },
    { key: `${model.key}-totals`, role: "group" },
    model.totals.map((entry) =>
      ui.row({ gap: 4, align: "center", key: entry.key }, [
        ui.text(entry.label, HINT, { key: "label" }),
        ui.text(
          entry.value,
          { size: 12, tabular: true, color: "text-strong", noWrap: true },
          {
            key: "value",
          },
        ),
      ]),
    ),
  );
}

/**
 * The session chart: the marker row, the tracks, the step axis, then the frame.
 *
 * The tracks keep v1.4.0's series order — context, own cumulative, the tree
 * cumulative when the session has descendants, then the cache rate — so the
 * legend, the tooltip and the plot all read the same way.
 */
export function renderSessionChart(model: SessionChartModel): UiNode {
  const hasMarkers = model.markers.some((cell) => cell.marks.length > 0);
  const body = ui.col(SECTION, { key: `${model.key}-body` }, [
    hasMarkers ? markerRow(model) : null,
    ...model.tracks.map((track) => trackRow(track, model)),
    stepTicks(model),
    totalsRow(model),
  ]);
  return chartFrame({
    key: model.key,
    title: model.title,
    figures: model.figures,
    legend: model.legend,
    body,
    ...(model.note === undefined ? {} : { note: model.note }),
    ...(model.empty === undefined ? {} : { empty: model.empty }),
  });
}
