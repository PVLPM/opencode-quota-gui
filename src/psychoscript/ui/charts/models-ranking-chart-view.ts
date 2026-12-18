/**
 * The Models and model-detail range chart as a host surface: the figure, the hit
 * columns over it, the legend that emphasises a series, and the tooltip.
 *
 * v1.4.0 drew the plot as live DOM and moved a tooltip inside it on every pointer
 * move (`74e8fcfd:src/ui/components/model-usage-chart.tsx:319-680`), because a
 * renderer could. The host draws no lines, so the figure is one image —
 * `Images.FromSvg` (`opencode.d.ts:10687`), decoded off the UI thread — shown in a
 * surface (`ui.surface`, `opencode.d.ts:1973-2106`). An image costs a decode, so the
 * figure is built once per payload and kept: a pointer move changes the inspection
 * and the tooltip, never the image.
 *
 * A legend badge does change the picture — v1.4.0 quieted every series but the
 * emphasised one, and quieted the cost line with them
 * (`src/ui/styles.css:1370-1372`, `:1994-2001`) — so the view holds two figures per
 * payload: the quiet one, and the one drawn for the series a badge has emphasised,
 * with the breakdown's own selection inside it. They are swapped on the arrival and
 * departure edges a badge reports and never on a move; both are freed when the
 * payload moves, after their replacements exist.
 *
 * What 1.4.0 built as real `<button>`s over the plot is the same here: one
 * transparent, focusable box per bucket, pinned inside the figure's own box, each
 * carrying v1.4.0's whole-bucket name. A box reports the pointer's arrival and
 * departure and a press (`opencode.d.ts:939-940`), which is the entering, leaving
 * and activating a button answered; what it does not report is focus arriving, so a
 * press is what inspects a bucket from the keyboard. For the same reason a badge's
 * emphasis comes from the pointer and from the pin, not from focus, and 1.4.0's
 * click-anywhere that dropped a pin has no host event to answer: a press on the plot
 * or on the pinned badge itself clears it.
 *
 * The keyboard contract is `focusGroup`'s, one group per set of controls
 * (`opencode.d.ts:1307-1311`): a Tab stop reaches the buckets or the legend and then
 * stops, the arrow keys move between the controls inside, Home and End go to the
 * ends, typing moves to the first control whose label starts with it, and Space — or
 * Return, in a `list` — presses the focused one. So a Tab, a few arrows and a Space
 * inspect a bucket, and no node of this chart takes a key of its own.
 *
 * v1.4.0 had no arrow-key walk on this chart: `nextInspectionIndex`
 * (`src/ui/chart-inspection.ts:56`) was the Session chart's and the Usage window's,
 * and `ModelUsageChart` had no `onKeyDown` at all. The arrows here are the host's
 * movement inside a group, not an inspection order this module computes.
 *
 * One thing v1.4.0 gave a screen reader is gone, and this is the trade. Beside the
 * plot it kept an `sr-only` table (`74e8fcfd:src/ui/components/model-usage-chart.tsx:693-727`):
 * a caption, a header per ranked series with an API-equivalent and a total column,
 * and one row per bucket whose row header was the bucket's own tick — so a reader
 * could move by row and by column, and hear a zero where a series had no usage. The
 * host's role list has no table, row or cell in it (`opencode.d.ts:154`: `none`,
 * `group`, `region`, `button`, `link`, `switch`, `checkbox`, `radio`, `tab`, `list`,
 * `listitem`, `heading`, `img`, `status`, `timer`, `alert`), so a table cannot be
 * described even as an empty structure. What is left is the nearest true thing: one
 * list per chart, named `${title} buckets` as 1.4.0's hit list was
 * (`model-usage-chart.tsx:592-596`), and one control per bucket whose name is that
 * bucket's row in full — the printed range, the exact total, each series' `N tokens,
 * cost` in rank order, then the aggregate's estimate. A reader therefore still hears
 * every figure of a bucket in one stop, but cannot move by series, and a series with
 * no usage in a bucket has no words in the name at all rather than a printed zero.
 *
 * The tooltip is one surface over the plot rather than a floating `<output>` the
 * chart positioned itself: `tooltip-layout.ts` measured the DOM to flip and clamp,
 * and a host places its own tooltips (`opencode.d.ts:4301-4400`), so the content is
 * what 1.4.0's output held — with the swatch each row was drawn with — and the
 * position is the host's.
 */

