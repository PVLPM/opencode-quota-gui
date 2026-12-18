/**
 * The chrome every restored chart shares.
 *
 * v1.4.0 gave Analytics, Project, Session and both model surfaces one shell — a
 * heading row, one bordered panel, a summary strip above the plot and the
 * legend beside it (`74e8fcfd:src/ui/components/chart-shell.tsx:74-107`) — and
 * one way to read a value: the chart inspection tooltip under the pointer
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:498`). The Psychoscript host
 * draws boxes, not an SVG scene: there is no line, path or circle node in
 * `UiLibrary` (its whole member list is `opencode.d.ts:11446-11610`; `perfChart`
 * at `opencode.d.ts:11604` is a GPU performance chart, not a general plot), so a
 * chart here is a row of columns whose bars are boxes sized as a share of a fixed
 * plot height — a `${number}%` length is what `UiSize` is for
 * (`opencode.d.ts:355`) — filled with a theme token (`fill` at
 * `opencode.d.ts:859`).
 *
 * The inspection tooltip needs no state here: 1.4.0 positioned a floating
 * `<output>` by hand because it drew its own DOM, while the host's `ui.tooltip`
 * wraps the node under the pointer and shows rich content on hover
 * (`opencode.d.ts:11548`). Each column therefore wraps itself in one, and the
 * figure a chart would have put in a `title` attribute is the same tooltip body.
 *
 * A chart's percentages are shares of `PLOT_HEIGHT`, not device pixels: the host
 * lays a box out, so a bar that is a third of the plot stays a third of the plot
 * at every width the panel takes.
 *
 * ## The keyboard of a set of controls
 *
 * The figures, the legend and the hit columns are each one `focusGroup`
 * (`opencode.d.ts:1307-1311`): one Tab stop for the set, the arrow keys between its
 * controls, and Space pressing the focused one. The role each set wears is `group`,
 * and that is a choice the host's own sentence forces: "Up and Down with role `list`,
 * `listbox`, `menu` or `tree`, Left and Right as well otherwise. … Space presses the
 * focused control, and in a list Return does too" (`opencode.d.ts:1308`). `Role` has
 * no other list-like member (`:154`), so a set is either a list — Up and Down, Space
 * and Return, no Left and Right — or a group: every arrow key and Space, no Return.
 * Each of these sets is a row read left to right, where Left and Right are the first
 * keys a reader reaches for, so the group is the role every one of them takes. Two
 * things are the key it costs, and the same sentence (`opencode.d.ts:1308`) names both:
 * Return presses the focused control "in a list … too", and type-ahead — "In a `list`,
 * `listbox`, `menu`, `tree` or `tablist`, typing moves to the first control whose label
 * starts with it" — is a list's as well, so a reader who would type the first letter of
 * a provider or a bucket has the arrows alone on one of these rows. No role the host
 * offers gives all three. 1.4.0 answered Return because its controls were separate Tab
 * stops, and its own were native ones: `<button>`s answered Space and Enter, one per
 * bucket of the plot's hit surface and one per legend badge
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:465-491`, `:282-301`) — the badge is
 * where that activation landed, a press pinning its series — and its links answered
 * Enter. The estimate's `EstimateInfo` was no `<button>`: it wrapped the `@opencode/ui`
 * tooltip's trigger, a `<div>`
 * (`node_modules/@opencode/ui/src/overlays/tooltip/tooltip.tsx:127`) that took a Tab
 * index (`74e8fcfd:src/ui/components/estimate.tsx:36`) and opened its tooltip as it
 * took focus, its own key capture holding that tooltip shut for an Enter or Space press
 * rather than activating anything (`:132-135`). A static legend, which takes no keys at
 * all, keeps 1.4.0's `<ul>`/`<li>` pair instead, with each entry a `listitem` inside
 * its `list`.
 */
import { HINT, LABEL, NOTE, PREVIEW_CARD, TITLE, TOOLTIP_ROW, VALUE } from "../design.js";

const ui: UiLibrary = require("@opencode/ui");

/** The plot's height in points: every bar's `${n}%` is a share of this. */
export const PLOT_HEIGHT = 96;
/** The derived-rate strip: shorter than the plot because it is one series. */
export const RATE_HEIGHT = 24;
/**
 * The width a bar takes inside its column.
 *
 * 1.4.0 sized a bar at 72% of its bucket slot (`chart-geometry.ts:315`,
 * `slot * 0.72`); the column here *is* the slot, so the share carries over.
 */
export const BAR_WIDTH_PCT = 72;

const CHART: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6 });
const HEAD: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, align: "center", minW: 0 });
const PANEL: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  pad: 8,
  radius: 6,
  fill: "surface-1",
  border: "border-weak",
});
const FIGURES: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 16, align: "start", wrap: true });
const FIGURE: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 1, minW: 72 });
const LEGEND: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 10, align: "center", wrap: true });
const LEGEND_ENTRY: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, align: "center", minW: 0 });
/**
 * A legend entry that is a control.
 *
 * 1.4.0's badge was a `<button>` with `padding: 4px 8px`, a corner radius and a
 * border that only appeared under emphasis (`src/ui/styles.css:1808-1851`): a
 * pressable entry reads as a control, a plain one does not.
 */
