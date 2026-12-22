import { createEffect, createSignal, onCleanup, onMount } from "solid-js";

export interface TooltipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Places the custom tooltip over the plot, on the half opposite the active
 * bucket. Vertically it belongs to the chart: centred on the plot by default,
 * whatever the active point; a caller may pin it to the top instead, and that
 * pin never leaves the visible area of the scroller. A tooltip taller than its
 * plot is drawn whole.
 */
export function placeChartTooltip(input: {
  chart: TooltipRect;
  bounds: TooltipRect;
  tooltip: { width: number; height: number };
  anchor: number;
  /** Optional clearance from the active mark; defaults to a small gap. */
  gap?: number;
  /**
   * Vertical placement: centred on the plot (default), or pinned to its top so
   * content that grows with the inspected detail never moves the tooltip.
   */
  vertical?: "center" | "top";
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
  // The top pin stays inside the visible part of the scroller: never above it,
  // and shifted up just enough when the box would pass its bottom.
  const visibleTop = Math.max(0, clipTop - chart.top);
  const visibleBottom = Math.min(chart.height, clipBottom - chart.top);
  const pinnedTop = Math.min(
    Math.max(inset, visibleTop),
    Math.max(visibleTop, visibleBottom - height),
  );
  const top = input.vertical === "top" ? pinnedTop : (chart.height - height) / 2;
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

interface TooltipPosition {
  left: number;
  top: number;
  maxWidth: number;
  visible: boolean;
}

/** Where a placed tooltip is drawn, and whether it is. */
export function chartTooltipPlacement(position: TooltipPosition): {
  left: string;
  top: string;
  "max-width": string;
  visibility: "visible" | "hidden";
} {
  return {
    left: `${position.left}px`,
    top: `${position.top}px`,
    "max-width": `${position.maxWidth}px`,
    visibility: position.visible ? "visible" : "hidden",
  };
}

/** The placement, with the least width a tooltip keeps while the chart has room. */
export function chartTooltipStyle(
  position: TooltipPosition,
  options: { minWidth?: number } = {},
): ReturnType<typeof chartTooltipPlacement> & { "min-width": string } {
  return {
    ...chartTooltipPlacement(position),
    "min-width": `min(${options.minWidth ?? 280}px, ${position.maxWidth}px)`,
  };
}

export function createChartTooltipLayout(
  anchor: () => number,
  gap?: () => number,
  options: { vertical?: "center" | "top" } = {},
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
        gap: gap?.(),
        ...(options.vertical === undefined ? {} : { vertical: options.vertical }),
      }),
    );
  }

  createEffect(() => {
    anchor();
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
