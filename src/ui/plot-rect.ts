import type { ChartSize, PlotRect } from "./chart-geometry";

/** The padded plot rectangle shared by every cartesian chart. */
export function plotRect(size: ChartSize): PlotRect {
  const width = Math.max(size.width - size.padding.left - size.padding.right, 1);
  const height = Math.max(size.height - size.padding.top - size.padding.bottom, 1);
  return {
    left: size.padding.left,
    top: size.padding.top,
    width,
    height,
    bottom: size.padding.top + height,
    right: size.padding.left + width,
  };
}

/**
 * The plot's margins as shares of the chart size it sits in, `0` to `100`.
 *
 * A chart that draws its figure into a box as wide as the layout has to place the
 * things over it — a hit column, a crosshair — without measuring anything, and the
 * only length the host takes from a caller is a percentage. These are the shares,
 * in the plot's own chart units, so the same arithmetic places an overlay in a
 * browser and over an image: `plotInsetStyle` writes them as CSS
 * (`src/ui/chart-layout.ts`), and the Psychoscript window lays a node out with them.
 *
 * Intl-free and DOM-free on purpose: the window imports this module.
 */
export interface PlotInsetShares {
  /** Above the plot. */
  top: number;
  /** Below it. */
  bottom: number;
  /** Left of it, where the token axis' figures sit. */
  left: number;
  /** Right of it, where the rate axis' tick marks point. */
  right: number;
}

/** Where the plot sits inside `size`, as shares of the chart's own width and height. */
export function plotInsetShares(plot: PlotRect, size: ChartSize): PlotInsetShares {
  return {
    top: (plot.top / size.height) * 100,
    bottom: ((size.height - plot.bottom) / size.height) * 100,
    left: (plot.left / size.width) * 100,
    right: ((size.width - plot.right) / size.width) * 100,
  };
}

/** One bucket's hit column, as shares of the plot's own width. */
export interface SlotShares {
  /** From the plot's left edge. */
  left: number;
  /** Its width, never narrower than one chart unit. */
  width: number;
}

/** Where a bucket's slot sits inside the plot, as shares of its width. */
export function slotShares(plot: PlotRect, slotX: number, slot: number): SlotShares {
  return {
    left: ((slotX - plot.left) / plot.width) * 100,
    width: (Math.max(slot, 1) / plot.width) * 100,
  };
}