const LEGEND_CONTROL: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
  minW: 0,
  px: 8,
  py: 4,
  radius: 6,
  cursor: "pointer",
});
const SWATCH: UiBoxProps = Object.freeze<UiBoxProps>({ w: 8, h: 8, radius: 2 });
/** The derived rate's mark: a short line, as `.qg-tooltip__swatch--line` drew it. */
const SWATCH_LINE: UiBoxProps = Object.freeze<UiBoxProps>({ w: 12, h: 2, radius: 1 });
const AXIS: UiBoxProps = Object.freeze<UiBoxProps>({
  w: 36,
  h: PLOT_HEIGHT,
  justify: "between",
  align: "end",
});
const AXIS_ROW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4, align: "stretch" });
const PLOT: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 0, align: "end" });
const AXIS_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 9,
  color: "text-weaker",
  noWrap: true,
});
const TICK_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 9,
  color: "text-weaker",
  noWrap: true,
  textAlign: "center",
});
/**
 * A legend entry's label: its ink and its size.
 *
 * 1.4.0 coloured the whole entry `--qg-text-secondary` #c7c7c7
 * (`74e8fcfd:src/ui/styles.css:1808-1821`, the colour on `:1818`) and gave the label
 * inside it no ink of its own (`:1869-1872`), so every legend that rule reached — the
 * models' badges, the usage stack's and the session's — drew its words there. That
 * rank is `text-base`, the host's body text (`opencode.d.ts:21`), which is what this
 * window draws 1.4.0's `--qg-text-secondary` with elsewhere: a row's label is the same
 * token at `:930-933` and draws `text-base` too (`../design.ts`'s `LABEL`). `HINT` is
 * a rank below it (`opencode.d.ts:23`), and the provider mark beside the label is
 * `icon-weak`, so a hint here would leave the mark louder than the words it names.
 *
 * The size is the entry's own: `font-size: var(--font-size-small)`
 * (`74e8fcfd:src/ui/styles.css:1820`), which 1.4.0 defined as 13 px
 * (`74e8fcfd:src/native/native.css:342`) — an exact length there maps to its points
 * here, as the note's 14 px line and the model tooltip's 11 px column do. So the words
 * of all three legends are 13, and not the 11 `HINT` draws them at; 13 is also the
 * host's own body size — "Font size in points. Defaults to 13" (`opencode.d.ts:1401`)
 * — which leaves the 14-point mark beside them (`LOGO`) the one step up 1.4.0 gave it.
 */
export const LEGEND_LABEL: UiTextProps = Object.freeze<UiTextProps>({
  ...HINT,
  size: 13,
  color: "text-base",
});
/**
 * A legend entry's figure: the entry's own size too, one rank louder.
 *
 * 1.4.0's `.qg-legend__value` set only `font-variant-numeric` and a colour
 * (`74e8fcfd:src/ui/styles.css:1874-1877`), so the figure it drew — the Models
 * badge's token count (`74e8fcfd:src/ui/components/model-usage-chart.tsx:303`) and
 * the Usage legend's share (`74e8fcfd:src/ui/components/usage-chart.tsx:298`) —
 * inherited the entry's `font-size: var(--font-size-small)` (`:1820`), 13 px
 * (`74e8fcfd:src/native/native.css:342`). A row's `VALUE` is 12 (`../design.ts`),
 * which is right beside a label of its own size and one point small here.
 */
const LEGEND_VALUE: UiTextProps = Object.freeze<UiTextProps>({
  ...VALUE,
  size: 13,
});
/**
 * A provider's own mark in a legend entry.
 *
 * 1.4.0 drew it beside the swatch, 14 px (`74e8fcfd:src/ui/styles.css:2003-2007`):
 * the swatch carries the series' colour, the mark says which provider the series is,
 * and a reader needs both. Its ink was `--qg-text-muted` #969696 (`:2006`), one rank
 * quieter than the label's `--qg-text-secondary` #c7c7c7 (`:1818`), so it is the weak
 * icon ink and not `text-muted` — that token is the chrome's text scale
 * (`opencode.d.ts:24`), which reads louder than the label beside it. Nor is it
 * `icon-base`: the default icon ink (`opencode.d.ts:30`) sits level with a label's body
 * text, and 1.4.0's mark was a rank below its own. `icon-weak` is the host's "secondary
 * icon" (`opencode.d.ts:31`), the one step under `text-base` and so the rank that
 * #969696 held under #c7c7c7. A provider mark elsewhere in this window reads louder
 * because it stands beside a row's full-strength name (`./session-header.ts:71`,
 * `./panel.ts:148`).
 */
const LOGO: UiIconProps = Object.freeze<UiIconProps>({ size: 14, color: "icon-weak" });
/**
 * The empty gutter a by-provider entry keeps where a mark would sit.
 *
 * The chart-only Other aggregate has no provider identity, so 1.4.0 drew an empty
 * 14 px box in the mark's place (`74e8fcfd:src/ui/styles.css:2009-2012`): every
 * label then starts at the same edge, whether its row has a mark or not.
 */
const LOGO_GUTTER: UiBoxProps = Object.freeze<UiBoxProps>({ w: 14, h: 14 });
const EMPTY: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  pad: 8,
  radius: 6,
  border: "border-weak",
  fill: "surface-1",
});

