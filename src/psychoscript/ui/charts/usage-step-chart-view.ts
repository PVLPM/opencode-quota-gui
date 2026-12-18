/**
 * The Usage window's step chart as a host surface, with its crosshair.
 *
 * v1.4.0 drew the figure as live DOM (`74e8fcfd:src/ui/components/usage-window-chart.tsx:434-540`)
 * and moved a crosshair inside it on every pointer move, because a renderer could.
 * The host draws no lines: `UiLibrary` has no path or circle node (its member list
 * is `opencode.d.ts:11446-11610`), so the figure is one image — `Images.FromSvg`
 * (`opencode.d.ts:10687`), decoded off the UI thread — shown in an interactive
 * surface (`ui.surface`, `opencode.d.ts:1973-2106`). An image costs a decode, so
 * the figure is built once per payload and kept: a pointer move changes the
 * crosshair and the readout, never the image.
 *
 * The crosshair is a node over the surface instead of a stroke in it: the surface
 * is drawn at the layout's width, so the inspected step's chart-unit position is a
 * percentage of that width, and a spacer of that share inside an out-of-flow row
 * puts the line where the step is. `SurfacePointerEvent.nx` is already the
 * normalized position inside the fitted image (`opencode.d.ts:1883-1914`), so no
 * measurement is taken and no geometry is rebuilt.
 *
 * The image is fitted, never stretched: v1.4.0's figure kept its own aspect ratio
 * as the layout narrowed (`74e8fcfd:src/ui/styles.css:1269-1271`: `width: 100%;
 * height: auto`), so `contain` is what a surface has to apply. Up to the plot's own
 * width that fills the surface exactly, which is what the crosshair's share
 * assumes; a caller that draws at its layout's width (`UsageStepChartInput.size`)
 * keeps it exact at every width.
 *
 * Keys are the ones the dashboard's slider answered
 * (`74e8fcfd:src/ui/chart-inspection.ts:55-71`): left and right, up and down, walk
 * the steps and clamp at both ends, Home and End take the ends, and a key that
 * function did not answer changes nothing — it had no Escape either. A surface only
 * receives them while it holds focus, so `focusable` is set although `onKeyDown`
 * also turns it on (`opencode.d.ts:2066-2072`).
 *
 * The image is released when a new one replaces it, and the replacement is created
 * first: the host draws what the render returns, so the frame that swaps images
 * still has one to draw. `Images.Release` frees an image "once nothing draws it"
 * (`opencode.d.ts:10700-10701`), which is why the release follows the swap and not the
 * other way round.
 */
import type { UtcOffsetSpan } from "../../../contracts/dashboard.js";
import type {
  UsageActivityIntervalTotals,
  UsageActivityWindowTotals,
  UsageWindowSeries,
} from "../../../contracts/usage.js";
import { formatClock, formatDay, type ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import { plotRect } from "../../../ui/plot-rect.js";
import { mergeUsageIntervalActivity } from "../../../ui/usage-chart-activity.js";
import {
  activityCostText,
  activityIntervalTokens,
  activityModelLines,
  activityTokenTotal,
  observedChangeText,
  type UsageActivityCardState,
  usageActivityStateText,
} from "../../../ui/usage-model-no-intl.js";
import { usageRunwayProjection } from "../../../ui/usage-runway.js";
import type {
  UsageDisplayMode,
  UsageStepAxis,
  UsageStepGeometry,
  UsageTimeStep,
} from "../../../ui/usage-step-geometry.js";
import { usageTimeStepLengthText } from "../../../ui/usage-time-step-ladder.js";
import { HINT, LABEL, NOTE, VALUE_LINE } from "../design.js";
import {
  CHART_OVERLAY,
  chartFigureBox,
  createSvgChartImages,
  FIGURE_SURFACE,
  offsetSpansFingerprint,
  zoneFingerprint,
} from "./svg-chart-surface.js";
import {
  buildUsageStepChart,
  USAGE_STEP_CHART_SIZE,
  type UsageStepChart,
  type UsageStepChartInput,
  usageStepDrawnInstants,
} from "./usage-step-chart.js";
import {
  type UsageWindowStepRule,
  usageStepNoun,
  usageWindowStepRule,
} from "./zoned-usage-steps.js";

const ui: UiLibrary = require("@opencode/ui");

/** The row the crosshair divides: a share of the width, then the line. */
const CROSSHAIR_ROW: UiBoxProps = Object.freeze<UiBoxProps>({ w: "full", h: "full" });
/**
 * The crosshair itself: one point wide, 1.4.0's own ink at its own 0.45
 * (`74e8fcfd:src/ui/styles.css:4047-4051`).
 */
const CROSSHAIR: UiBoxProps = Object.freeze<UiBoxProps>({
  w: 1,
  h: "full",
  fill: "text-base",
  opacity: 0.45,
});
/** The readout: the step's time, then its numbers, in one line. */
const READOUT: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 12, align: "center", wrap: true });