import { PREVIEW_CARD } from "../design.js";
import type { ChartDetail } from "./chart-frame.js";
import {
  type ChartLegendItem,
  createFigureState,
  modelChartFrame,
  tooltipLines,
} from "./chart-frame.js";
import {
  type ModelBucketReading,
  type ModelChartLegendItem,
  type ModelSeriesInspection,
  type ModelUsageChartModel,
  modelChartVariant,
  renderModelUsageChartSvg,
} from "./models-ranking-chart.js";
import {
  CHART_OVERLAY,
  chartFigureBox,
  createSvgChartImages,
  FIGURE_SURFACE,
} from "./svg-chart-surface.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * A hit column's fill.
 *
 * v1.4.0 gave the columns `background: transparent` and said why: the active bucket
 * is communicated by the tooltip alone, never by a full-height hover column that
 * could read as a crosshair (`74e8fcfd:src/ui/styles.css:1302-1324`). A paint with
 * no alpha keeps the box's own area hit-testable without drawing anything.
 */
const HIT_FILL: Color = "#00000000";

/** One hit column: the bucket's own share of the plot, from its baseline up. */
const HIT: UiBoxProps = Object.freeze<UiBoxProps>({
  w: "full",
  h: "full",
  fill: HIT_FILL,
  focusable: true,
});

const TOOLTIP: UiTooltipProps = Object.freeze<UiTooltipProps>({
  side: "top",
  align: "center",
});

/** What one frame adds to the model: the page's controls and the breakdown's view. */
export interface ModelUsageChartRenderOptions {
  /**
   * The page's own controls, beside the heading.
   *
   * v1.4.0's Models page put its Provider/Model switch there
   * (`74e8fcfd:src/ui/views/models.tsx:139-160`), inside the chart's own actions
   * slot rather than beside the chart, so the control travelled with the frame.
   */
  actions?: readonly UiNode[];
  /**
   * The slice the breakdown is inspecting inside the emphasised series.
   *
   * It is a frame input rather than view state: the selection belongs to the rows
   * beside the chart, and the chart only draws it.
   */
  inspection?: ModelSeriesInspection;
}

export interface ModelUsageChartViewOptions {
  /** The host's image cache, from `ctx.GetService("Images")`. */
  readonly images: ImagesService;
  /** Asks the host to draw again, when the inspected bucket moved. */
  readonly fire: () => void;
}

export interface ModelUsageChartView {
  /** Draws the figure, its hit columns, its legend and the tooltip for one model. */
  render(model: ModelUsageChartModel, options?: ModelUsageChartRenderOptions): UiNode;
  /**
   * The pointer entered a legend entry, or left it.
   *
   * v1.4.0 emphasised a series while the pointer was over its badge and cleared it
   * on the way out (`74e8fcfd:src/ui/components/model-usage-chart.tsx:216-222`),
   * which is one rebuild of the figure per arrival and one per departure — never
   * one per frame, because a badge reports the edge and not the movement.
   */
  hover(seriesKey: string | undefined): void;
  /** Presses a badge: pins its series, or unpins it when it was already pinned. */
  togglePinned(seriesKey: string): void;
  /** Clears the pin, which a press on the plot does, as 1.4.0's chart did. */
  clearPinned(): void;
  /** The series emphasised right now: the pointer's, or the pinned one. */
  emphasis(): string | undefined;
  /** The bucket the pointer or the keyboard is inspecting, for a test. */
  inspected(): number | undefined;
  /** Frees the images the view holds. */
  dispose(): void;
}

/** The two things a bucket's hit box reports, and what it reads before it does. */
interface HitControls {
  /** Reads the bucket at `index`, or clears the reading with `undefined`. */
  inspect(index: number | undefined): void;
  /** The bucket being read right now, so a departure of another one changes nothing. */
  inspected(): number | undefined;
  /** Drops a pinned badge, which a press on the plot does on its way in. */
  clearPinned(): void;
  /**
   * Closes an open explanation, which the same press does.
   *
   * 1.4.0's tooltip hid on the pointer leaving its trigger, and that press is the
   * plot's own departure from the strip: the frame cannot see a press inside its body,
   * so the view that draws the hit columns closes the explanation beside the pin.
   */
  closeExplanation(): void;
}

