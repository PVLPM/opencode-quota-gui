/**
 * The surface's design decisions, in one place.
 *
 * The settings page and the other native surfaces use semantic tokens, so the
 * window's theme decides their ink: light and dark, a custom theme and the app's
 * own chrome scale all arrive for free, and nothing in the plugin has to know a
 * value. Style objects are frozen because the host decodes a frozen prop object
 * once and copies the node after that, which is what makes a row's style free on
 * every frame after the first.
 *
 * The session header and its preview are the exception: v1.4.0's header lived
 * on the product's fixed dark palette (`74e8fcfd:src/native/session-header.css`,
 * `74e8fcfd:src/ui/styles.css:17-31`), so its values are the literals that
 * palette used, carried over as they were rather than re-themed into a light
 * scheme they never had. Quota severity is the only coloured ink there, and it
 * is 1.4.0's own green, amber and red unless `greySessionHeaderUsage` opts
 * into explicit greys, where brighter means more used.
 */

/** The bands a percent row falls into, from `quotaSeverity`. */
export type Severity = "healthy" | "warning" | "critical";

/* Session header ------------------------------------------------------------ */

/**
 * The strip: 1.4.0's 28 px action row of round tokens, 4 apart
 * (`74e8fcfd:src/native/session-header.css:31-40`).
 */
export const STRIP: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
  h: 28,
  role: "group",
});

/** One 28×28 round token, the press target that reveals the dashboard panel. */
export const TOKEN: UiBoxProps = Object.freeze<UiBoxProps>({
  w: 28,
  h: 28,
  radius: 14,
  center: true,
  cursor: "pointer",
  hover: "#FFFFFF0F",
});

/** The `+N` chip: 1.4.0's 30×22 rounded count that opens the panel. */
export const OVERFLOW: UiBoxProps = Object.freeze<UiBoxProps>({
  minW: 30,
  h: 22,
  px: 6,
  radius: 11,
  border: "#454545",
  align: "center",
  justify: "center",
  cursor: "pointer",
  hover: "#FFFFFF0F",
  // The host has no per-child hover colour except through a hover group, so
  // the chip is one and its count reads `hoverGroupColor` below.
  hoverGroup: true,
});

export const OVERFLOW_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "#c7c7c7",
  hoverGroupColor: "#f0f0f0",
  tabular: true,
  noWrap: true,
});

/** A ring's ink, by the worst band its window falls in. */
export function severityColor(severity: Severity, greyUsage = false): Color {
  if (greyUsage) {
    if (severity === "critical") return "#fafafa";
    if (severity === "warning") return "#bdbdbd";
    return "#8c8c8c";
  }
  if (severity === "critical") return "#f2827f";
  if (severity === "warning") return "#f4d585";
  return "#72d78c";
}

/** A preview row's figure ink: 1.4.0's own, a shade apart from the rings'. */
export function previewValueColor(severity: Severity, greyUsage = false): Color {
  if (greyUsage) {
    if (severity === "critical") return "#fafafa";
    if (severity === "warning") return "#cfcfcf";
    return "#a3a3a3";
  }
  if (severity === "critical") return "#f17471";
  if (severity === "warning") return "#f4cf74";
  return "#6bd586";
}

/**
 * The combined preview's column.
 *
 * The host draws the tooltip card itself (`plugin_host/ui/tooltip.rs:568-584`):
 * `layer1` fill, radius 6, elevation and 8×6 padding that cannot be turned
 * off. So this column adds no fill, border or radius of its own, and only the
 * padding that brings the text to 1.4.0's distance from the visible edge:
 * 1.4.0's preview had a 1 px border and 10/8 padding
 * (`74e8fcfd:src/native/session-header.css:159-180`), i.e. 11 horizontally and
 * 9 vertically, and the host already gives 8 and 6. The 364 width plus the
 * host's 16 makes 1.4.0's 380 px card.
 */
export const PREVIEW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  w: 364,
  maxW: 364,
  pad: 3,
});

/** One card in that column: its head, then its rows. */
export const PREVIEW_CARD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
});

/** The card's head: mark, name, plan and account, with the peak text at the end. */
export const PREVIEW_HEAD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  align: "center",
  minW: 0,
  wrap: true,
});

/** The provider's name in that head: 12 px, semibold, 1.4.0's strong text. */
export const PREVIEW_PROVIDER: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  weight: "semibold",
  color: "#f0f0f0",
  noWrap: true,
});

/** A card's plan and account, behind its name. */
export const PREVIEW_META_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  color: "#969696",
  truncate: true,
  noWrap: true,
});