/** One figure in the strip above a chart: v1.4.0's `ChartSummaryItem`. */
export interface ChartFigure {
  key: string;
  label: string;
  value: string;
  /** The leading numbers read at full strength; the rest stay quiet. */
  emphasis?: "primary" | "secondary";
  /**
   * What the figure cannot say in its own line: its exact value, or why it is what
   * it is.
   *
   * v1.4.0 kept two things out of a cell's words and in its hover: the exact value
   * behind an abbreviated one (`74e8fcfd:src/ui/components/chart-shell.tsx:21-22`),
   * and the estimate's whole qualification, which travelled in an `EstimateInfo`
   * beside the figure (`74e8fcfd:src/ui/components/estimate.tsx:30-46`,
   * `usage-chart.tsx:214-219`). Here they are one slot, so a title may explain a
   * figure printed in full — the API-equivalent estimate is not abbreviated, it is
   * estimated — and it is the value's hover text (`opencode.d.ts:702`).
   */
  title?: string;
  /**
   * The stop's short accessible name, when 1.4.0 had one for this figure.
   *
   * 1.4.0's estimate trigger carried a `sr-only` sentence naming it — "About the
   * API-equivalent estimate" (`74e8fcfd:src/ui/components/estimate.tsx:40`,
   * `cost-estimate.tsx:23`) — while the tooltip said what the estimate leaves out. The
   * name is that sentence and the tooltip is the explanation; a figure 1.4.0 gave no
   * sentence keeps its own label (`ChartFigure.title`'s fallback in `figureNode`).
   */
  name?: string;
  /** A qualification that belongs beside the figure, never in it. */
  note?: string;
  /**
   * Locks the note line into the cell even while it has no note.
   *
   * v1.4.0's `ChartSummaryItem.noteSlot`
   * (`74e8fcfd:src/ui/components/chart-shell.tsx:37-41,61-68`): the composition
   * slot reserves a cell whose note appears on highlight, and a cell that grew a
   * line when a project was highlighted moved every row under the plot — under the
   * pointer that highlighted it. The line is drawn empty and keeps the cell's
   * height, so the reserved cell and the filled one are the same cell.
   */
  noteSlot?: boolean;
}

/** One line of a chart's tooltip: a label at the start, a figure at the end. */
export interface ChartDetail {
  key: string;
  label: string;
  value: string;
  /**
   * The row's swatch: the ink the series is drawn with, and the mark it is drawn
   * as.
   *
   * 1.4.0's tooltip carried one per row — a filled square for a token category, a
   * short line for the derived rate, an outline for a project's share
   * (`74e8fcfd:src/ui/styles.css:1759-1785`) — so a reader could match a figure to
   * the ink above it. A theme token would not do it: the figure's inks are the
   * resolved `#RRGGBBAA` strings, so the swatch takes that exact string.
   */
  swatch?: {
    fill: Color;
    mark?: "square" | "line" | "outline";
  };
  /**
   * The exact figure behind an abbreviated or qualified one, as a hover title.
   *
   * 1.4.0's model tooltip carried one on both of its numeric columns
   * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:643-661`): the count read in
   * full, and the estimate's own qualification — what it excludes, and that it is
   * not billed spend. A row that prints one figure and holds another says so here.
   */
  title?: string;
  /**
   * A second figure in its own column after `value`.
   *
   * v1.4.0's model tooltip row was a four-column grid — swatch, label, the exact
   * count, the estimate (`74e8fcfd:src/ui/styles.css:2023-2050`,
   * `model-usage-chart.tsx:640-663`) — with the two figures right-aligned in
   * separate columns, so a column of counts and a column of costs could be read
   * down. The count took the text ink and the estimate the muted one, and each
   * carried its own title. Two figures in one string (`"1,000 · ≈ $0.00"`) put the
   * cost in the count's ink and left a reader nothing to compare across rows, so a
   * row may carry the second column whole: its figure, its ink and its help.
   */
  trailing?: {
    value: string;
    /** The column's ink; the text ink when unset. */
    color?: Color;
    /**
     * The column's own type size, in points; the row's when unset.
     *
     * 1.4.0 shrank the column for the one word longer than any estimate it holds:
     * `.qg-model-tooltip__cost[data-cost-status="unpriced"]` set `font-size: 11px`
     * (`74e8fcfd:src/ui/styles.css:2048-2050`) so `Unpriced` fit its 320 px card
     * beside a count at the full 12. Only that word takes it.
     */
    size?: number;
    /** The column's own explanation, as its hover title. */
    title?: string;
  };
}

/** One legend entry: a swatch — and, by provider, a mark beside it — and its figures. */
export interface ChartLegendItem {
  key: string;
  label: string;
  value?: string;
  /** The swatch's ink, which every entry draws. */
  fill: Color;
  /** A provider's logo key, as `resolveProviderPresentation` names it. */
  logoKey?: string;
  /**
   * Keeps the mark's column when the entry is by provider and has no mark of its
   * own, as 1.4.0's `qg-legend__logo--empty` did for the Other aggregate
   * (`74e8fcfd:src/ui/styles.css:2009-2012`). A chart that is not grouped by
   * provider has no mark column at all, and leaves this off.
   */
  logoGutter?: boolean;
  /**
   * What a hover on the entry says, when the label cannot say it.
   *
   * v1.4.0's Other badge explained the aggregate in its `title`
   * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:222`): the five ranked
   * entities are named, and what is left over is exact rather than dropped. The
   * label has no room for the sentence, so the hover carries it.
   */
  help?: string;
  /**
   * The entry's press, when it is a control rather than a label: v1.4.0's legend
   * badges pinned a category's emphasis (`usage-chart.tsx:180-198`).
   */
  onPress?: UiHandler;
  /** The pointer arriving and leaving the entry, which emphasised it while over. */
  onHover?: UiHandler;
  /** The control's accessible name, as the button's `aria-label` was. */
  ariaLabel?: string;
  /** Emphasised right now: the frame 1.4.0 drew under the pointer and on a pin. */
  framed?: boolean;
  /** Pressed in: painted and reported to assistive technology as selected. */
  selected?: boolean;
}

