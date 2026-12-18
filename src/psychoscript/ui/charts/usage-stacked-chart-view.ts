/**
 * The Analytics range chart as a host surface: the figure, the hit columns over it,
 * and the tooltip.
 *
 * v1.4.0 drew the plot as live DOM and moved a tooltip inside it on every pointer
 * move (`74e8fcfd:src/ui/components/usage-chart.tsx:390-540`), because a renderer
 * could. The host draws no lines, so the figure is one image —
 * `Images.FromSvg` (`opencode.d.ts:10687`), decoded off the UI thread — shown in a
 * surface (`ui.surface`, `opencode.d.ts:1973-2106`). An image costs a decode, so the
 * figure is built once per payload and kept: a pointer move changes the inspection
 * and the tooltip, never the image.
 *
 * A legend badge does change the picture — v1.4.0 dimmed every series but the
 * emphasised one in the figure itself (`src/ui/styles.css:1370-1372`) — so the view
 * holds two figures per payload: the quiet one, and the one drawn for the category a
 * badge has emphasised. They are swapped on the arrival and departure edges a badge
 * reports and never on a move; both are freed when the payload moves, after their
 * replacements exist.
 *
 * What 1.4.0 built as real `<button>`s over the plot is the same here: one
 * transparent, focusable box per bucket, laid out over that bucket's own slot of
 * the plot, each carrying v1.4.0's whole-bucket accessible name. A box reports the
 * pointer's arrival and departure and a press (`opencode.d.ts:939-940`), which is
 * the entering, leaving and activating a button answered; what it does not report is
 * focus arriving, so a press is what inspects a bucket from the keyboard. For the
 * same reason a badge's emphasis comes from the pointer and from the pin, not from
 * focus, and 1.4.0's click-anywhere-on-the-document that dropped a pin has no host
 * event to answer: a press on the plot or on the pinned badge itself clears it.
 *
 * The keyboard contract is `focusGroup`'s, one group per set of controls
 * (`opencode.d.ts:1307-1311`): a Tab stop reaches the plot's buckets or the legend
 * and then stops, the arrow keys move between the controls inside, Home and End go
 * to the ends, and Space — or Return, in a `list` — presses the focused one. So a
 * Tab, three arrows and a Space inspect a bucket, and no node of this chart takes a
 * key of its own.
 *
 * v1.4.0 had no arrow-key walk on this chart: `nextInspectionIndex`
 * (`src/ui/chart-inspection.ts:56`) was the Session chart's and the Usage window's,
 * and `UsageChart` had no `onKeyDown` at all. The arrows here are the host's
 * movement inside a group, not an inspection order this module computes.
 *
 * The tooltip is one surface over the plot rather than a floating `<output>` the
 * chart positions itself: `tooltip-layout.ts` measured the DOM to flip and clamp,
 * and a host places its own tooltips (`opencode.d.ts:4301-4400`), so the content is
 * what 1.4.0's output held — with the swatch each row was drawn with — and the
 * position is the host's.
 */

import type { TokenStack } from "../../../contracts/dashboard.js";
import { plotInsetShares } from "../../../ui/plot-rect.js";
import { PREVIEW_CARD } from "../design.js";
import {
  type ChartLegendItem,
  chartFrame,
  createFigureState,
  tooltipLines,
} from "./chart-frame.js";
import {
  CHART_OVERLAY,
  chartFigureBox,
  createSvgChartImages,
  FIGURE_SURFACE,
} from "./svg-chart-surface.js";
import {
  renderUsageStackedSvg,
  type UsageBucketReading,
  type UsageStackedChartModel,
} from "./usage-stacked-chart.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * A hit column's fill.
 *
 * v1.4.0 gave the buttons `background: transparent` and said why: the active bucket
 * is communicated by the tooltip alone, never by a full-height hover column that
 * could read as a crosshair (`74e8fcfd:src/ui/styles.css:1294-1324`). A paint with
 * no alpha keeps the box's own area hit-testable without drawing anything.
 */
const HIT_FILL: Color = "#00000000";

/** One hit column: the bucket's own share of the plot, from its baseline up. */
const HIT: UiBoxProps = Object.freeze<UiBoxProps>({
  h: "full",
  fill: HIT_FILL,
  focusable: true,
});

const TOOLTIP: UiTooltipProps = Object.freeze<UiTooltipProps>({
  side: "top",
  align: "center",
});

