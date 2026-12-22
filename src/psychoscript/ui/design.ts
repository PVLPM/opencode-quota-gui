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
 * is 1.4.0's own green, amber and red.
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
});

export const OVERFLOW_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "#c7c7c7",
  tabular: true,
  noWrap: true,
});

/** A ring's ink, by the worst band its window falls in. */
export function severityColor(severity: Severity): Color {
  if (severity === "critical") return "#f2827f";
  if (severity === "warning") return "#f4d585";
  return "#72d78c";
}

/** A preview row's figure ink: 1.4.0's own, a shade apart from the rings'. */
export function previewValueColor(severity: Severity): Color {
  if (severity === "critical") return "#f17471";
  if (severity === "warning") return "#f4cf74";
  return "#6bd586";
}

/**
 * The combined preview's column: 1.4.0's 380 px popover card
 * (`74e8fcfd:src/native/session-header.css:159-180`), on the host tooltip it
 * now opens in. The width is 1.4.0's own; a window narrower than that is the
 * host's to clamp, since the VM cannot measure the window.
 */
export const PREVIEW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  w: 380,
  maxW: 380,
  pad: 8,
  px: 10,
  radius: 10,
  fill: "#232323",
  border: "#454545",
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

/** A row's bar: the remaining track, 4 px as 1.4.0 overrode it. */
export const PREVIEW_TRACK: UiBoxProps = Object.freeze<UiBoxProps>({
  h: 4,
  radius: 2,
  fill: "#494949",
  w: "full",
});

/** The fill inside that track: its width is the row's frame, its tone its severity. */
export const PREVIEW_FILL: UiBoxProps = Object.freeze<UiBoxProps>({
  h: "full",
  radius: 2,
});

/* Panel --------------------------------------------------------------------- */

/** The panel body: it scrolls, and it is the one scrolling column in the pane. */
export const PANEL_BODY: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 10,
  pad: 10,
  grow: 1,
  scrollY: true,
});

/** A titled section inside a settings page. */
export const SECTION: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
});

/** A section stack: the page's own rhythm between two blocks. */
export const STACK: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 12,
});

/** One row line: a settings control, or the file's own summary. */
export const LINE: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  pad: 4,
  radius: 5,
  minH: 26,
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

export const SUBTITLE: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weak",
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