/** A bar: a box whose size is its share of the plot. */
export interface ChartBar {
  key: string;
  fill: Color;
  /** A share of the plot's height, `0` to `100`. */
  heightPct: number;
  /** A share of its column's width; a stacked bar keeps `BAR_WIDTH_PCT`. */
  widthPct?: number;
  radius?: number;
}

/** One column of a plot: its bars from the bottom, and what hovering it says. */
export interface ChartColumn {
  key: string;
  /** The axis tick under the column; empty when the axis skips that column. */
  label: string;
  /** The column's accessible name: the whole bucket, as v1.4.0 labelled it. */
  ariaLabel: string;
  /** Bottom-to-top, the order the host draws a column's children. */
  bars: readonly ChartBar[];
  /** The tooltip's first line: the bucket and its exact total. */
  head?: ChartDetail;
  details: readonly ChartDetail[];
}

/** A share of a whole, clamped and rounded to a tenth: never `NaN`, never over. */
export function sharePercent(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
  const share = (part / whole) * 100;
  if (!Number.isFinite(share)) return 0;
  return Math.round(Math.min(100, Math.max(0, share)) * 10) / 10;
}

/** That share as the `UiSize` the host reads: a percentage of the parent. */
export function percentSize(value: number): `${number}%` {
  const clamped = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;
  return `${Math.round(clamped * 10) / 10}%`;
}

/** One bar box: its ink, its height and its width inside the column. */
export function barNode(bar: ChartBar): UiNode {
  return ui.box(
    {
      key: bar.key,
      w: percentSize(bar.widthPct ?? BAR_WIDTH_PCT),
      h: percentSize(bar.heightPct),
      radius: bar.radius ?? 1,
      fill: bar.fill,
    },
    [],
  );
}

/**
 * The line box a summary cell's note keeps, in points.
 *
 * 1.4.0's note set `font-size: 10px` at `line-height: 1.4`
 * (`74e8fcfd:src/ui/styles.css:1952-1959`), so its one line of text stood 14 points
 * tall, and the reserved slot kept that height with `min-height: 14px` (`:1962-1964`).
 * The two are separate props here: `lineHeight` makes the line 14 whatever size the
 * text takes, and `minH` keeps the same 14 when the line is empty. A floor alone left
 * the filled line to the host's default, so the cell was 14 in one state and taller in
 * the other — the panel moved under the pointer the reserved slot exists to protect.
 */
const NOTE_LINE_HEIGHT = 14;

/**
 * What a figure's explanation answers: which stop is open, and what a press does.
 *
 * A figure that explains itself is a control, and 1.4.0's `EstimateInfo` was one:
 * a tooltip trigger with `triggerTabIndex={0}` whose tooltip opened as it took focus
 * (`74e8fcfd:src/ui/components/estimate.tsx:30-46`). The host reports no focus event
 * to open a tooltip on — `UiEventKind` lists none (`opencode.d.ts:220`) — but a frame's
 * `focusGroup` turns a press on the focused control into `onPress`
 * (`opencode.d.ts:1307-1311`), and `helpOpen` shows the tooltip whatever the pointer
 * does (`opencode.d.ts:705-709`). So the press opens the explanation in its tooltip,
 * which is as close to 1.4.0's focus-opens-tooltip as a host node reaches.
 *
 * The state lives in the chart's view, because a frame is drawn from the model: the
 * view remembers the key and asks the host to draw again.
 */
export interface ChartFigureControls {
  /** The figure whose explanation is open right now, by key. */
  opened(): string | undefined;
  /** A press on a figure's stop: open its explanation, or close the open one. */
  toggle(key: string): void;
  /**
   * Closes whatever is open, which is every path that takes the pointer away.
   *
   * 1.4.0's tooltip hid on pointer leave and on blur because that is what its tooltip
   * library does: the trigger answers `onPointerLeave` and `onFocusOut`
   * (`node_modules/@opencode/ui/src/overlays/tooltip/tooltip.tsx:136-137`), and what it
   * wrapped was the figure's trigger (`74e8fcfd:src/ui/components/estimate.tsx:29-46`).
   * `helpOpen` here holds one open whatever the pointer does (`opencode.d.ts:705-709`),
   * so every departure the host does report closes it explicitly: the strip's own hover
   * leaving, the press on the plot that already dismisses the pin, and Escape on the
   * strip (`keys`/`onKey`, `opencode.d.ts:1313-1321`).
   */
  close(): void;
}

/** The state a view keeps for those controls, and what its `dispose` does with it. */
export interface ChartFigureState extends ChartFigureControls {
  /**
   * The payload this frame draws, by the version that keys its drawing.
   *
   * An explanation opened over one payload's text is never left open over another's:
   * the press named a figure whose words have since changed, and a tooltip nobody
   * pressed is worse than a closed one. It is 1.4.0's own rule for its tooltip, which
   * the tooltip library hid on pointer leave and on blur —
   * `onPointerLeave`/`onFocusOut` (`node_modules/@opencode/ui/src/overlays/tooltip/tooltip.tsx:136-137`)
   * on the trigger it wrapped (`74e8fcfd:src/ui/components/estimate.tsx:30-46`) — applied
   * to the one thing a press leaves open across a redraw.
   */
  draw(version: string): void;
  /** Drops the open explanation, which a view's `dispose` does. */
  forget(): void;
}

