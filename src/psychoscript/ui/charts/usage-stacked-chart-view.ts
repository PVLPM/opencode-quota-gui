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
 * What 1.4.0 built as real `<button>`s over the plot is the same here: one
 * transparent, focusable box per bucket, pinned inside the figure's own box, each
 * carrying v1.4.0's whole-bucket accessible name. A box reports the pointer's
 * arrival and departure and a press (`opencode.d.ts:939-940`), which is the
 * entering, leaving and activating a button answered; what it does not report is
 * focus arriving, so a press is what inspects a bucket from the keyboard — a Tab
 * reaches the column and Enter or Space opens its reading.
 *
 * v1.4.0 had no arrow-key walk on this chart: `nextInspectionIndex`
 * (`src/ui/chart-inspection.ts:56`) was the Session chart's and the Usage window's,
 * and `UsageChart` had no `onKeyDown` at all, so the tab stops above are the whole
 * of the keyboard contract and the frame answers no key.
 *
 * The tooltip is one surface over the plot rather than a floating `<output>` the
 * chart positions itself: `tooltip-layout.ts` measured the DOM to flip and clamp,
 * and a host places its own tooltips (`opencode.d.ts:4301-4400`), so the content is
 * what 1.4.0's output held and the position is the host's.
 */
import { plotInsetShares } from "../../../ui/plot-rect.js";
import { PREVIEW_CARD } from "../design.js";
import { chartFrame, tooltipLines } from "./chart-frame.js";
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
  w: "full",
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
}

export interface UsageStackedChartView {
  /** Draws the figure, its hit columns and the tooltip for one model. */
  render(model: UsageStackedChartModel): UiNode;
  /** The bucket the pointer or the keyboard is inspecting, for a test. */
  inspected(): number | undefined;
  /** Frees the image the view holds. */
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
  let shown: ImageId | null = null;
  let active: number | undefined;

  const inspect = (index: number | undefined): void => {
    if (active === index) return;
    active = index;
    options.fire();
  };

  /** The bucket being read, or nothing when no column is inspected. */
  const readingOf = (model: UsageStackedChartModel): UsageBucketReading | undefined =>
    active === undefined ? undefined : model.readings[active];

  /**
   * The hit columns: one transparent box per bucket, inside the plot's own inset.
   *
   * The plot is `plotRect(size)` of the figure's chart units, and the figure's box
   * is the figure's own shape (`chartFigureBox`), so each share below is a share of
   * the drawing: the columns sit over the bars they name at every width, and no
   * measurement is taken.
   */
  const hitColumns = (model: UsageStackedChartModel): UiNode => {
    const plot = model.geometry.plot;
    const shares = plotInsetShares(plot, model.size);
    const columns = model.readings.map((reading, index) =>
      ui.box(
        HIT,
        {
          key: `${reading.key}-hit`,
          label: reading.ariaLabel,
          // The pointer's arrival inspects the bucket and its departure clears it,
          // which is 1.4.0's `onPointerEnter` on a button and `onPointerLeave` on
          // their container; only the departure of the inspected one clears, so
          // moving between columns is one reading after another, not a blank frame.
          onHover: (event: UiEvent) => {
            if (event.entered === false) {
              if (active === index) inspect(undefined);
            } else inspect(index);
          },
          // A press is the keyboard's way in: a box has no focus event to answer.
          onPress: () => inspect(index),
        },
        [],
      ),
    );
    return ui.box(CHART_OVERLAY, { key: `${model.key}-hits` }, [
      ui.col({ key: `${model.key}-insets`, w: "full", h: "full" }, [
        ui.box({ key: "above-plot", w: "full", h: percent(shares.top) }),
        ui.row(
          { key: "plot-band", w: "full", h: percent((plot.height / model.size.height) * 100) },
          [
            ui.box({ key: "left-axis", w: percent(shares.left) }),
            ui.row(
              { w: percent((plot.width / model.size.width) * 100), gap: 0 },
              { key: `${model.key}-columns`, cols: Math.max(1, columns.length) },
              columns,
            ),
            ui.box({ key: "right-axis", w: percent(shares.right) }),
          ],
        ),
        ui.box({ key: "below-plot", w: "full", h: percent(shares.bottom) }),
      ]),
    ]);
  };

  return {
    render(model) {
      const version = `${model.version}|figure`;
      // A range with no bucket draws its own sentence and no plot, so no figure is
      // built and no image is decoded for it.
      const empty = model.empty !== undefined;
      shown = empty ? null : images.image(version, () => renderUsageStackedSvg(model));
      images.retain(empty ? [] : [version]);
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
        legend: model.legend,
        body,
        ...(model.caption === undefined ? {} : { caption: model.caption }),
        ...(model.empty === undefined ? {} : { empty: model.empty }),
      });
    },
    inspected() {
      return active;
    },
    dispose() {
      images.dispose();
      shown = null;
      active = undefined;
    },
  };
}