/** The peak text at the end of the head: 11 px, coloured by its state. */
export const PREVIEW_PEAK: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  noWrap: true,
});

/** One row: its meta line, then its bar. Never a press target: display only. */
export const PREVIEW_ROW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 2,
  py: 4,
});

/** A row's meta line: label, figure, then the reset context at the far end. */
export const PREVIEW_META: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  minW: 0,
});

/** A row's label: 1.4.0's secondary text, truncating before the figure. */
export const PREVIEW_LABEL: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  color: "#c7c7c7",
  minW: 0,
  truncate: true,
});

/** A row's figure: 11 px tabular, inked by its band at the call site. */
export const PREVIEW_VALUE: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  tabular: true,
  noWrap: true,
});

/** "Resets in …", pushed to the far end of the meta line. */
export const PREVIEW_RESET: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "#969696",
  noWrap: true,
});

/** The preview bar's height, which the even-use mark also spans in full. */
export const PREVIEW_BAR_HEIGHT = 4;

/** A row's bar: 1.4.0's two segments, the filled share then the neutral track. */
export const PREVIEW_BAR: UiBoxProps = Object.freeze<UiBoxProps>({
  h: PREVIEW_BAR_HEIGHT,
  w: "full",
  align: "center",
});

/** The filled share, in the row's severity ink. */
export const PREVIEW_BAR_FILL: UiBoxProps = Object.freeze<UiBoxProps>({
  h: "full",
  radius: 2,
});

/** The remainder, the neutral half 1.4.0 painted `#494949`. */
export const PREVIEW_BAR_REST: UiBoxProps = Object.freeze<UiBoxProps>({
  h: "full",
  radius: 2,
  fill: "#494949",
  grow: 1,
});

/** The even-use mark's white core width: a 2 px line over the 4 px preview bar. */
export const PREVIEW_PACE_WIDTH = 2;

/** The mark's side border: one pixel on each side, none above or below. */
export const PREVIEW_PACE_BORDER = 1;

/** The whole mark: the white core plus a 1 px border each side. */
export const PREVIEW_PACE_OUTER_WIDTH = PREVIEW_PACE_WIDTH + 2 * PREVIEW_PACE_BORDER;

/**
 * The mark's outer box: 4 px wide and full bar height, in the card surface
 * `#232323`. Only its 1 px sides show, as gaps around the white core; the core
 * spans the full height so there is no top or bottom border to round off-center.
 */
export const PREVIEW_PACE: UiBoxProps = Object.freeze<UiBoxProps>({
  w: PREVIEW_PACE_OUTER_WIDTH,
  h: "full",
  radius: 1,
  fill: "#232323",
});

/** The mark's white core: 2 px wide and the bar's full height, so it stays centered. */
export const PREVIEW_PACE_MARK: UiBoxProps = Object.freeze<UiBoxProps>({
  w: PREVIEW_PACE_WIDTH,
  h: PREVIEW_BAR_HEIGHT,
  radius: 1,
  fill: "#c7c7c7",
});

/* Panel --------------------------------------------------------------------- */

/**
 * The frame around the embedded page: no padding, gap or scroll.
 *
 * The page is a whole document with its own layout, so a padded frame around it
 * is a visible gutter and a second padding. 1.4.0's panel drew it edge to edge,
 * and the frame only has to give it the region.
 */
export const EMBED_FRAME: UiBoxProps = Object.freeze<UiBoxProps>({
  grow: 1,
  minW: 0,
  minH: 0,
});

/** The padded body the panel's loader and notices draw in. */
export const PANEL_BODY: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 10,
  pad: 10,
  grow: 1,
});

/** A message the page shows instead of a blank body. */
export const MESSAGE: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  pad: 8,
  radius: 6,
  border: "border-weak",
  fill: "surface-1",
});

/* Text ---------------------------------------------------------------------- */

export const TITLE: UiTextProps = Object.freeze<UiTextProps>({
  size: 13,
  weight: "semibold",
  color: "text-strong",
});

/** A row's label. */
export const LABEL: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  color: "text-base",
  truncate: true,
});

/** A row's figure beside its label: the same ink, tabular, and never wrapped. */
export const VALUE_LINE: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  tabular: true,
  weight: "medium",
  noWrap: true,
});

/** A row's countdown or unit. */
export const HINT: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weaker",
  noWrap: true,
});

/** The muted sentence a disabled state, an empty state or an error carries. */
export const NOTE: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weak",
  wrap: true,
});