/**
 * The one implementation of `ChartFigureControls` the chart views share.
 *
 * It lives here, beside the interface, because every view that has a figure to
 * explain needs the same three answers: what is open, what a press does with it, and
 * what a view that is going away leaves behind. A view of its own would be a second
 * place for a second press to mean something else.
 */
export function createFigureState(fire: () => void): ChartFigureState {
  let opened: { version: string; key: string } | undefined;
  let drawn = "";
  return {
    draw(version: string): void {
      drawn = version;
      if (opened !== undefined && opened.version !== version) opened = undefined;
    },
    opened: () => opened?.key,
    toggle(key: string): void {
      opened = opened?.key === key ? undefined : { version: drawn, key };
      fire();
    },
    close(): void {
      if (opened === undefined) return;
      opened = undefined;
      fire();
    },
    forget(): void {
      opened = undefined;
    },
  };
}

/** One figure: its label, its figure and the note beneath it. */
function figureNode(figure: ChartFigure, controls: ChartFigureControls | undefined): UiNode {
  const explanation = figure.title;
  const value = ui.text(figure.value, figure.emphasis === "primary" ? TITLE : VALUE, {
    key: "value",
    ...(explanation === undefined ? {} : { help: explanation }),
    // The explanation is showing because its stop was pressed: the tooltip is held
    // open rather than left to the pointer.
    ...(explanation !== undefined && controls?.opened() === figure.key ? { helpOpen: true } : {}),
  });
  const note =
    figure.note === undefined && figure.noteSlot !== true
      ? null
      : // A cell with a note slot draws the line filled or empty, so its height does not
        // depend on whether a transient highlight had something to say: 1.4.0 kept the
        // empty note's line on screen with `min-height: 14px` on the reserved slot
        // (`74e8fcfd:src/ui/styles.css:1962-1964`), and the host's `minH` is the same
        // floor (`opencode.d.ts:1339-1340`). An empty `ui.text` is not documented to
        // draw a line box at all, so without the floor a reserved line could measure
        // nothing and the panel would still move under the pointer that filled it.
        ui.text(figure.note ?? "", HINT, {
          key: "note",
          minH: NOTE_LINE_HEIGHT,
          lineHeight: NOTE_LINE_HEIGHT,
        });
  const label = ui.text(figure.label, HINT, { key: "label" });
  if (explanation === undefined || controls === undefined) {
    return ui.col(FIGURE, { key: figure.key }, [label, value, note]);
  }
  // The stop's name is short and its tooltip is long, as 1.4.0's trigger had it: a
  // separate `sr-only` "About the API-equivalent estimate" over the tooltip's own
  // paragraph (`74e8fcfd:src/ui/components/estimate.tsx:40`), and its visible label
  // beside the trigger rather than inside its name, so a reader heard the words once.
  // A name of the whole explanation would read a paragraph where a control's name
  // belongs; a figure 1.4.0 gave no short sentence keeps its own label, the one other
  // short name it has.
  const toggle = controls.toggle;
  return ui.col(FIGURE, { key: figure.key }, [
    label,
    ui.box(
      {
        key: "explained",
        role: "button",
        focusable: true,
        label: figure.name ?? figure.label,
        onPress: () => toggle(figure.key),
      },
      [value],
    ),
    note,
  ]);
}

/**
 * The strip above the plot: every figure a chart reports, in reading order.
 *
 * A strip with an explained figure is one focus group (`opencode.d.ts:1307-1311`),
 * because a press on the figure's stop is the only key-driven way to open its
 * explanation: one Tab stop for the strip, the arrow keys between its cells, and Space
 * opening the focused explanation. The role is `group`, so Left and Right move as well
 * — see the module's keyboard note, and Return is the key that choice costs. A strip
 * with nothing to press is a plain row, since a group of one non-control has nothing
 * to move between, and it wears no role at all: 1.4.0's summary was a role-less
 * `<div class="qg-summary">` of `<div class="qg-chart-shell__stat">` cells
 * (`74e8fcfd:src/ui/components/chart-shell.tsx:38-71`). A role there would announce a
 * set 1.4.0 never drew, and with nothing to press it is a set of one shape only.
 */
export function figuresNode(
  key: string,
  figures: readonly ChartFigure[],
  controls?: ChartFigureControls,
): UiNode | null {
  if (figures.length === 0) return null;
  const cells = figures.map((figure) => figureNode(figure, controls));
  // A strip with nothing to press is a plain row, since a group of one non-control has
  // nothing to move between — and a plain row is all 1.4.0's summary was: a `<div>` of
  // `<div class="qg-chart-shell__stat">` cells, with no role anywhere
  // (`74e8fcfd:src/ui/components/chart-shell.tsx:38-71`).
  if (controls === undefined || !figures.some((figure) => figure.title !== undefined)) {
    return ui.row(FIGURES, { key }, cells);
  }
  // The strip takes the two departures the host does report, because `helpOpen` holds
  // the explanation open through the pointer leaving it: its own hover leaving, and
  // Escape while the strip or its stop has focus (`keys`/`onKey`, `opencode.d.ts:1313-1321`).
  // 1.4.0 hid the same tooltip on pointer leave and on blur, having no key of its own.
  return ui.frame(
    { ...FIGURES, direction: "row" },
    {
      key,
      role: "group",
      focusGroup: true,
      keys: ["Escape"],
      onKey: () => controls.close(),
      onHover: (event: UiEvent) => {
        if (event.entered === false) controls.close();
      },
    },
    cells,
  );
}