/** The keys the dashboard's slider answered (`chart-inspection.ts:55-68`), all of them. */
const STEP_FORWARD = new Set(["ArrowRight", "ArrowDown"]);
const STEP_BACK = new Set(["ArrowLeft", "ArrowUp"]);

export interface UsageStepChartViewOptions {
  /** The host's image cache, from `ctx.GetService("Images")`. */
  readonly images: ImagesService;
  /** Asks the host to draw again: the surface's own redraw. */
  readonly fire: () => void;
}

/**
 * What one frame hands the view: the figure's own inputs, and the two things a
 * version key can only get from the caller.
 */
export interface UsageStepChartViewInput extends UsageStepChartInput {
  /** The caller's own digest of what the payload cannot see: the resolved theme, say. */
  version?: string;
  /**
   * The payload's own offset table, when it has one.
   *
   * `offsetAt` is the same answer as a function, and a function is what the ticks
   * read; but the table is the zone's exact source, so it keys a rebuild by the
   * offsets themselves rather than by a walk that has to find them.
   */
  utcOffsets?: readonly UtcOffsetSpan[];
  /**
   * The same server's other table: the quota answer's, which dates the reset
   * instants its rows carry.
   *
   * It is what the caller composed `offsetAt` from past the usage axis, where a
   * runway projection can land (`../usage-cards.ts`, `offsetFromSpansBeyond`), so
   * its entries are part of what the figure is drawn from. The caller passes it
   * only for a window whose runway projection extends the axis past
   * `window.axis.endMs`: no other window reads an instant the usage table cannot
   * date, and a table keyed for every window would re-decode every figure on each
   * quota poll.
   */
  beyondUtcOffsets?: readonly UtcOffsetSpan[];
  /**
   * This card's recorded activity for this window, when the enrichment answered.
   *
   * It never changes the figure: the image is built from the history alone. It
   * changes the readout the inspected step draws, which v1.4.0's tooltip read
   * from the same payload (`74e8fcfd:src/ui/components/usage-window-chart.tsx:320-337`,
   * `:662-701`).
   */
  activityWindow?: UsageActivityWindowTotals;
  /**
   * The state of that enrichment for this card: a step with no matched interval
   * names it when the read failed, was never recorded, or is still loading
   * (`74e8fcfd:src/ui/components/usage-window-chart.tsx:345-350`).
   */
  activityState?: UsageActivityCardState;
}

export interface UsageStepChartView {
  /**
   * Draws the figure, its crosshair and the readout for one payload.
   *
   * Every call recomputes the payload's digest (`chartVersion`), because the
   * panel memo includes the interaction generation and a pointer move renders
   * this view. The image itself is built only when that digest moved; every other
   * call is a node tree over the image already decoded.
   */
  render(input: UsageStepChartViewInput): UiNode;
  /** Frees the image the view holds. */
  dispose(): void;
  /** The step being inspected, for a test or a caller that needs to know. */
  inspected(): number | undefined;
}

/**
 * `29 Mar 22:00–30 Mar 03:00`: the end day is printed only when it differs from
 * the start's, exactly as v1.4.0's `usageClockSpanText` printed it
 * (`src/ui/usage-step-grid.ts:356-363`). A reading that ends where it starts is
 * not a bucket of time, so it prints its instant alone.
 */
function clockSpanText(step: UsageTimeStep, offsetAt: ZoneOffset): string {
  const startDay = formatDay(step.startMs, offsetAt);
  const start = `${startDay} ${formatClock(step.startMs, offsetAt)}`;
  if (step.endMs <= step.startMs) return start;
  const endDay = formatDay(step.endMs, offsetAt);
  const prefix = startDay === endDay ? "" : `${endDay} `;
  return `${start}–${prefix}${formatClock(step.endMs, offsetAt)}`;
}