export interface UsageStackedChartViewOptions {
  /** The host's image cache, from `ctx.GetService("Images")`. */
  readonly images: ImagesService;
  /** Asks the host to draw again, when the inspected bucket moved. */
  readonly fire: () => void;
  /**
   * The inspected bucket changed, or the chart's inspection ended.
   *
   * v1.4.0's home chart reported the selected project when a bucket's pointer
   * arrived (`74e8fcfd:src/ui/components/usage-chart.tsx:470-475`) and reported
   * nothing when the hit surface was left (`:458-461`), which is what kept the
   * project row emphasised while the pointer walked the plot. The order the
   * chart's own state changes in is this callback's: it runs before the redraw,
   * so the frame that draws the new reading already sees the caller's select.
   */
  readonly onInspect?: (index: number | undefined) => void;
}

export interface UsageStackedChartView {
  /** Draws the figure, its hit columns, its legend and the tooltip for one model. */
  render(model: UsageStackedChartModel): UiNode;
  /**
   * The pointer entered a legend entry, or left it.
   *
   * v1.4.0 emphasised a category while the pointer was over its badge and cleared
   * it on the way out (`74e8fcfd:src/ui/components/usage-chart.tsx:106-140`),
   * which is one rebuild of the figure per arrival and one per departure — never
   * one per frame, because a badge reports the edge and not the movement.
   */
  hover(category: keyof TokenStack | undefined): void;
  /** Presses a badge: pins its category, or unpins it when it was already pinned. */
  togglePinned(category: keyof TokenStack): void;
  /** Clears the pin, which a press on the plot does, as 1.4.0's chart did. */
  clearPinned(): void;
  /** The category emphasised right now: the pointer's, or the pinned one. */
  emphasis(): keyof TokenStack | undefined;
  /** The bucket the pointer or the keyboard is inspecting, for a test. */
  inspected(): number | undefined;
  /** Frees the images the view holds. */
  dispose(): void;
}

/** A share of a box, as the length the host reads. */
function percent(value: number): `${number}%` {
  return `${Number.isFinite(value) ? value : 0}%`;
}

/**
 * One chart's lifetime: the figure it holds, the image it was decoded into, and the
 * bucket the pointer or the keyboard is inspecting.
 */
