/**
 * The dashboard's own usage step geometry: the core, plus the grid it implies.
 *
 * The geometry itself — where a step's line, mark, marker and projection sit — is
 * `./usage-step-geometry.ts`, split out unchanged so the Psychoscript window can
 * draw the same figure. What stays here is the one thing that needs a
 * zone *name*: a plot that brings no grid is stepped by the grid its axis implies,
 * and that grid asks `src/contracts/time-zone.ts` for a local day's start, which
 * is an `Intl` formatter at runtime. The window VM has no `Intl`, so it never
 * reaches this module; a caller here keeps passing a `timeZone` and gets the grid
 * it always got.
 *
 * Every exported name below is the one this module has always exported, including
 * the moved types, so no caller changes.
 */
import type { UsageInterval, UsageLink, UsagePoint } from "../contracts/usage";
import type { PlotRect } from "./chart-geometry";
import { USAGE_MEASUREMENT_DOT_RADIUS } from "./usage-mark";
import {
  buildUsageStepGeometry as buildUsageStepGeometryCore,
  type UsageDisplayMode,
  type UsageProjectionGeometry,
  type UsageStepAxis,
  type UsageStepGeometry,
} from "./usage-step-geometry";
import { buildUsageChartGrid, type UsageTimeStepGrid } from "./usage-step-grid";

export { USAGE_MEASUREMENT_DOT_RADIUS };

export type {
  UsageBoundaryMarker,
  UsageDisplayMode,
  UsageProjectionGeometry,
  UsageStepAxis,
  UsageStepGeometry,
  UsageTimeStep,
} from "./usage-step-geometry";

export function buildUsageStepGeometry(input: {
  axis: UsageStepAxis;
  plot: PlotRect;
  mode: UsageDisplayMode;
  points: UsagePoint[];
  links: UsageLink[];
  intervals: UsageInterval[];
  /** The zone the axis is labelled and stepped in; never the machine's own. */
  timeZone: string;
  /** The plot's step grid; absent means the grid this axis implies. */
  grid?: UsageTimeStepGrid;
  /** Series-level conflict markers that do not depend on an interval. */
  conflicts?: readonly { atMs: number }[];
  /**
   * End of the requested history axis when a Current-range chart is extended to
   * include a future projection. The trailing "no history" band stops here so
   * future time is not shaded as missing data.
   */
  historyEndMs?: number;
  /** Runway projection from the latest measured point. */
  projection?: UsageProjectionGeometry;
}): UsageStepGeometry {
  const grid =
    input.grid ??
    buildUsageChartGrid({
      axis: input.axis,
      plotWidth: input.plot.width,
      timeZone: input.timeZone,
    });
  return buildUsageStepGeometryCore({ ...input, grid });
}
