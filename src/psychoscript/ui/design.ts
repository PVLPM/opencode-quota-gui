/**
 * The surface's design decisions, in one place.
 *
 * Every color here is a semantic token, so the window's theme decides the ink:
 * light and dark, a custom theme and the app's own chrome scale all arrive for
 * free, and nothing in the plugin has to know a value. Style objects are frozen
 * because the host decodes a frozen prop object once and copies the node after
 * that, which is what makes a row's style free on every frame after the first.
 *
 * Quota severity is the only colored ink: it uses the theme's status scale,
 * never a literal green, amber or red.
 */

/** The bands a percent row falls into, from `quotaSeverity`. */
export type Severity = "healthy" | "warning" | "critical";

/** The ink a severity band uses. */
export function severityColor(severity: Severity): Color {
  if (severity === "critical") return "status-danger";
  if (severity === "warning") return "status-warning";
  return "status-success";
}

/* Session header ------------------------------------------------------------ */

/** The strip: one row of marks at the end of the session header. */
export const STRIP: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 2,
  align: "center",
  role: "group",
});

/** One token, the press target that reveals the dashboard panel. */
export const TOKEN: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
  pad: 2,
  radius: 6,
  cursor: "pointer",
  hover: "surface-hover",
  press: "surface-press",
});

/** A token's percentage: figures, never a moving column of digits. */
export const TOKEN_VALUE: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  weight: "medium",
  tabular: true,
  noWrap: true,
});

/** The tooltip's detail line: label at the start, figure at the end. */
export const TOOLTIP_ROW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 12,
  align: "center",
  minW: 148,
});

/**
 * The combined preview's column: one section per card, then one per row.
 *
 * v1.4.0's panel was a 380 px fixed popover (`74e8fcfd:src/native/session-header.css:168-180`);
 * a tooltip surface sizes itself, so the width is capped rather than fixed and
 * the rows keep their own rhythm.
 */
export const PREVIEW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  maxW: 320,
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
});

/** One row: its meta line, then its bar. Never a press target: display only. */
export const PREVIEW_ROW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 3,
});

/** A row's meta line: label, figure, reset context. */
export const PREVIEW_META: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  minW: 0,
});

/**
 * A row's bar: the track the figure sits in.
 *
 * v1.4.0 drew a fill and a remaining half inside one 8 px row
 * (`74e8fcfd:src/ui/styles.css:1043-1068`); here the track is the remaining
 * half and the fill is its own share of it, so one box reads as the same bar
 * without a gap to keep even.
 */
export const PREVIEW_TRACK: UiBoxProps = Object.freeze<UiBoxProps>({
  h: 5,
  radius: 3,
  fill: "surface-4",
  w: "full",
});

/** The fill inside that track: its width is the row's frame, its tone its severity. */
export const PREVIEW_FILL: UiBoxProps = Object.freeze<UiBoxProps>({
  h: "full",
  radius: 3,
});

/** A card's plan and account, behind its name. */
export const PREVIEW_META_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weak",
  truncate: true,
  noWrap: true,
});

/* Panel --------------------------------------------------------------------- */

/** The panel body: it scrolls, and it is the one scrolling column in the pane. */
export const PANEL_BODY: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 10,
  pad: 10,
  grow: 1,
  scrollY: true,
});

/** The panel's masthead. */
export const PANEL_HEAD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
});

/**
 * The topbar's stale mark and the retry beside it.
 *
 * v1.4.0 laid the two in one inline row that wrapped
 * (`74e8fcfd:src/native/native.css:557-562`), the mark's own line at the
 * header's muted size with a little padding around it (`styles.css:705-712`).
 */
export const STALE_GROUP: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  align: "center",
  wrap: true,
});

/** The stale mark's line: muted, and only as wide as its words. */
export const STALE_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weak",
  px: 4,
  py: 2,
  wrap: true,
});

/**
 * The build-mismatch badge: 1.4.0's `qg-badge` capsule (`styles.css:2895-2905`).
 *
 * A bordered 999 px capsule with 2 px 6 px padding, the muted border and ink,
 * and 12 px tabular figures.
 */
export const BUILD_BADGE: UiBoxProps = Object.freeze<UiBoxProps>({
  align: "center",
  gap: 4,
  px: 6,
  py: 2,
  border: "border-weak",
  radius: 999,
});

/** The badge's sentence: 1.4.0's 12 px muted text (`styles.css:2902-2904`). */
export const BUILD_BADGE_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  color: "text-weak",
  tabular: true,
});

/** A titled section inside the panel. */
export const SECTION: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
});

/** A section stack: the panel's own rhythm between two blocks. */
export const STACK: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 12,
});

/** A card's own header row. */
export const CARD_HEAD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  align: "center",
  pad: 6,
  radius: 6,
  fill: "surface-1",
});

/** One row line: quota row, bucket or settings control. */
export const LINE: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  pad: 4,
  radius: 5,
  minH: 26,
});

/** The same line when it takes a press. */
export const PRESSABLE: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  pad: 4,
  radius: 5,
  minH: 26,
  cursor: "pointer",
  hover: "surface-hover",
  press: "surface-press",
});

/** A row's secondary detail, indented under it. */
export const DETAIL: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  pl: 14,
  pb: 2,
});

/** A message the panel shows instead of a blank body. */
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

/** A row's figure: tabular, so a column of numbers keeps its columns. */
export const VALUE: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  tabular: true,
  color: "text-strong",
  noWrap: true,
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
