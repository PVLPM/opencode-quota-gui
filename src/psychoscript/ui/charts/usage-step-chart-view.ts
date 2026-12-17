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
 * (`opencode.d.ts:10699`), which is why the release follows the swap and not the
 * other way round.
 */
import { formatClock, formatDay, type ZoneOffset } from "../../../shared/date-format.js";
import type {
  UsageDisplayMode,
  UsageStepGeometry,
  UsageTimeStep,
} from "../../../ui/usage-step-geometry.js";
import { usageTimeStepLengthText } from "../../../ui/usage-time-step-ladder.js";
import { HINT, LABEL, NOTE, VALUE_LINE } from "../design.js";
import {
  buildUsageStepChart,
  type UsageStepChart,
  type UsageStepChartInput,
} from "./usage-step-chart.js";
import { usageStepNoun } from "./zoned-usage-steps.js";

const ui: UiLibrary = require("@opencode/ui");

/** The out-of-flow layer the crosshair sits in: the surface's own box, as a layer. */
const OVERLAY: UiBoxProps = Object.freeze<UiBoxProps>({
  pin: { left: 0, top: 0, right: 0, bottom: 0 },
});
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

export interface UsageStepChartView {
  /**
   * Draws the figure, its crosshair and the readout for one payload.
   *
   * The image is built only when the payload, the palette, the size or the mode
   * moved; every other call is a node tree over the image already decoded.
   */
  render(input: UsageStepChartInput & { version?: string }): UiNode;
  /** Frees the image the view holds. */
  dispose(): void;
  /** The step being inspected, for a test or a caller that needs to know. */
  inspected(): number | undefined;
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
  if (geometry.stepKind === "reading") {
    if (step.endMs <= step.startMs) return start;
    return `${start}–${formatClock(step.endMs, offsetAt)}`;
  }
  if (geometry.stepKind === "session") {
    return `${usageStepNoun("session", geometry.timeStepMs)}${separator}${start}–${formatClock(step.endMs, offsetAt)}`;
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
 * `−16%` of the allowance, or `+16%` when the plot is read as used: the direction
 * follows the display mode, because one burn raises Used and lowers Remaining.
 */
function changeText(burnPercentPoints: number | null, mode: UsageDisplayMode): string | undefined {
  if (burnPercentPoints === null || !Number.isFinite(burnPercentPoints)) return undefined;
  const tenths = Math.round(burnPercentPoints * 10) / 10;
  if (tenths === 0) return "0%";
  return mode === "used" ? `+${tenths}%` : `−${tenths}%`;
}

/** The step's own state, when it is not simply observed (`usage-window-chart.tsx:81-97`). */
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
 * A digest of everything the figure is drawn from, so a frame that changes nothing
 * keeps the image it has.
 *
 * The points are folded in by value, not by count: a replaced reading moves the
 * line, and a version that only counted them would leave a stale figure on screen.
 * A caller may add its own `version` for what this cannot see — the theme the
 * palette was resolved from, or a zone table the payload replaced.
 */
export function chartVersion(input: UsageStepChartInput & { version?: string }): string {
  const window = input.window;
  let reading = 0;
  for (const point of window.points) {
    reading =
      (reading * 31 + point.endMs + Math.round(point.remainingPercent * 1000)) % 2_147_483_647;
  }
  const size = input.size;
  return [
    input.version ?? "",
    window.rowId,
    window.label,
    window.axis.startMs,
    window.axis.endMs,
    window.points.length,
    window.links.length,
    window.intervals.length,
    (window.conflicts ?? []).length,
    reading,
    input.accountLabel,
    input.mode,
    input.range,
    input.nowMs,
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
  let built: { version: string; chart: UsageStepChart } | undefined;
  let image: ImageId | null = null;
  let active: number | undefined;

  const chartOf = (input: UsageStepChartInput): UsageStepChart => {
    const version = chartVersion(input);
    if (built?.version === version) return built.chart;
    const chart = buildUsageStepChart(input);
    const previous = image;
    // The figure is only decoded once it is known to be drawable: a window with no
    // reading draws an empty stage, which needs no image at all.
    image = chart.empty ? null : options.images.FromSvg(chart.svg);
    built = { version, chart };
    // The frame that draws the new image is the first one that no longer draws the
    // old one, so the old one is freed here and not before.
    if (previous !== null && previous !== image) options.images.Release(previous);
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
    return ui.box(OVERLAY, [
      ui.row(CROSSHAIR_ROW, [ui.box({ w: `${share}%` }), ui.box(CROSSHAIR)]),
    ]);
  };

  const readout = (
    chart: UsageStepChart,
    step: UsageTimeStep,
    offsetAt: ZoneOffset,
    mode: UsageDisplayMode,
  ): UiNode => {
    const change = changeText(step.burnPercentPoints, mode);
    const state = stateText(step);
    return ui.row(READOUT, [
      ui.text(stepTimeText(step, chart.geometry, offsetAt), LABEL),
      ui.text(percentText(step.remainingPercent, mode), VALUE_LINE),
      change === undefined ? null : ui.text(change, HINT),
      state === undefined ? null : ui.text(state, NOTE),
    ]);
  };

  return {
    render(input) {
      const chart = chartOf(input);
      const steps = chart.geometry.timeSteps;
      const step = active === undefined ? undefined : steps[active];
      const valueText =
        step === undefined
          ? chart.label
          : `${stepTimeText(step, chart.geometry, input.offsetAt, "long")}, ${percentText(
              step.remainingPercent,
              input.mode,
            )}`;
      const surface = ui.surface({
        key: "usage-step-chart",
        ...(image === null ? {} : { image }),
        w: "full",
        h: chart.size.height,
        // 1.4.0's figure kept its own aspect ratio as the layout narrowed
        // (`styles.css:1269-1271`: `width: 100%; height: auto`), so the curve,
        // the dots and the axis figures scaled together. `fill` would stretch
        // all three; `contain` is the proportional fit a surface offers.
        fit: "contain",
        focusable: true,
        label: valueText,
        onPointerMove: (event: SurfacePointerEvent) => pointerAt(chart, event),
        onKeyDown: (event: SurfaceKeyEvent) => keyAt(chart, event),
      });
      return ui.box({ key: "usage-step-chart-frame", w: "full", gap: 2 }, [
        ui.box(
          {
            key: "usage-step-chart-plot",
            w: "full",
            h: chart.size.height,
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
            : readout(chart, step, input.offsetAt, input.mode),
      ]);
    },
    dispose() {
      if (image !== null) options.images.Release(image);
      image = null;
      built = undefined;
      active = undefined;
    },
    inspected() {
      return active;
    },
  };
}