/**
 * One bucket's hit box: its whole-bucket name, its pointer edges and its press.
 *
 * The pointer's arrival inspects the bucket and its departure clears it, which is
 * 1.4.0's `onPointerEnter` on a bucket and `onPointerLeave` on their container; only
 * the departure of the inspected one clears, so moving between columns is one
 * reading after another, not a blank frame. A press is the keyboard's way in — a box
 * has no focus event to answer — and it dismisses a pinned badge on the way, which
 * is what 1.4.0's chart-wide click did (`model-usage-chart.tsx:319-325`).
 *
 * The box says it is a button, because it takes a press and it does something with
 * it: `role` is declared (`opencode.d.ts:154`, `:698`) and focus is opt-in
 * (`opencode.d.ts:929-930`), so without the two a Tab reached an unnamed nothing.
 */
function hitSlot(reading: ModelBucketReading, index: number, controls: HitControls): UiNode {
  return ui.box(
    HIT,
    {
      key: `${reading.key}-hit`,
      label: reading.ariaLabel,
      role: "button",
      onHover: (event: UiEvent) => {
        if (event.entered !== false) controls.inspect(index);
        else if (controls.inspected() === index) controls.inspect(undefined);
      },
      onPress: () => {
        controls.clearPinned();
        controls.closeExplanation();
        controls.inspect(index);
      },
    },
    [],
  );
}

/** What a badge reads and what it reports: the emphasis its pointer and press set. */
interface BadgeControls {
  /** The series emphasised right now: the pointer's, or the pinned one. */
  emphasis(): string | undefined;
  /** The series a press has pinned, if any. */
  pinned(): string | undefined;
  /** The series the pointer is over right now, which is what a departure compares. */
  hovered(): string | undefined;
  /** The pointer over a badge, or `undefined` when it leaves the one it was on. */
  hover(seriesKey: string | undefined): void;
  /** A press on a badge: pin it, or release it. */
  togglePinned(seriesKey: string): void;
}

/**
 * One legend badge: its ink, its figures and the emphasis its pointer and press set.
 *
 * v1.4.0 built one `<button>` per ranked series: a swatch at the series' own ink,
 * its label, its total, a hover that emphasised it, a press that pinned it and a
 * provider's own mark when the grouping was by provider
 * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:176-232`). The swatch here is
 * the exact `#RRGGBBAA` the figure paints the segment with, so the badge and the bar
 * can never disagree; a box has no focus event, so the pin is also how the keyboard
 * emphasises a series.
 */
function legendBadge(item: ModelChartLegendItem, controls: BadgeControls): ChartLegendItem {
  return {
    key: item.key,
    label: item.label,
    fill: item.fill,
    framed: controls.emphasis() === item.seriesKey,
    selected: controls.pinned() === item.seriesKey,
    ...(item.value === undefined ? {} : { value: item.value }),
    ...(item.logoKey === undefined ? {} : { logoKey: item.logoKey }),
    ...(item.logoGutter === undefined ? {} : { logoGutter: item.logoGutter }),
    ...(item.help === undefined ? {} : { help: item.help }),
    ...(item.ariaLabel === undefined ? {} : { ariaLabel: item.ariaLabel }),
    onHover: (event: UiEvent) => {
      if (event.entered === false) {
        // Only the badge the pointer was last over clears, so moving between two
        // badges is one emphasis after another rather than a quiet frame.
        if (controls.hovered() === item.seriesKey) controls.hover(undefined);
        return;
      }
      controls.hover(item.seriesKey);
    },
    onPress: () => controls.togglePinned(item.seriesKey),
  };
}

/**
 * The figure's box: the surface at the figure's own shape, with the columns over it.
 *
 * The box is the figure's own aspect (`chartFigureBox`), so a proportional fit fills
 * it exactly at every width the panel takes and an inset in the figure's own units
 * lands on the drawing. A box of any other shape letterboxes the image, and the
 * columns would sit beside the bars they name.
 */
