/**
 * The one mark a step draws, and the room it needs, in chart units.
 *
 * Chart units are the plot's own pixels: the layout renders one SVG unit per CSS
 * pixel, so a step's painted width in pixels is the number the grid ladder checks
 * before it picks that step. The mark and its ring are defined here, once, so the
 * ladder and the geometry cannot disagree about how wide a dot is.
 */

/**
 * The radius of a stored reading's mark. The inspected point stays clearly
 * larger (r 3.4) so the crosshair never reads as a reading.
 */
export const USAGE_MEASUREMENT_DOT_RADIUS = 2.2;

/**
 * The width a mark paints, its one-unit ring included. Two marks closer than
 * this touch, so this is the smallest gap a step can be drawn across.
 */
export const USAGE_MARK_PAINT_WIDTH = USAGE_MEASUREMENT_DOT_RADIUS * 2 + 1;