/**
 * One legend entry: its swatch, a provider's mark beside it, then its figures.
 *
 * The two marks are separate clues and 1.4.0 drew both
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:290-302`): the swatch is the
 * series' own colour, which is what the bar is painted with, and the mark says
 * which provider the series is. A swatch *or* a mark would answer only one of those
 * questions, and a by-provider aggregate that has no mark keeps the empty gutter so
 * the labels stay in one column.
 */
function legendEntry(item: ChartLegendItem, control: boolean): UiNode {
  const interaction: UiBoxProps = {
    // 1.4.0's badge was a `<button aria-pressed>`
    // (`74e8fcfd:src/ui/styles.css:1838-1851`): an entry that answers the pointer is
    // a control, so it says it is one and takes focus. Neither follows from its
    // handlers — a role is declared (`opencode.d.ts:154`, `:698`) and focus is opt-in
    // (`opencode.d.ts:929-930`) — and without them a badge with a press, a name and a
    // pin was read as a plain row and skipped by Tab. A badge in a legend that takes no
    // keys is 1.4.0's `<li>` instead: an item of the list beside it
    // (`model-usage-chart.tsx:256-304`).
    ...(control ? { role: "button" as Role, focusable: true } : { role: "listitem" as Role }),
    ...(item.onPress === undefined ? {} : { onPress: item.onPress }),
    ...(item.onHover === undefined ? {} : { onHover: item.onHover }),
    ...(item.ariaLabel === undefined ? {} : { label: item.ariaLabel }),
    ...(item.selected === true ? { selected: true } : {}),
    // 1.4.0 framed a badge under the pointer and again while it was pinned
    // (`src/ui/styles.css:1838-1851`); the host draws a border only where one is
    // asked for, so the frame travels with the emphasis.
    ...(item.framed === true ? { border: "border-weak" as Color } : {}),
  };
  return ui.row(control ? LEGEND_CONTROL : LEGEND_ENTRY, { key: item.key, ...interaction }, [
    // The swatch always: it is the ink the series is drawn with.
    ui.box(SWATCH, { key: "swatch", fill: item.fill }),
    // Then the provider's mark, or the empty column that keeps the labels aligned.
    item.logoKey !== undefined
      ? ui.icon(item.logoKey, LOGO, { key: "mark" })
      : item.logoGutter === true
        ? ui.box(LOGO_GUTTER, { key: "mark-gutter" })
        : null,
    ui.text(item.label, LEGEND_LABEL, {
      key: "label",
      truncate: true,
      ...(item.help === undefined ? {} : { help: item.help }),
    }),
    item.value === undefined ? null : ui.text(item.value, LEGEND_VALUE, { key: "value" }),
  ]);
}

/**
 * The legend under a plot: one entry per series, in the chart's own order.
 *
 * 1.4.0's legend was a `<ul class="qg-legend">` of `<li>`s, each holding a
 * `<button aria-pressed>` (`74e8fcfd:src/ui/components/model-usage-chart.tsx:256-304`),
 * and both halves of that are kept, each where the host can hold it. A legend with no
 * control stays the list 1.4.0 drew, with every entry a `listitem` in it, which is the
 * one shape a `list` role may have (`opencode.d.ts:154`). A legend with controls has
 * to be a focus group — a role and a `focusable` flag name a control and make it
 * reachable, but pressing a focused control is the host's `focusGroup`
 * (`opencode.d.ts:1307-1311`) — and a focus group wearing `list` would ignore Left and
 * Right on a row, so it wears `group` and each entry is the button it was (see the
 * module's keyboard note for the Return that costs).
 *
 * The name is the caller's, because 1.4.0 named one legend and not the others: the
 * Models legend carried `aria-label={`${dimension()} series`}`
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:256-258`), while the Usage
 * chart's same `.qg-legend` was unnamed (`74e8fcfd:src/ui/components/usage-chart.tsx:273-278`).
 */
export function legendNode(
  key: string,
  items: readonly ChartLegendItem[],
  label?: string,
): UiNode | null {
  if (items.length === 0) return null;
  const control = items.some((item) => item.onPress !== undefined || item.onHover !== undefined);
  const entries = items.map((item) => legendEntry(item, control));
  const named = label === undefined ? {} : { label };
  return control
    ? ui.frame(
        { ...LEGEND, direction: "row" },
        { key, role: "group", focusGroup: true, ...named },
        entries,
      )
    : ui.row(LEGEND, { key, role: "list", ...named }, entries);
}

/**
 * One axis column beside the plot.
 *
 * The ticks are the geometry's own values, spread top to bottom: `justify`
 * `between` puts the first at the plot's top and the last at its bottom, which
 * is where an SVG tick would have landed.
 */
export function axisColumn(key: string, labels: readonly string[]): UiNode {
  return ui.col(
    AXIS,
    { key, role: "group" },
    labels.map((label, index) => ui.text(label, AXIS_TEXT, { key: `tick-${index}` })),
  );
}

/** The tick under a column: one label per column, so the axis stays aligned. */
export function tickRow(key: string, columns: readonly ChartColumn[]): UiNode {
  return ui.row(
    { ...PLOT, cols: Math.max(1, columns.length) },
    { key, role: "group" },
    columns.map((column) => ui.text(column.label, TICK_TEXT, { key: `tick-${column.key}` })),
  );
}

/** One cell of a secondary strip: a bar at this bucket's own figure, or a gap. */
export interface StripCell {
  key: string;
  /** The bar's share of the strip's height; absent draws the gap, never a zero. */
  heightPct?: number;
  fill: Color;
  /** The cell's accessible name: this bucket's figure on the second axis. */
  label: string;
}