/** One step's own line: `5h session · 29 Mar 00:00–05:00`, `Week · 29 Mar–4 Apr`. */
function stepTimeText(
  step: UsageTimeStep,
  geometry: UsageStepGeometry,
  offsetAt: ZoneOffset,
  style: "short" | "long" = "short",
): string {
  const separator = style === "long" ? ", " : " · ";
  const start = `${formatDay(step.startMs, offsetAt)} ${formatClock(step.startMs, offsetAt)}`;
  if (geometry.stepKind === "reading") return clockSpanText(step, offsetAt);
  if (geometry.stepKind === "session") {
    return `${usageStepNoun("session", geometry.timeStepMs)}${separator}${clockSpanText(step, offsetAt)}`;
  }
  if (geometry.stepKind === "week") return `Week${separator}${weekDaysText(step, offsetAt)}`;
  if (geometry.stepKind === "month") return `Month${separator}${monthText(step.startMs, offsetAt)}`;
  return `${start}${separator}${usageTimeStepLengthText(geometry.timeStepMs, style)}`;
}

/** `29 Mar–4 Apr`, or `29 Mar–4 Apr` with the month kept when the week crosses one. */
function weekDaysText(step: UsageTimeStep, offsetAt: ZoneOffset): string {
  const first = formatDay(step.startMs, offsetAt);
  const last = formatDay(Math.max(step.startMs, step.endMs - 1), offsetAt);
  const firstDay = first.slice(0, first.indexOf(" "));
  const sameMonth = first.slice(first.indexOf(" ")) === last.slice(last.indexOf(" "));
  return sameMonth ? `${firstDay}–${last}` : `${first}–${last}`;
}

/** `Mar 2026`: the month a month step stands for, in the payload's zone. */
function monthText(ms: number, offsetAt: ZoneOffset): string {
  const day = formatDay(ms, offsetAt);
  const month = day.slice(day.indexOf(" ") + 1);
  const year = new Date(ms + offsetAt(ms) * 1000).getUTCFullYear();
  return `${month} ${year}`;
}

/** `Remaining 42.00%`, the figure 1.4.0's tooltip printed for the step. */
function percentText(remainingPercent: number, mode: UsageDisplayMode): string {
  const shown = mode === "used" ? 100 - remainingPercent : remainingPercent;
  return `${mode === "used" ? "Used" : "Remaining"} ${shown.toFixed(2)}%`;
}

/**
 * The change one inspected step draws, when it measured a loss.
 *
 * `observedChangeText` is 1.4.0's own formatter
 * (`src/ui/usage-model-no-intl.ts:56-64`), and it is called only for a positive
 * burn, which is the row's own condition
 * (`74e8fcfd:src/ui/components/usage-window-chart.tsx:651-657`): a zero or an
 * incomparable step reports no change at all.
 */
function changeText(burnPercentPoints: number | null, mode: UsageDisplayMode): string | undefined {
  if (burnPercentPoints === null || !(burnPercentPoints > 0)) return undefined;
  return observedChangeText(burnPercentPoints, mode);
}

/** The step's own state, when it is not simply observed (`usage-window-chart.tsx:75-88`). */
function stateText(step: UsageTimeStep): string | undefined {
  if (step.kind === "observed") return undefined;
  if (step.kind === "unobserved") return "Monitoring gap";
  switch (step.boundary) {
    case "reset":
      return step.boundaryAtMs === undefined ? "Reset time unknown" : "Reset";
    case "replenished":
      return "Replenished";
    case "identity-change":
      return "Identity change";
    default:
      return "Uncertain boundary";
  }
}

/**
 * The step's recorded totals, summed from the intervals that close in it.
 *
 * Entries are matched by the plotted interval's own own bounds first, because
 * the chart and the enrichment are two reads generated moments apart — a list
 * that shifted between them proves nothing about what this step recorded
 * (`74e8fcfd:src/ui/components/usage-window-chart.tsx:320-334`).
 */
function stepActivity(
  input: UsageStepChartViewInput,
  step: UsageTimeStep,
  index: number,
): UsageActivityIntervalTotals | undefined {
  const activityWindow = input.activityWindow;
  if (activityWindow === undefined) return undefined;
  const entries: UsageActivityIntervalTotals[] = [];
  for (const ordinal of step.intervalIndexes) {
    const totals = activityWindow.intervals.find((entry) => entry.index === ordinal);
    if (totals === undefined) continue;
    const plotted = input.window.intervals[ordinal];
    if (plotted === undefined) continue;
    if (plotted.startMs !== totals.startMs || plotted.endMs !== totals.endMs) continue;
    entries.push(totals);
  }
  return mergeUsageIntervalActivity({ entries, span: step, index });
}