function figurePlot(model: ModelUsageChartModel, image: ImageId | null, hits: UiNode): UiNode {
  return ui.box({ ...chartFigureBox(model.size), key: `${model.key}-plot` }, [
    ui.surface({
      key: `${model.key}-figure`,
      ...(image === null ? {} : { image }),
      ...FIGURE_SURFACE,
      label: model.label,
    }),
    hits,
  ]);
}

/**
 * The plot wrapped in the reading it opens: v1.4.0's `<output>`, as a surface.
 *
 * The reading is the tooltip — it opens while a column is inspected and never on a
 * bare hover of the plot's frame — and its rows are `tooltipLines`, the same writer
 * the per-column charts use.
 */
function readingTooltip(
  key: string,
  plot: UiNode,
  reading: { head?: ChartDetail; details: readonly ChartDetail[] } | undefined,
): UiNode {
  const open = reading !== undefined;
  const card = ui.col(PREVIEW_CARD, { key: `${key}-tooltip-body` }, [
    ...tooltipLines(key, reading?.head, reading?.details ?? []),
  ]);
  return ui.tooltip({ key: `${key}-tooltip`, ...TOOLTIP, open, disabled: !open }, [plot, card]);
}

/**
 * One chart's lifetime: the figures it holds, the image drawn from them, and the
 * bucket the pointer or the keyboard is inspecting.
 */