/**
 * A secondary series under the plot, one cell per bucket.
 *
 * v1.4.0 drew this as a line on a right axis — the cache-hit rate over the token
 * bars, the API-equivalent cost over the model bars. A line is the one thing a
 * host box cannot be (`opencode.d.ts:11446-11610`), so each point becomes a bar
 * at its own value on the same fixed axis the right-hand ticks print, and a
 * bucket with no value keeps an empty cell: a gap, exactly as the line broke.
 */
export function stripRow(key: string, cells: readonly StripCell[]): UiNode {
  return ui.row(
    { ...PLOT, h: RATE_HEIGHT, cols: Math.max(1, cells.length) },
    { key, role: "group" },
    cells.map((cell) =>
      ui.col(
        { key: `${cell.key}-cell`, grow: 1, h: RATE_HEIGHT, justify: "end", gap: 0, minW: 0 },
        { role: "img", label: cell.label },
        [
          cell.heightPct === undefined
            ? null
            : ui.box({
                key: `${cell.key}-bar`,
                w: percentSize(BAR_WIDTH_PCT),
                h: percentSize(cell.heightPct),
                radius: 1,
                fill: cell.fill,
              }),
        ],
      ),
    ),
  );
}

/**
 * One column: its bars stacked from the bottom, wrapped in the tooltip they open.
 *
 * A model lists its bars bottom-to-top, the way both geometry modules build
 * them, while a column's children are laid out top to bottom — so the list is
 * reversed here, once, rather than in every chart's model.
 */
export function columnNode(column: ChartColumn): UiNode {
  const trigger = ui.col(
    { key: `${column.key}-bars`, grow: 1, h: PLOT_HEIGHT, justify: "end", gap: 0, minW: 0 },
    {
      role: "img",
      label: column.ariaLabel,
    },
    [...column.bars].reverse().map((bar) => barNode(bar)),
  );
  return tooltipNode(`tip-${column.key}`, trigger, column.head, column.details);
}

/**
 * The lines a tooltip shows: the head row, then one per detail.
 *
 * The head row is the tooltip's title — the bucket and its exact total — and each
 * detail is one label/figure line, which is exactly what 1.4.0's `<output>`
 * carried (`74e8fcfd:src/ui/components/usage-chart.tsx:498`). A chart that opens
 * one tooltip over its whole plot (the Analytics range chart) builds the same
 * lines, so the rows are written once.
 */
export function tooltipLines(
  key: string,
  head: ChartDetail | undefined,
  details: readonly ChartDetail[],
): (UiNode | null)[] {
  const lines: (UiNode | null)[] = [];
  if (head !== undefined) {
    lines.push(
      ui.row(TOOLTIP_ROW, { key: `head-${head.key}` }, [
        ui.text(head.label, LABEL, { key: "label", grow: 1, truncate: true }),
        ui.text(head.value, VALUE, { key: "value" }),
      ]),
    );
  }
  for (const detail of details) {
    lines.push(
      ui.row(TOOLTIP_ROW, { key: detail.key }, [
        detail.swatch === undefined
          ? null
          : ui.box(detail.swatch.mark === "line" ? SWATCH_LINE : SWATCH, {
              key: "swatch",
              ...(detail.swatch.mark === "outline"
                ? { border: "border-weak" as Color }
                : { fill: detail.swatch.fill }),
            }),
        ui.text(detail.label, LABEL, { key: "label", grow: 1, truncate: true }),
        ui.text(detail.value, VALUE, {
          key: "value",
          ...(detail.title === undefined ? {} : { help: detail.title }),
        }),
        // The second column keeps its own ink, size and help, so a muted estimate
        // stays muted beside a count read in the text ink, and the one word longer
        // than an estimate keeps the size 1.4.0 gave it (`styles.css:2029-2050`).
        detail.trailing === undefined
          ? null
          : ui.text(
              detail.trailing.value,
              {
                ...VALUE,
                color: detail.trailing.color ?? "text-strong",
                ...(detail.trailing.size === undefined ? {} : { size: detail.trailing.size }),
              },
              {
                key: "trailing",
                ...(detail.trailing.title === undefined ? {} : { help: detail.trailing.title }),
              },
            ),
      ]),
    );
  }
  return lines;
}

/**
 * A trigger and the lines the tooltip shows over it.
 *
 * The head row is the tooltip's title — the bucket and its exact total — and
 * each detail is one label/figure line, which is exactly what 1.4.0's
 * `<output>` carried (`74e8fcfd:src/ui/components/usage-chart.tsx:498`).
 */
export function tooltipNode(
  key: string,
  trigger: UiNode,
  head: ChartDetail | undefined,
  details: readonly ChartDetail[],
): UiNode {
  return ui.tooltip({ key, side: "top", align: "center" }, [
    trigger,
    ui.col(PREVIEW_CARD, { key: `${key}-body` }, tooltipLines(key, head, details)),
  ]);
}