/**
 * What a step with no matched totals says, in 1.4.0's order of reasons
 * (`74e8fcfd:src/ui/components/usage-window-chart.tsx:345-350`).
 *
 * A state of the read is named; a payload that lists no totals for this window
 * (its row has no verified billing link) says nothing; a payload whose
 * intervals do not match this chart's own is never "no activity", because the
 * mismatch proves nothing about the step.
 */
function stepActivityNote(input: UsageStepChartViewInput): string | undefined {
  const state = input.activityState;
  if (state !== undefined && state !== "recorded") return usageActivityStateText(state);
  const activityWindow = input.activityWindow;
  if (activityWindow === undefined || activityWindow.intervals.length === 0) return undefined;
  return usageActivityStateText("unavailable");
}

/** Whether a matched totals recorded anything at all (`:336-337`). */
function stepHasActivity(totals: UsageActivityIntervalTotals): boolean {
  return totals.stepCount > 0 || activityTokenTotal(totals.tokens, totals.unidentifiedTokens) > 0;
}

/**
 * The recorded figures one inspected step adds to the readout: tokens, cost and
 * the per-model lines 1.4.0's tooltip printed (`:662-701`). Recorded quantities
 * only — no share of the observed change is named or implied (D7.2).
 */
function activityNodes(totals: UsageActivityIntervalTotals): UiNode[] {
  if (!stepHasActivity(totals)) return [ui.text("No recorded activity", NOTE, { key: "none" })];
  const lines = activityModelLines(totals);
  return [
    ui.text("Recorded tokens", NOTE, { key: "tokens-label" }),
    ui.text(activityIntervalTokens(totals), HINT, {
      key: "tokens",
      help: formatExactCount(activityTokenTotal(totals.tokens, totals.unidentifiedTokens)),
    }),
    ui.text("API equivalent", NOTE, { key: "cost-label" }),
    ui.text(activityCostText(totals.tokens, totals.incomplete), HINT, { key: "cost" }),
    ...lines.models.map((line, index) => ui.text(line, HINT, { key: `model-${index}` })),
    ...(lines.more === undefined ? [] : [ui.text(lines.more, NOTE, { key: "more" })]),
    ...(lines.unidentified === undefined
      ? []
      : [ui.text(lines.unidentified, NOTE, { key: "unidentified" })]),
    ...(lines.upperBound === undefined
      ? []
      : [ui.text(lines.upperBound, NOTE, { key: "upper-bound" })]),
  ];
}

/**
 * What the surface answers for the step on screen: v1.4.0's `aria-valuetext`
 * (`74e8fcfd:src/ui/components/usage-window-chart.tsx:372-390`), sentence for
 * sentence.
 *
 * The window's own label leads, because a tab of eight plots is read without the
 * card's heading; the step follows read out long, where `·` would not be
 * punctuation a reader hears; then the figure the step reports, the observed
 * change of the allowance when one was measured — a zero or an incomparable step
 * has none — and the step's state, `Observed` when it is simply observed. With
 * nothing inspected the name says that, rather than naming a figure nobody asked
 * about.
 */
function ariaValueText(
  step: UsageTimeStep | undefined,
  geometry: UsageStepGeometry,
  windowLabel: string,
  offsetAt: ZoneOffset,
  mode: UsageDisplayMode,
): string {
  if (step === undefined) return "No usage measurements in this range";
  const parts = [
    windowLabel,
    stepTimeText(step, geometry, offsetAt, "long"),
    percentText(step.remainingPercent, mode),
  ];
  const burn = step.burnPercentPoints;
  const change = changeText(burn, mode);
  if (change !== undefined) {
    parts.push(`observed change ${change} of the allowance`);
  }
  parts.push(stateText(step) ?? "Observed");
  return parts.join(", ");
}