export function createModelUsageChartView(
  options: ModelUsageChartViewOptions,
): ModelUsageChartView {
  const images = createSvgChartImages(options.images);
  let active: number | undefined;
  let hovered: string | undefined;
  let pinned: string | undefined;
  /**
   * The emphasised figure the payload last drew, and whose payload it was.
   *
   * A badge the pointer has left can be entered again, and re-entering one it just
   * left should cost a node and not a decode — so the emphasised figure stays until
   * the payload itself moves, which is when both figures are freed.
   */
  let emphasisedFigure: { version: string; key: string } | undefined;

  /** The figures' explanations: one open at a time, and a press on a stop toggles it. */
  const figures = createFigureState(options.fire);

  /** The series the figure is drawn with emphasised, if any. */
  const emphasisOf = (): string | undefined => hovered ?? pinned;

  const inspect = (index: number | undefined): void => {
    if (active === index) return;
    active = index;
    options.fire();
  };

  const togglePinned = (seriesKey: string): void => {
    if (pinned === seriesKey) {
      pinned = undefined;
      // 1.4.0 also cleared the transient sources, so pressing a pinned badge again
      // visibly resets the bars instead of leaving a hover in place.
      if (hovered === seriesKey) hovered = undefined;
    } else pinned = seriesKey;
    options.fire();
  };

  const clearPinned = (): void => {
    if (pinned === undefined) return;
    pinned = undefined;
    options.fire();
  };

  const hover = (seriesKey: string | undefined): void => {
    if (hovered === seriesKey) return;
    hovered = seriesKey;
    options.fire();
  };

  /** Forgets what the last payload left on screen: the reading, the pointer and the pin. */
  const forget = (): void => {
    active = undefined;
    hovered = undefined;
    pinned = undefined;
    emphasisedFigure = undefined;
    figures.forget();
  };

  const hits: HitControls = {
    inspect,
    inspected: () => active,
    clearPinned,
    closeExplanation: () => figures.close(),
  };
  const badges: BadgeControls = {
    emphasis: emphasisOf,
    pinned: () => pinned,
    hovered: () => hovered,
    hover,
    togglePinned,
  };

  /**
   * The hit columns: one transparent box per bucket, inside the plot's own inset.
   *
   * 1.4.0 positioned each button by hand — `slotHitStyle(plot, slotX(index), slot)`
   * inside a container inset by `plotInsetStyle` (`74e8fcfd:src/ui/chart-layout.ts:5-27`)
   * — so every weight below is the figure's own chart units: the plot's margins above
   * and below, its two axis columns beside, and one column per bucket between them.
   * `grow` is the host's share of a stack's free space, so the five weights divide the
   * figure's box exactly and no measurement of the fitted image is needed.
   *
   * The columns are one focus group, because pressing a focused control is the host's
   * `focusGroup` and only a frame sets it (`opencode.d.ts:1307-1311`). 1.4.0's
   * container carried a whole-bucket name — `<ul class="qg-chart__hits"
   * aria-label="${title} buckets">` of `<li tabIndex={0}>`s
   * (`74e8fcfd:src/ui/components/model-usage-chart.tsx:591-614`) — which is kept, as is
   * the one Tab stop for the row. The role is `group` and not the `<ul>`'s `list`,
   * because these buckets are a row: `opencode.d.ts:1308` moves a `list` group on Up
   * and Down only, and adds Left and Right "otherwise", while Space presses the focused
   * control and "in a list Return does too" — no role the host offers gives both, so
   * Left and Right win and Return is the key this costs (see the note in
   * `chart-frame.ts`). A `<li>` is not an item of a group, so the buckets are the
   * buttons `hitSlot` draws rather than list items.
   */
  const hitColumns = (model: ModelUsageChartModel): UiNode => {
    const plot = model.geometry.plot;
    const columns = model.readings.map((reading, index) => hitSlot(reading, index, hits));
    return ui.frame(
      CHART_OVERLAY,
      // The one list the buckets live in, named as v1.4.0 named it
      // (`74e8fcfd:src/ui/components/model-usage-chart.tsx:592-596`): it is what a reader
      // lands in, and it says which chart's buckets they are.
      {
        key: `${model.key}-hits`,
        role: "group",
        focusGroup: true,
        label: `${model.title} buckets`,
      },
      [
        ui.col({ key: `${model.key}-insets`, w: "full", h: "full", align: "stretch" }, [
          ui.box({ key: "above-plot", grow: plot.top }),
          ui.row({ key: "plot-band", grow: plot.height, align: "stretch", gap: 0 }, [
            ui.box({ key: "left-axis", grow: plot.left }),
            ui.row(
              { key: `${model.key}-columns`, grow: plot.width, gap: 0 },
              { cols: Math.max(1, columns.length) },
              columns,
            ),
            ui.box({ key: "right-axis", grow: model.size.width - plot.right }),
          ]),
          ui.box({ key: "below-plot", grow: model.size.height - plot.bottom }),
        ]),
      ],
    );
  };

  return {
    render(model, input = {}) {
      // As the usage chart's: an explanation belongs to the payload whose text it
      // opened over, so a range that moved closes it instead of re-opening a tooltip
      // nobody pressed with new words in it.
      figures.draw(model.version);
      // A range with no bucket draws its own sentence and no plot, so no figure is
      // built and no image is decoded for it.
      const empty = model.empty !== undefined;
      const emphasis = emphasisOf();
      const inspection = input.inspection;
      const quiet = `${model.version}|quiet`;
      // At most two figures per payload: the quiet one, and the one drawn for the
      // emphasised series with the breakdown's selection inside it. Leaving a badge
      // is free once either has been decoded, which is what keeps a pointer's
      // arrival and departure off the decode path.
      const emphasised = `${model.version}|${modelChartVariant(emphasis, inspection)}`;
      let shown = empty ? null : images.image(quiet, () => renderModelUsageChartSvg(model));
      if (empty) {
        images.retain([]);
      } else if (emphasis !== undefined) {
        shown = images.image(emphasised, () =>
          renderModelUsageChartSvg(model, emphasis, inspection),
        );
        emphasisedFigure = { version: model.version, key: emphasised };
        images.retain([quiet, emphasised]);
      } else {
        images.retain(
          emphasisedFigure?.version === model.version ? [quiet, emphasisedFigure.key] : [quiet],
        );
      }
      const reading = active === undefined ? undefined : model.readings[active];
      return modelChartFrame({
        chrome: model,
        body: readingTooltip(model.key, figurePlot(model, shown, hitColumns(model)), reading),
        legend: model.legend.map((item) => legendBadge(item, badges)),
        // 1.4.0 named this legend and no other: `<ul class="qg-legend"
        // aria-label={`${dimension()} series`}>`
        // (`74e8fcfd:src/ui/components/model-usage-chart.tsx:256-258`). The Usage
        // chart's legend was unnamed (`74e8fcfd:src/ui/components/usage-chart.tsx:273-278`).
        legendLabel: `${model.dimension} series`,
        figureControls: figures,
        ...(input.actions === undefined ? {} : { actions: input.actions }),
      });
    },
    hover,
    togglePinned,
    clearPinned,
    emphasis: emphasisOf,
    inspected() {
      return active;
    },
    dispose() {
      images.dispose();
      forget();
    },
  };
}