export interface ChartFrameInput {
  key: string;
  title: string;
  /** Controls the page owns and places beside the heading, as v1.4.0 did. */
  actions?: readonly UiNode[];
  figures: readonly ChartFigure[];
  /**
   * The view's own record of which explanation is open, when it has one.
   *
   * A figure that explains itself is a stop only with this beside it: the press that
   * opens the explanation lands in the view's state, and the frame draws whatever that
   * state says. A frame given no controls draws no explained stop, because a control
   * nothing operates is a Tab stop that does nothing.
   */
  figureControls?: ChartFigureControls;
  /** The plot, its axes and anything else between the figures and the legend. */
  body: UiNode;
  legend?: readonly ChartLegendItem[];
  /**
   * The legend's own accessible name, when 1.4.0 gave it one.
   *
   * Only the Models legend carried a name — `${dimension} series`
   * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:256-258`) — while the Usage
   * chart's `.qg-legend` was unnamed
   * (`74e8fcfd:src/ui/components/usage-chart.tsx:273-278`), so a frame given none draws
   * the unnamed legend that chart drew.
   */
  legendLabel?: string;
  /** The range's last instant, when the axis' final bucket carries no label. */
  caption?: string;
  /** A qualification the plot cannot show, such as late descendant traffic. */
  note?: string;
  /** Replaces the plot when the range has nothing to draw. */
  empty?: string;
}

/**
 * One chart: heading row, bordered panel, figures, plot, legend, caption.
 *
 * The structure is v1.4.0's `ChartShell` (`chart-shell.tsx:70-106`) in host
 * nodes: a heading role on the title, the panel as the one raised surface, and
 * the legend beneath the plot where the aside column used to sit.
 */
export function chartFrame(input: ChartFrameInput): UiNode {
  const panel: (UiNode | null)[] = [
    figuresNode(
      `${input.key}-figures`,
      input.figures,
      ...(input.figureControls === undefined ? [] : [input.figureControls]),
    ),
  ];
  if (input.empty !== undefined && input.empty.length > 0) {
    panel.push(
      ui.col(EMPTY, { key: `${input.key}-empty` }, [ui.text(input.empty, NOTE, { key: "text" })]),
    );
  } else {
    panel.push(input.body);
    panel.push(legendNode(`${input.key}-legend`, input.legend ?? [], input.legendLabel));
    if (input.caption !== undefined && input.caption.length > 0) {
      panel.push(ui.text(input.caption, HINT, { key: `${input.key}-caption` }));
    }
    if (input.note !== undefined && input.note.length > 0) {
      panel.push(ui.text(input.note, NOTE, { key: `${input.key}-note` }));
    }
  }
  const head: (UiNode | null)[] = [
    ui.text(input.title, TITLE, { key: "title", role: "heading", grow: 1, truncate: true }),
  ];
  for (const action of input.actions ?? []) head.push(action);
  return ui.col(CHART, { key: input.key }, [
    ui.row(HEAD, { key: `${input.key}-head` }, head),
    ui.col(PANEL, { key: `${input.key}-panel` }, panel),
  ]);
}

/**
 * The chrome half of a frame: the part a chart's own model already carries.
 *
 * A chart model that knows its title, its figures, its caption and its empty
 * sentence already has everything the frame's head and panel need, so the frame
 * takes them from it rather than asking the caller to spell each one twice.
 */
export type ChartChrome = Pick<ChartFrameInput, "key" | "title" | "figures"> & {
  caption?: string;
  empty?: string;
};

/**
 * The frame around a chart whose own model carries the chrome.
 *
 * It is `chartFrame` with the parts a model can answer for itself filled in, so a
 * chart's render ends in one call over its own model rather than in a transcript of
 * the model's fields — the caption and the empty sentence cannot be dropped by
 * forgetting to pass them.
 */
export function modelChartFrame(input: {
  /** The chart's own model, as far as the frame is concerned. */
  chrome: ChartChrome;
  body: UiNode;
  legend?: readonly ChartLegendItem[];
  /** As `chartFrame`'s: the legend's own name, which only the Models legend had. */
  legendLabel?: string;
  actions?: readonly UiNode[];
  /** As `chartFrame`'s: the view's record of which explanation is open. */
  figureControls?: ChartFigureControls;
}): UiNode {
  const { chrome } = input;
  return chartFrame({
    key: chrome.key,
    title: chrome.title,
    figures: chrome.figures,
    body: input.body,
    ...(input.legend === undefined ? {} : { legend: input.legend }),
    ...(input.legendLabel === undefined ? {} : { legendLabel: input.legendLabel }),
    ...(input.actions === undefined ? {} : { actions: input.actions }),
    ...(input.figureControls === undefined ? {} : { figureControls: input.figureControls }),
    ...(chrome.caption === undefined ? {} : { caption: chrome.caption }),
    ...(chrome.empty === undefined ? {} : { empty: chrome.empty }),
  });
}

/** The plot row: the left axis, the columns, the right axis. */
export function plotRow(
  key: string,
  leftAxis: UiNode | null,
  columns: readonly ChartColumn[],
  rightAxis: UiNode | null,
): UiNode {
  return ui.row(AXIS_ROW, { key }, [
    leftAxis,
    ui.row(
      { ...PLOT, cols: Math.max(1, columns.length) },
      { key: `${key}-columns`, role: "group" },
      columns.map((column) => columnNode(column)),
    ),
    rightAxis,
  ]);
}

/** One axis' caption above the plot: "TOKEN USAGE", "CACHE HIT RATE". */
export function axisTitles(key: string, left: string, right: string | undefined): UiNode {
  return ui.row({ gap: 8, align: "center" }, { key, role: "group" }, [
    ui.text(left, AXIS_TEXT, { key: "left", grow: 1 }),
    right === undefined ? null : ui.text(right, AXIS_TEXT, { key: "right" }),
  ]);
}

export { AXIS_ROW, PLOT, TICK_TEXT };