/**
 * The epoch boundaries one sibling window's series give the grid, folded in.
 *
 * `buildUsageChartGrid` reads exactly these fields to place a session or week step:
 * each point's `startMs`, the reset instant the last reading of an epoch carries
 * (`resetAtMs`), and each link's `kind`/`atMs`, which is where the next epoch opens.
 * Nothing else in the series can move a boundary, so nothing else belongs in the key.
 *
 * Every link is folded, at its own index and not only when it is a boundary: the
 * grid reads the link *before* a reading (`src/ui/usage-step-grid.ts:161`), so a
 * boundary moved to another index at the same instant opens its epoch over a
 * different reading and draws a different figure. A key that collected the boundary
 * instants alone would fold that move away and leave the old figure on screen.
 */
function epochDigest(series: Pick<UsageWindowSeries, "points" | "links"> | undefined): string {
  if (series === undefined) return "";
  let reading = 0;
  for (const point of series.points) {
    reading = (reading * 31 + point.startMs + (point.resetAtMs ?? 0)) % 2_147_483_647;
  }
  for (const link of series.links) {
    // Only a boundary link opens an epoch, and only it carries the instant
    // (`UsageLink`, `src/contracts/usage.ts:103-106`) — but a link that is not one
    // still decides that the reading after it is not a boundary, so its kind is part
    // of the key at its position.
    reading = (reading * 31 + (link.kind === "boundary" ? 1 : 2)) % 2_147_483_647;
    if (link.kind !== "boundary") continue;
    reading = (reading * 31 + (link.atMs ?? 0)) % 2_147_483_647;
  }
  return `${series.points.length}:${series.links.length}:${reading}`;
}

/**
 * The second table's contribution to the figure's key: the zone the composed seam
 * answers at every instant the figure draws past the usage axis.
 *
 * Past `splitMs` the caller's seam is `offsetFromSpansBeyond`: the usage table's
 * clamp until the quota table's opening, and the quota table from that instant on.
 * Which side of the hand-over an instant falls on is exactly what can change its
 * date — two quota tables that open at different instants with the same offset
 * still date a drawn tick differently — so the key is the composed offset at the
 * drawn instants themselves, not the second table's entries or its opening.
 *
 * The instants are the figure's own: `usageStepDrawnInstants` returns the three
 * axis ticks and the boundaries of the step grid the plot is drawn on, which is
 * what the builder reads too. An instant at or below `splitMs` is the usage
 * table's business, already keyed above, and a second table that opens past the
 * drawn end dates none of them. The table's opening entry is the payload's build
 * margin — the quota poll minus two days — which moves on every poll while no
 * drawn instant changes side of it, so keying that instant instead of the drawn
 * instants would re-decode every figure on every poll.
 */
function beyondFingerprint(input: {
  beyond: readonly UtcOffsetSpan[];
  axis: UsageStepAxis;
  splitMs: number;
  offsetAt: ZoneOffset;
  plotWidth: number;
  rule: UsageWindowStepRule;
  sessions?: Pick<UsageWindowSeries, "points" | "links">;
  weeks?: Pick<UsageWindowSeries, "points" | "links">;
}): string {
  const first = input.beyond[0];
  if (first === undefined || input.axis.endMs <= input.splitMs || first.fromMs > input.axis.endMs) {
    return "";
  }
  return usageStepDrawnInstants({
    axis: input.axis,
    plotWidth: input.plotWidth,
    offsetAt: input.offsetAt,
    rule: input.rule,
    ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
    ...(input.weeks === undefined ? {} : { weeks: input.weeks }),
  })
    .filter((ms) => ms > input.splitMs)
    .map((ms) => `${ms}@${input.offsetAt(ms)}`)
    .join("|");
}

/**
 * A digest of everything the figure is drawn from, so a frame that changes nothing
 * keeps the image it has.
 *
 * The points are folded in by value, not by count: a replaced reading moves the
 * line, and a version that only counted them would leave a stale figure on screen.
 * The zone and the window's typed metric belong here for the same reason — the
 * zone dates every tick and every grid boundary, and the metric decides how the
 * plot is stepped (`usageWindowStepRule`) — and neither is visible in the payload's
 * row id or label. A caller may add its own `version` for what this cannot see: the
 * theme the palette was resolved from.
 *
 * The zone is keyed by its own steps over the axis: the payload's table when the
 * caller passes it (`utcOffsets`), which is exact by construction, and otherwise
 * the walk in `zoneFingerprint`, which finds every change instead of sampling one.
 * A caller that composed the zone from a second payload's table past the usage
 * axis (`beyondUtcOffsets`) contributes the composed seam's answer at every
 * instant the figure dates or steps on past that axis — the axis ticks and the
 * step grid's boundaries, taken from the functions the builder draws with. That
 * is what a hand-over between the two tables can change: a quota table that opens
 * where a drawn instant reads it dates that instant, and one that moves only its
 * build margin changes nothing the figure shows.
 */
