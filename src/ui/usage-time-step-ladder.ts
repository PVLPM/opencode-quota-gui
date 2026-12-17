/**
 * The clock step a free-range usage plot is read in — the half of
 * `src/ui/usage-time-step.ts` that no zone touches.
 *
 * A range that has no unit of its own — an aggregate, a component, a named
 * budget, a tabulated history — is read by the clock: the axis is divided into
 * equally long steps and one reading per step is marked, so the marks are evenly
 * spaced however irregular the polling was. The step is chosen from the visible
 * span and the plot's own width:
 *
 * | visible span | step | steps | why |
 * |---|---|---|---|
 * | ≤ 32 min | 1 min | ≤ 32 | the finest step the ladder offers |
 * | 5 h | 15 min | 20 | 5 min would draw 60 marks on one plot |
 * | 24 h | 1 h | 24 | an hour per mark, the axis' own tick |
 * | 7 d | 6 h | 28 | four steps a day, still one line |
 * | 30 d | 1 d | 30 | a day per mark: 12 h would draw 60 |
 * | 120 d (lifetime) | 7 d | 17 | a week per mark |
 *
 * Three rules produce that table, in this order:
 *
 * 1. `MAX_TIME_STEPS` caps the count: past about 32 marks a compressed axis
 *    spends its marks on spacing instead of on the readings they name.
 * 2. `USAGE_TIME_STEP_MIN_WIDTH` keeps each step at least as wide as a painted
 *    mark plus the line between two marks, so two marks never touch.
 * 3. The smallest step that satisfies both wins, so the plot shows as much
 *    detail as those two limits allow instead of a fixed density.
 *
 * Where the step boundaries fall is the other half's business, because it is the
 * zone's: `src/ui/usage-time-step.ts` places them from a zone name and the
 * Psychoscript window from its payload's offset table. Nothing here reads the
 * clock: every value is derived from the axis the caller passes, so the same axis
 * always yields the same grid.
 *
 * It has a module of its own inside `src/ui` — not `src/shared`, because
 * `tests/gui.import-graph.test.ts:132-136` lets the browser layer import only
 * `src/ui`, `src/contracts` and the public library — because the half that places
 * boundaries (`src/ui/usage-time-step.ts`) asks `src/contracts/time-zone.ts` for a
 * local day's start, which is `Intl` at runtime, and the window VM has no `Intl`.
 * The dashboard re-exports every name below from its own module, unchanged.
 */

export interface UsageTimeStepSpan {
  startMs: number;
  endMs: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * The step ladder, coarsest last. Every rung up to a day divides a local day
 * evenly, which is what lets a sub-day step start on local clock boundaries;
 * the rungs above a day are whole local days.
 */
export const USAGE_TIME_STEP_LADDER_MS: readonly number[] = [
  MINUTE_MS,
  5 * MINUTE_MS,
  15 * MINUTE_MS,
  30 * MINUTE_MS,
  HOUR_MS,
  3 * HOUR_MS,
  6 * HOUR_MS,
  12 * HOUR_MS,
  DAY_MS,
  2 * DAY_MS,
  7 * DAY_MS,
  14 * DAY_MS,
  30 * DAY_MS,
];

/** Marks per plot above which the steps spend the axis on spacing, not readings. */
const MAX_TIME_STEPS = 32;

/**
 * The narrowest a step may be drawn, in chart units: a painted mark spans
 * `2 * USAGE_MEASUREMENT_DOT_RADIUS + 1` units and the line has to stay visible
 * between two of them, so a step that could not leave that room is too fine for
 * the plot. Chart units are the plot's own pixels, because the layout renders
 * one SVG unit per CSS pixel.
 */
export const USAGE_TIME_STEP_MIN_WIDTH = 8;

/**
 * The step this axis is drawn with: the smallest ladder rung that keeps the
 * marks sparse enough to separate and few enough to read. A span or plot width
 * that no rung satisfies falls back to the coarsest rung, which is the most a
 * plot can show rather than an unbounded number of marks.
 */
export function chooseUsageTimeStepMs(input: { spanMs: number; plotWidth: number }): number {
  const coarsest = USAGE_TIME_STEP_LADDER_MS[USAGE_TIME_STEP_LADDER_MS.length - 1] as number;
  const { spanMs, plotWidth } = input;
  if (!(spanMs > 0)) return coarsest;
  const widthKnown = Number.isFinite(plotWidth) && plotWidth > 0;
  for (const durationMs of USAGE_TIME_STEP_LADDER_MS) {
    if (spanMs / durationMs > MAX_TIME_STEPS) continue;
    if (widthKnown && (plotWidth * durationMs) / spanMs < USAGE_TIME_STEP_MIN_WIDTH) continue;
    return durationMs;
  }
  return coarsest;
}

/**
 * How long a step lasts, in the short form a tooltip uses: `15 min`, `6 h`,
 * `1 day`. The long form is for a screen-reader sentence, where `h` is a letter
 * rather than an abbreviation a reader would expand.
 */
export function usageTimeStepLengthText(
  durationMs: number,
  style: "short" | "long" = "short",
): string {
  const minutes = Math.max(0, Math.round(durationMs / MINUTE_MS));
  if (minutes < 60) {
    if (style === "long") return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    return `${minutes} min`;
  }
  const hours = Math.round(durationMs / HOUR_MS);
  if (hours < 24) {
    if (style === "long") return `${hours} ${hours === 1 ? "hour" : "hours"}`;
    return `${hours} h`;
  }
  const days = Math.round(durationMs / DAY_MS);
  return `${days} ${days === 1 ? "day" : "days"}`;
}