export function createUsageStackedChartView(
  options: UsageStackedChartViewOptions,
): UsageStackedChartView {
  const images = createSvgChartImages(options.images);
  let active: number | undefined;
  let hovered: keyof TokenStack | undefined;
  let pinned: keyof TokenStack | undefined;
  /**
   * The emphasised figure the payload last drew, and whose payload it was.
   *
   * A badge the pointer has left can be entered again, and re-entering one it just
   * left should cost a node and not a decode — so the emphasised figure stays
   * until the payload itself moves, which is when both figures are freed.
   */
  let emphasisedFigure: { version: string; key: string } | undefined;

  /** The figures' explanations: one open at a time, and a press on a stop toggles it. */
  const figureControls = createFigureState(options.fire);

  /** The category the figure is drawn with emphasised, if any. */
  const emphasisOf = (): keyof TokenStack | undefined => hovered ?? pinned;

  const inspect = (index: number | undefined): void => {
    if (active === index) return;
    active = index;
    // The caller's select first: the redraw below is the frame that draws it
    // (`74e8fcfd:src/ui/components/usage-chart.tsx:470-490`).
    options.onInspect?.(index);
    options.fire();
  };

  /** Presses a badge: the pin, and the pointer's own emphasis if it was on it. */
  const togglePinned = (category: keyof TokenStack): void => {
    if (pinned === category) {
      pinned = undefined;
      // 1.4.0 also cleared the transient sources, so pressing a pinned badge again
      // visibly resets the bars instead of leaving a hover in place.
      if (hovered === category) hovered = undefined;
    } else pinned = category;
    options.fire();
  };

  const clearPinned = (): void => {
    if (pinned === undefined) return;
    pinned = undefined;
    options.fire();
  };

  const hover = (category: keyof TokenStack | undefined): void => {
    if (hovered === category) return;
    hovered = category;
    options.fire();
  };

  /** The bucket being read, or nothing when no column is inspected. */
  const readingOf = (model: UsageStackedChartModel): UsageBucketReading | undefined =>
    active === undefined ? undefined : model.readings[active];

  /**
   * The hit columns: one transparent box per bucket, over that bucket's own slot.
   *
   * The plot is `plotRect(size)` of the figure's chart units, and the figure's box
   * is the figure's own shape (`chartFigureBox`), so each share below is a share of
   * the drawing: the columns sit over the bars they name at every width, and no
   * measurement is taken.
   *
   * A column is sized by its own slot rather than by one equal nth of the plot.
   * v1.4.0 wrote every button's `left` and `width` from `slotShares(plot, slotX,
   * slot)` (`src/ui/plot-rect.ts:59-64`, written as CSS by `slotHitStyle` at
   * `src/ui/chart-layout.ts:28-39`, applied at
   * `74e8fcfd:src/ui/components/usage-chart.tsx:467-469`), and a share is what the
   * host lays a node out with too, so the numbers are the geometry's and not the
   * layout's.
   *
   * The width is the slot's own share, not `slotShares`' width: that one widens a
   * slot narrower than a chart unit to one unit, which positions an absolutely placed
   * button but cannot tile a row. `buildUsageGeometry` gives every bucket the same
   * slot and starts them at its own `plot.left` (`src/ui/chart-geometry.ts:294-295`),
   * so a row of these widths ends exactly at the plot's right edge — 1,100 buckets
   * would otherwise claim 136% of it, the last ones over the rate axis.
   */
  const hitColumns = (model: UsageStackedChartModel): UiNode => {
    const plot = model.geometry.plot;
    const shares = plotInsetShares(plot, model.size);
    const columns: UiNode[] = [];
    const width = percent((model.geometry.slot / plot.width) * 100);
    for (const [index, reading] of model.readings.entries()) {
      columns.push(
        ui.box(
          { ...HIT, w: width },
          {
            key: `${reading.key}-hit`,
            label: reading.ariaLabel,
            // It takes a press, so it says what it is: a role is declared
            // (`opencode.d.ts:154`, `:698`) and focus is opt-in (`opencode.d.ts:929-930`),
            // so a focusable box with a name and no role was reached by Tab and read as
            // nothing. 1.4.0's were one `<button class="qg-chart__hit">` per bucket
            // (`74e8fcfd:src/ui/components/usage-chart.tsx:465-491`).
            role: "button",
            // The pointer's arrival inspects the bucket, and only the arrival: 1.4.0's
            // button carried one `onPointerEnter` and no departure
            // (`74e8fcfd:src/ui/components/usage-chart.tsx:470-475`), so walking from
            // one bucket to the next reads one after another and never draws a blank
            // frame between them. The plot's own departure is the hit container's
            // (`:458-461`), drawn below.
            onHover: (event: UiEvent) => {
              if (event.entered !== false) inspect(index);
            },
            // A press is the keyboard's way in — a box has no focus event to answer
            // — and it dismisses a pinned badge on the way, which is what 1.4.0's
            // chart-wide click did (`74e8fcfd:src/ui/components/usage-chart.tsx:312-321`).
            onPress: () => {
              clearPinned();
              // The press also dismisses an open explanation: 1.4.0's tooltip library
              // hid the tooltip when the pointer left its trigger
              // (`node_modules/@opencode/ui/src/overlays/tooltip/tooltip.tsx:136-137`)
              // and a press inside the plot is the plot's own departure from the strip's
              // trigger (`74e8fcfd:src/ui/components/estimate.tsx:29-46`).
              figureControls.close();
              inspect(index);
            },
          },
          [],
        ),
      );
    }
    return ui.frame(
      CHART_OVERLAY,
      // The buckets are one focus group, because pressing a focused control is the
      // host's `focusGroup` and only a frame sets it (`opencode.d.ts:1307-1311`).
      // 1.4.0's `<div class="qg-chart__hits">` held one `<button>` per bucket, each its
      // own Tab stop (`74e8fcfd:src/ui/components/usage-chart.tsx:455-490`), and the host
      // has no role for a row of buttons: `group` is the one that leaves the arrows
      // working across a row, because a `list` group moves on Up and Down only and adds
      // Return "otherwise" (`opencode.d.ts:1308`) — the same trade every set of controls
      // in a chart makes (see the note in `chart-frame.ts`). So this is one Tab stop for
      // the plot, every arrow key between buckets, and Space inspecting the focused one;
      // Return is the key that costs.
      { key: `${model.key}-hits`, role: "group", focusGroup: true },
      [
        ui.col({ key: `${model.key}-insets`, w: "full", h: "full" }, [
          ui.box({ key: "above-plot", w: "full", h: percent(shares.top) }),
          ui.row(
            { key: "plot-band", w: "full", h: percent((plot.height / model.size.height) * 100) },
            [
              ui.box({ key: "left-axis", w: percent(shares.left) }),
              ui.row(
                {
                  w: percent((plot.width / model.size.width) * 100),
                  h: "full",
                  gap: 0,
                },
                {
                  key: `${model.key}-columns`,
                  // The hit surface's departure ends the reading, as 1.4.0's
                  // `onPointerLeave` on `qg-chart__hits` did
                  // (`74e8fcfd:src/ui/components/usage-chart.tsx:458-461`): the
                  // columns tile the plot, so a departure here is a departure from
                  // the whole plot, and a move between two columns never reaches it.
                  onHover: (event: UiEvent) => {
                    if (event.entered === false) inspect(undefined);
                  },
                },
                columns,
              ),
              ui.box({ key: "right-axis", w: percent(shares.right) }),
            ],
          ),
          ui.box({ key: "below-plot", w: "full", h: percent(shares.bottom) }),
        ]),
      ],
    );
  };

  /**
   * The legend, with badges that emphasise their category.
   *
   * v1.4.0 built one `<button>` per visible category: a swatch at the category's
   * own ink, the category's name, its total, a hover and focus that emphasised it,
   * and a press that pinned it (`74e8fcfd:src/ui/components/usage-chart.tsx:176-206`).
   * The swatch here is the exact `#RRGGBBAA` the figure paints the segment with, so
   * the badge and the bar can never disagree; the press is the pin, and a box has no
   * focus event, so the pin is also how the keyboard emphasises a category.
   */
  const legendOf = (model: UsageStackedChartModel): ChartLegendItem[] => {
    const emphasis = emphasisOf();
    return model.legend.map((item) => ({
      key: item.key,
      label: item.label,
      ...(item.value === undefined ? {} : { value: item.value }),
      fill: item.fill,
      ariaLabel: `Highlight ${item.label}`,
      framed: emphasis === item.category,
      selected: pinned === item.category,
      onHover: (event: UiEvent) => {
        if (event.entered === false) {
          // Only the badge the pointer was last over clears, so moving between two
          // badges is one emphasis after another rather than a quiet frame.
          if (hovered === item.category) hover(undefined);
        } else hover(item.category);
      },
      onPress: () => togglePinned(item.category),
    }));
  };

  return {
    render(model) {
      // A frame opened an explanation over the last payload's words, and this one's
      // are not those words: the figure its stop presses is the same key with a new
      // figure under it, so the state is told which payload is on screen before the
      // strip asks it what is open.
      figureControls.draw(model.version);
      // A range with no bucket draws its own sentence and no plot, so no figure is
      // built and no image is decoded for it.
      const empty = model.empty !== undefined;
      const emphasis = emphasisOf();
      const quiet = `${model.version}|quiet`;
      // At most two figures per payload: the quiet one, and the one drawn for the
      // emphasised category. Leaving a badge is free once either has been decoded,
      // which is what keeps a pointer's arrival and departure off the decode path.
      const emphasised = `${model.version}|${emphasis ?? ""}`;
      // Only the figure this frame shows is looked up: a frame under emphasis that
      // asked for the quiet figure first would decode a document it immediately
      // replaced, which is two decodes for one picture.
      let shown: ImageId | null = null;
      if (empty) {
        images.retain([]);
      } else if (emphasis !== undefined) {
        shown = images.image(emphasised, () => renderUsageStackedSvg(model, emphasis));
        emphasisedFigure = { version: model.version, key: emphasised };
        images.retain([quiet, emphasised]);
      } else {
        shown = images.image(quiet, () => renderUsageStackedSvg(model));
        images.retain(
          emphasisedFigure?.version === model.version ? [quiet, emphasisedFigure.key] : [quiet],
        );
      }
      const reading = readingOf(model);
      const plot = ui.box({ ...chartFigureBox(model.size), key: `${model.key}-plot` }, [
        ui.surface({
          key: `${model.key}-figure`,
          ...(shown === null ? {} : { image: shown }),
          ...FIGURE_SURFACE,
          label: model.label,
        }),
        hitColumns(model),
      ]);
      const body = ui.tooltip(
        {
          ...TOOLTIP,
          key: `${model.key}-tooltip`,
          // The reading is the tooltip: it opens while a column is inspected and
          // never on a bare hover of the plot's frame.
          open: reading !== undefined,
          disabled: reading === undefined,
        },
        [
          plot,
          ui.col(
            PREVIEW_CARD,
            { key: `${model.key}-tooltip-body` },
            tooltipLines(model.key, reading?.head, reading?.details ?? []),
          ),
        ],
      );
      return chartFrame({
        key: model.key,
        title: model.title,
        figures: model.figures,
        figureControls,
        legend: legendOf(model),
        body,
        ...(model.caption === undefined ? {} : { caption: model.caption }),
        ...(model.empty === undefined ? {} : { empty: model.empty }),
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
      active = undefined;
      hovered = undefined;
      pinned = undefined;
      emphasisedFigure = undefined;
      figureControls.forget();
      // v1.4.0's HomeView unmounted with the route, taking its project select with
      // it (`74e8fcfd:src/ui/views/home.tsx:133-137`). A chart that is swept while
      // a bucket is inspected releases the caller's select too, so coming back to
      // the tab does not draw a row emphasised by a pointer that is long gone.
      options.onInspect?.(undefined);
    },
  };
}