export function chartVersion(input: UsageStepChartViewInput): string {
  const window = input.window;
  let reading = 0;
  for (const point of window.points) {
    reading =
      (reading * 31 + point.endMs + Math.round(point.remainingPercent * 1000)) % 2_147_483_647;
  }
  const size = input.size;
  const spans = input.utcOffsets;
  const beyond = input.beyondUtcOffsets;
  const projection = usageRunwayProjection({
    last: window.points.at(-1),
    hint: input.runway,
    axis: window.axis,
    range: input.range,
    nowMs: input.nowMs,
  });
  // The axis the figure actually draws: a Current range extends it to the
  // runway's end, which is the only span past the usage axis a second table can
  // date.
  const drawnEndMs =
    projection !== undefined && projection.endMs > window.axis.endMs
      ? projection.endMs
      : window.axis.endMs;
  return [
    input.version ?? "",
    window.rowId,
    window.label,
    window.axis.startMs,
    window.axis.endMs,
    spans === undefined
      ? zoneFingerprint(input.offsetAt, window.axis)
      : offsetSpansFingerprint(spans, window.axis),
    beyond === undefined
      ? ""
      : beyondFingerprint({
          beyond,
          axis: { startMs: window.axis.startMs, endMs: drawnEndMs },
          splitMs: window.axis.endMs,
          offsetAt: input.offsetAt,
          plotWidth: plotRect(size ?? USAGE_STEP_CHART_SIZE).width,
          rule: usageWindowStepRule(window),
          ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
          ...(input.weeks === undefined ? {} : { weeks: input.weeks }),
        }),
    window.metric === undefined ? "" : JSON.stringify(window.metric),
    window.points.length,
    window.links.length,
    window.intervals.length,
    (window.conflicts ?? []).length,
    reading,
    input.accountLabel,
    input.mode,
    input.range,
    input.nowMs,
    // The grid's own boundaries: a five-hour or weekly window's recorded epochs decide
    // where a session or week step opens and closes (`src/ui/usage-step-grid.ts:226-260`,
    // `:295-336`), and a payload that moved only them drew a different figure.
    epochDigest(input.sessions),
    epochDigest(input.weeks),
    size === undefined ? "" : `${size.width}x${size.height}`,
    Object.values(input.palette).join(","),
    input.runway === undefined
      ? ""
      : `${input.runway.kind}:${input.runway.kind === "lasts_past_reset" ? input.runway.resetAtMs : input.runway.projectedAtMs}`,
  ].join("|");
}

/**
 * One chart's lifetime: the figure it holds, the image it was decoded into, and the
 * step the pointer or the keyboard is inspecting.
 */
