import { type Accessor, createSignal } from "solid-js";

/**
 * Shared chart inspection state.
 *
 * Pointer inspection wins while the pointer is over the plot; keyboard focus
 * survives pointer exit until the element really blurs. Focus a click leaves
 * behind is not keyboard focus (`isPointerFocus`). There are no timers, so
 * a pointer move or an arrow key updates the tooltip and crosshair on the same
 * tick.
 */
export interface ChartInspection {
  active: Accessor<number | undefined>;
  inspectPointer: (index: number | undefined) => void;
  /** Pass the focus event so that focus from a click is ignored. */
  inspectFocus: (index: number | undefined, event?: FocusEvent) => void;
  clearPointer: () => void;
  clearFocus: () => void;
}

export function createChartInspection(): ChartInspection {
  const [pointerIndex, setPointerIndex] = createSignal<number | undefined>();
  const [focusIndex, setFocusIndex] = createSignal<number | undefined>();
  return {
    active: () => pointerIndex() ?? focusIndex(),
    inspectPointer: setPointerIndex,
    inspectFocus: (index, event) => {
      if (event === undefined || !isPointerFocus(event)) setFocusIndex(index);
    },
    clearPointer: () => setPointerIndex(undefined),
    clearFocus: () => setFocusIndex(undefined),
  };
}

/**
 * True when a click, not the keyboard, focused the chart. Such focus must not
 * hold the tooltip open after the pointer has left the plot.
 */
export function isPointerFocus(event: FocusEvent): boolean {
  const target = event.currentTarget as HTMLElement | null;
  return target?.matches?.(":focus-visible") === false;
}

export interface ChartIndexInput {
  /** Pixel position in the chart's coordinate space. */
  x: number;
  left: number;
  width: number;
  count: number;
}

/** The inspection surface's box, or `undefined` before layout. */
function surfaceRect(event: PointerEvent): DOMRect | undefined {
  const rect = (event.currentTarget as HTMLElement | null)?.getBoundingClientRect();
  return rect !== undefined && rect.width > 0 ? rect : undefined;
}

/**
 * The plot-local x for a pointer event over the inspection surface, or
 * `undefined` before layout. Shared so every chart maps the pointer the same
 * way.
 */
export function pointerPlotX(
  event: PointerEvent,
  plot: { left: number; width: number },
): number | undefined {
  const rect = surfaceRect(event);
  if (rect === undefined) return undefined;
  return plot.left + ((event.clientX - rect.left) / rect.width) * plot.width;
}

/**
 * How many plot units one CSS pixel spans over the inspection surface, or
 * `undefined` before layout. A hit area stated in pixels converts through this,
 * so it stays the same physical size however the plot is scaled.
 */
export function pointerPlotUnitsPerPixel(
  event: PointerEvent,
  plot: { width: number },
): number | undefined {
  const rect = surfaceRect(event);
  if (rect === undefined) return undefined;
  return plot.width / rect.width;
}

/** Arrow/Home/End step navigation shared by the keyboard-inspectable charts. */
export function nextInspectionIndex(
  event: KeyboardEvent,
  count: number,
  current: number,
): number | undefined {
  if (count <= 0) return undefined;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    return Math.min(count - 1, current + 1);
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    return Math.max(0, current - 1);
  }
  if (event.key === "Home") return 0;
  if (event.key === "End") return count - 1;
  return undefined;
}

/**
 * Maps a chart-local x coordinate to the nearest rendered step. Session is the
 * only chart with point marks; Usage selects a bucket directly from its button.
 */
export function chartIndexAt(input: ChartIndexInput): number | undefined {
  const { x, left, width, count } = input;
  if (count <= 0) return undefined;
  if (count === 1) return 0;
  const usableWidth = Math.max(0, width);
  const clampedX = Math.max(left, Math.min(left + usableWidth, x));
  const fraction = usableWidth > 0 ? (clampedX - left) / usableWidth : 0;
  return Math.round(fraction * (count - 1));
}
