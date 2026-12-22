import { createEffect, createSignal, onCleanup, onMount } from "solid-js";

export interface TooltipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Places the custom tooltip over the plot, on the half opposite the active
 * bucket. Vertically it belongs to the chart: centred on the plot (or on the
 * active point), kept inside it, and never moved by scrolling the page. A
 * tooltip taller than its plot is centred over it and drawn whole.
 */
export function placeChartTooltip(input: {
  chart: TooltipRect;
  bounds: TooltipRect;
  tooltip: { width: number; height: number };
  anchor: number;
  /** Optional vertical point in chart pixels; absent centers on the chart. */
  anchorY?: number;
  /** Optional clearance from the active mark; defaults to a small gap. */
  gap?: number;
}) {
  const { chart, bounds, tooltip } = input;
  const inset = 8;
  const gap = Math.max(0, input.gap ?? 10);
  const clipLeft = Math.max(chart.left, bounds.left);
  const clipRight = Math.min(chart.left + chart.width, bounds.left + bounds.width);
  const clipTop = bounds.top;
  const clipBottom = bounds.top + bounds.height;
  const maxWidth = Math.max(0, clipRight - clipLeft - inset * 2);
  const width = Math.min(tooltip.width, maxWidth);
  const height = tooltip.height;
  const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
  const anchorX = chart.left + chart.width * input.anchor;
  const preferredLeft = input.anchor < 0.5 ? anchorX + gap : anchorX - gap - width;
  const left = clamp(
    preferredLeft,
    clipLeft + inset,
    Math.max(clipLeft + inset, clipRight - inset - width),
  );
  const centredTop = (chart.height - height) / 2;
  const top =
    input.anchorY === undefined || centredTop < inset
      ? centredTop
      : clamp(input.anchorY - height / 2, inset, chart.height - inset - height);
  // Visibility still requires the chart itself in view, not merely the scroller.
  const chartVisibleVertically =
    Math.min(chart.top + chart.height, clipBottom) > Math.max(chart.top, clipTop);
  return {
    left: left - chart.left,
    top,
    maxWidth,
    visible: clipRight > clipLeft && chartVisibleVertically && width > 0 && height > 0,
  };
}

export function chartTooltipStyle(
  position: {
    left: number;
    top: number;
    maxWidth: number;
    visible: boolean;
  },
  options: { minWidth?: number } = {},
): {
  left: string;
  top: string;
  "min-width": string;
  "max-width": string;
  visibility: "visible" | "hidden";
} {
  return {
    left: `${position.left}px`,
    top: `${position.top}px`,
    "min-width": `min(${options.minWidth ?? 280}px, ${position.maxWidth}px)`,
    "max-width": `${position.maxWidth}px`,
    visibility: position.visible ? "visible" : "hidden",
  };
}

export function createChartTooltipLayout(
  anchor: () => number,
  gap?: () => number,
  anchorY?: () => number,
) {
  const [position, setPosition] = createSignal({
    left: 0,
    top: 0,
    maxWidth: 240,
    visible: false,
  });
  let chart: HTMLDivElement | undefined;
  let tooltip: HTMLOutputElement | undefined;
  let observer: ResizeObserver | undefined;
  let disposed = false;

  function update(): void {
    if (disposed || typeof document === "undefined" || !chart || !tooltip) return;
    const scroller = chart.closest<HTMLElement>(".qg-main");
    if (!scroller) return;
    const rect = scroller.getBoundingClientRect();
    const left = Math.max(0, rect.left + scroller.clientLeft);
    const top = Math.max(0, rect.top + scroller.clientTop);
    const right = Math.min(
      window.innerWidth,
      rect.left + scroller.clientLeft + scroller.clientWidth,
    );
    const bottom = Math.min(
      window.innerHeight,
      rect.top + scroller.clientTop + scroller.clientHeight,
    );
    setPosition(
      placeChartTooltip({
        chart: chart.getBoundingClientRect(),
        bounds: { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) },
        tooltip: { width: tooltip.offsetWidth, height: tooltip.offsetHeight },
        anchor: anchor(),
        ...(anchorY === undefined ? {} : { anchorY: anchorY() }),
        gap: gap?.(),
      }),
    );
  }

  createEffect(() => {
    anchor();
    anchorY?.();
    update();
  });
  onMount(() => {
    if (typeof document === "undefined") return;
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      if (chart) observer.observe(chart);
      if (tooltip) observer.observe(tooltip);
      const scroller = chart?.closest(".qg-main");
      if (scroller) observer.observe(scroller);
    }
    update();
    onCleanup(() => {
      disposed = true;
      observer?.disconnect();
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    });
  });

  return {
    position,
    chartRef: (element: HTMLDivElement) => {
      chart = element;
    },
    tooltipRef: (element: HTMLOutputElement) => {
      if (tooltip) observer?.unobserve(tooltip);
      tooltip = element;
      observer?.observe(element);
      queueMicrotask(update);
    },
  };
}