export function createUsageStepChartView(options: UsageStepChartViewOptions): UsageStepChartView {
  const images = createSvgChartImages(options.images);
  let built: { version: string; chart: UsageStepChart } | undefined;
  let shown: ImageId | null = null;
  let active: number | undefined;

  const chartOf = (input: UsageStepChartViewInput): UsageStepChart => {
    const version = chartVersion(input);
    // A frame keeps the figure it has only once that figure can be drawn: an empty
    // window needs no image at all, and a decoded one is on screen. A refused
    // decode — `Images.FromSvg` answers `null` (`opencode.d.ts:10687`) — is
    // neither, and the cache does not remember it either, so the next frame asks
    // again.
    if (built?.version === version && (built.chart.empty || images.holds(version))) {
      return built.chart;
    }
    const chart = buildUsageStepChart(input);
    // The figure is only decoded once it is known to be drawable: a window with no
    // reading draws an empty stage, which needs no image at all.
    shown = images.image(version, () => (chart.empty ? null : chart.svg));
    // The frame that draws the new image is the first one that no longer draws the
    // old one, so the old one is freed here and not before.
    images.retain([version]);
    built = { version, chart };
    if (chart.geometry.timeSteps.length === 0) active = undefined;
    else if (active !== undefined) active = Math.min(active, chart.geometry.timeSteps.length - 1);
    return chart;
  };

  const inspect = (index: number | undefined): void => {
    if (active === index) return;
    active = index;
    options.fire();
  };

  /**
   * The dashboard's own navigation, on the current step or the first one when
   * nothing is inspected yet: `Math.min(count - 1, current + 1)` and back.
   */
  const keyAt = (chart: UsageStepChart, event: SurfaceKeyEvent): void => {
    const count = chart.geometry.timeSteps.length;
    if (count <= 0) return;
    const current = active ?? 0;
    if (STEP_FORWARD.has(event.key)) {
      inspect(Math.min(count - 1, current + 1));
      return;
    }
    if (STEP_BACK.has(event.key)) {
      inspect(Math.max(0, current - 1));
      return;
    }
    if (event.key === "Home") inspect(0);
    else if (event.key === "End") inspect(count - 1);
  };

  const pointerAt = (chart: UsageStepChart, event: SurfacePointerEvent): void => {
    if (!event.inside) return;
    inspect(chart.geometry.stepAtX(event.nx * chart.size.width));
  };

  /** The crosshair: a share of the width, then the line, inside an overlay layer. */
  const crosshair = (chart: UsageStepChart, step: UsageTimeStep): UiNode => {
    const x = chart.geometry.xForMs(step.anchorMs);
    const share = Math.max(0, Math.min(100, (x / chart.size.width) * 100));
    return ui.box(CHART_OVERLAY, [
      ui.row(CROSSHAIR_ROW, [ui.box({ w: `${share}%` }), ui.box(CROSSHAIR)]),
    ]);
  };

  const readout = (
    chart: UsageStepChart,
    step: UsageTimeStep,
    index: number,
    input: UsageStepChartViewInput,
  ): UiNode => {
    const change = changeText(step.burnPercentPoints, input.mode);
    const state = stateText(step);
    const totals = stepActivity(input, step, index);
    const note = totals === undefined ? stepActivityNote(input) : undefined;
    return ui.row(READOUT, [
      ui.text(stepTimeText(step, chart.geometry, input.offsetAt), LABEL),
      ui.text(percentText(step.remainingPercent, input.mode), VALUE_LINE),
      change === undefined ? null : ui.text("Change of allowance", NOTE),
      change === undefined ? null : ui.text(change, HINT),
      ...(totals === undefined ? [] : activityNodes(totals)),
      note === undefined ? null : ui.text(note, NOTE),
      state === undefined ? null : ui.text(state, NOTE),
    ]);
  };

  return {
    render(input) {
      const chart = chartOf(input);
      const steps = chart.geometry.timeSteps;
      const step = active === undefined ? undefined : steps[active];
      const surface = ui.surface({
        key: "usage-step-chart",
        ...(shown === null ? {} : { image: shown }),
        ...FIGURE_SURFACE,
        focusable: true,
        label: ariaValueText(step, chart.geometry, input.window.label, input.offsetAt, input.mode),
        onPointerMove: (event: SurfacePointerEvent) => pointerAt(chart, event),
        onKeyDown: (event: SurfaceKeyEvent) => keyAt(chart, event),
      });
      return ui.box({ key: "usage-step-chart-frame", w: "full", gap: 2 }, [
        ui.box(
          {
            key: "usage-step-chart-plot",
            // The box is the figure's own shape (`chartFigureBox`), so the
            // proportional fit has no spare space to centre the drawing in and a
            // share of the box is a share of the drawing: the crosshair sits on
            // the point it names at every width the panel takes, not only up to
            // the plot's own 900 units.
            ...chartFigureBox(chart.size),
            // A surface reports presses, moves, scrolls and keys, never the
            // pointer's departure (`opencode.d.ts:1973-2104`), so the box
            // around it carries the hover (`opencode.d.ts:939-940`) and clears
            // the step the way 1.4.0's `onPointerLeave` did
            // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:629`). Only
            // the departure clears: the keyboard's own inspection survives the
            // pointer passing over the figure.
            onHover: (event: UiEvent) => {
              if (event.entered === false) inspect(undefined);
            },
          },
          [surface, step === undefined ? null : crosshair(chart, step)],
        ),
        chart.empty
          ? ui.text("No history in this range.", NOTE)
          : step === undefined
            ? null
            : readout(chart, step, active as number, input),
      ]);
    },
    dispose() {
      images.dispose();
      shown = null;
      built = undefined;
      active = undefined;
    },
    inspected() {
      return active;
    },
  };
}
