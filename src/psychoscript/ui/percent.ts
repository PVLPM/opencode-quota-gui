/**
 * The percentage a quota ring draws.
 *
 * `ui.progressCircle` takes 0–100 and a provider can report a figure outside
 * it, so the two rings in this window — a card row's and a session-header
 * mark's — clamp here rather than at each call site. The value stays unrounded:
 * the arc is drawn from the figure the provider reported, and the rounding a
 * reader sees happens in `formatPercent` beside the number.
 */

/** A percentage clamped into the 0–100 a ring takes. */
export function clampRingPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  return value > 100 ? 100 : value;
}
