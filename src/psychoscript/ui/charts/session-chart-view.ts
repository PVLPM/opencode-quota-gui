/**
 * The session chart as a host surface: the figure, a hit slot per step, and the
 * crosshair and tooltip the inspected step opens.
 *
 * v1.4.0 drew the series as live DOM and moved a crosshair inside it on every
 * pointer move (`74e8fcfd:src/ui/components/session-chart.tsx:420-680`), because a
 * renderer could. The host draws no lines, so the figure is one image —
 * `Images.FromSvg` (`opencode.d.ts:10687`), decoded off the UI thread — shown in a
 * surface (`ui.surface`, `opencode.d.ts:1973-2106`). An image costs a decode, so the
 * image is decoded once per drawing and kept: a pointer move or a key press changes
 * the crosshair, the rate point and the tooltip, never the image. The words beside
 * the figure are nodes and are rebuilt every frame, because a zone change repaints
 * the same picture with different times in them (`modelOf`).
 *
 * What 1.4.0 drew into the figure as an active state is a node over it. Its cursor
 * was a white rule from the plot's top to its bottom on the inspected step's x, and
 * its active rate point a 3-unit circle on that step's rate
 * (`74e8fcfd:src/ui/styles.css:1591-1595`, `:1420-1423`); the surface is drawn at the
 * figure's own shape (`chartFigureBox`), so each is a share of the box and lands on
 * the point it names at every width. Nothing is measured, and nothing is re-decoded.
 *
 * The plot's own keyboard contract is 1.4.0's: the pointer selects the nearest step,
 * the arrow keys, Home and End walk it, and leaving the plot clears the pointer's step
 * and not the keyboard's (`74e8fcfd:src/ui/chart-inspection.ts:4-8`, `:23-27`). A host
 * has no `slider` role (`Role`, `opencode.d.ts:154`), so the plot is one focusable
 * frame that declares those six keys (`keys`/`onKey`, `opencode.d.ts:1316`, `:1321`)
 * and wears the inspected step's whole `aria-valuetext` as its name. One tab stop, as
 * 1.4.0's slider was: the step bands over the plot answer the pointer and nothing
 * else, so a session of two hundred steps is not two hundred tab stops.
 *
 * Two of 1.4.0's handlers have no counterpart here, and both are stated rather than
 * imitated. `onFocus` inspected the current step as the slider took focus
 * (`74e8fcfd:src/ui/components/session-chart.tsx:643`); a host node reports no focus
 * event — `UiEventKind` has no `focus` (`opencode.d.ts:220`) and no node prop takes
 * an `onFocus` (`:1196-1206`) — so the reading opens on the first key or pointer
 * move instead. `onBlur` cleared the keyboard's index (`:644`) for the same reason.
 *
 * The tooltip is the host's own (`ui.tooltip`, `opencode.d.ts:4301-4400`) rather
 * than a floating `<output>` the chart positions itself: `tooltip-layout.ts` measured
 * the DOM to flip and clamp, and a host places its own tooltips. Its content is what
 * 1.4.0's output held — the head with the step's model identity and any switch
 * recorded there, the series rows with the swatch each was drawn with, the notes
 * about late descendant traffic and compactions, then the message's own timing — and
 * the position is the host's.
 *
 * The legend is drawn here rather than through `chartFrame`'s list because 1.4.0's
 * session legend is the one legend whose entries are shapes: a filled swatch for the
 * two plain series, a dashed rule for the two cumulative curves, a filled diamond
 * for a model change, a hollow square for an effort change and a filled square for a
 * prompt (`74e8fcfd:src/ui/styles.css:1444-1465`). Three neutral marks of one ink
 * would be one mark if they were all squares.
 */
import { plotInsetShares } from "../../../ui/plot-rect.js";
import { HINT, NOTE, PREVIEW_CARD } from "../design.js";
import { chartFrame, LEGEND_LABEL, tooltipLines } from "./chart-frame.js";
import {
  buildSessionChartModel,
  renderSessionSvg,
  type SessionChartInput,
  type SessionChartModel,
  type SessionLegendEntry,
  type SessionStepReading,
} from "./session-chart.js";
import {
  asColor,
  CHART_OVERLAY,
  chartFigureBox,
  createSvgChartImages,
  FIGURE_SURFACE,
} from "./svg-chart-surface.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * A hit slot's fill.
 *
 * v1.4.0's inspection surface was `background: transparent` and it said why: the
 * active step is communicated by the crosshair and the tooltip, never by a
 * full-height hover column that could read as a second crosshair
 * (`74e8fcfd:src/ui/styles.css:1313-1317`). A paint with no alpha keeps the box
 * hit-testable without drawing anything.
 */
const HIT_FILL: Color = "#00000000";

/**
 * One band of the plot, one step, and no tab stop of its own.
 *
 * 1.4.0's plot was one focusable slider (`74e8fcfd:src/ui/components/session-chart.tsx:625-646`),
 * so a slot here is not a control: focus, keys and the frame's name live on the
 * plot's one frame, and a session of two hundred steps is still one tab stop.
 */
const HIT: UiBoxProps = Object.freeze<UiBoxProps>({
  h: "full",
  fill: HIT_FILL,
  cursor: "crosshair",
});

/** The inspected step's rule: one point wide, 1.4.0's own white at its own 0.9. */
const CROSSHAIR: UiBoxProps = Object.freeze<UiBoxProps>({
  w: 1,
  h: "full",
  fill: "#ffffffff",
  opacity: 0.9,
});

/**
 * The inspected step's rate point: 1.4.0's `r="3"` gold circle, ringed in the
 * figure's own paper.
 *
 * `.qg-chart__rate-point--active` set a 1.25 stroke in `--qg-surface-raised`
 * centred on the circle's edge (`74e8fcfd:src/ui/styles.css:1420-1423`), so the ring
 * reached 7.25 across — `r=3` plus half the stroke either side — and the gold inside
 * it was 4.75. A host box has one border, drawn at one place, and the d.ts does not
 * say a box's border is drawn outside its bounds (`opencode.d.ts:893`; only a frame
 * states `box-sizing` `border-box`, `:1033`), so a 7.25 box with a 1.25 border would
 * leave the gold at 4.75 only if the border sat inside, and at 7.25 with no ring at
 * all if a decoder ignored it.
 *
 * Two border-free boxes say the same thing in a way no decoder can misread: the
 * 7.25 circle in the ring's own ink, and the 4.75 gold circle centred inside it, so
 * the 1.25 of ring on each side is the space between them rather than a stroke.
 */
const ACTIVE_POINT: UiBoxProps = Object.freeze<UiBoxProps>({
  w: 7.25,
  h: 7.25,
  radius: 3.625,
  center: true,
});

/** The gold inside the ring: the circle 1.4.0's `r=3` fill was, four and three quarters across. */
const ACTIVE_POINT_DOT: UiBoxProps = Object.freeze<UiBoxProps>({
  w: 4.75,
  h: 4.75,
  radius: 2.375,
});

/** Half the ring: how far both edges move to centre it on the rule it sits on. */
const POINT_RADIUS = 3.625;

/**
 * The legend's own rhythm: `.qg-legend` was a wrapped row with `4px 16px` between
 * entries and `.qg-legend__item` 8 px between a mark and its words
 * (`74e8fcfd:src/ui/styles.css:1798-1839`).
 */
const LEGEND: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 16, align: "center", wrap: true });
const LEGEND_ENTRY: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 8, align: "center", minW: 0 });
/**
 * A series swatch: 10 points square with a 2-point radius, as 1.4.0's
 * `.qg-legend__swatch` was (`74e8fcfd:src/ui/styles.css:1853-1859`).
 */
const SWATCH: UiBoxProps = Object.freeze<UiBoxProps>({ w: 10, h: 10, radius: 2 });
/**
 * A cumulative curve's swatch, as 1.4.0's `.qg-legend__swatch--dashed` drew it: a
 * 16-point rule 2 points thick (`74e8fcfd:src/ui/styles.css:1861-1867`). A host draws
 * no border, so the rule is two dashes whose span and 2-point gap make up the 16.
 */
const DASH: UiBoxProps = Object.freeze<UiBoxProps>({ w: 7, h: 2, radius: 1 });
/**
 * A marker's glyph: 8 points square, the size 1.4.0's `.qg-legend__mark` gave the
 * diamond, the hollow square and the filled one
 * (`74e8fcfd:src/ui/styles.css:1444-1450`).
 */
const MARK: UiBoxProps = Object.freeze<UiBoxProps>({ w: 8, h: 8 });
const TOTALS: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 14, align: "center", wrap: true });

/**
 * The keys 1.4.0's walk answered, all six of them.
 *
 * `nextInspectionIndex` (`src/ui/chart-inspection.ts:56-71`) took Left and Up back
 * one, Right and Down forward one, Home the first step and End the last, and clamped
 * at both ends; a key it did not answer changed nothing, and it had no Escape. Those
 * six names are what the frame declares, so they are the whole of its contract.
 */
const STEP_FORWARD = new Set(["ArrowRight", "ArrowDown"]);
const STEP_BACK = new Set(["ArrowLeft", "ArrowUp"]);
const WALK_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"] as const;
/** 1.4.0's own name for the inspection surface (`session-chart.tsx:508`). */
const SURFACE_LABEL = "Inspect session steps";

export interface SessionChartViewOptions {
  /** The host's image cache, from `ctx.GetService("Images")`. */
  readonly images: ImagesService;
  /** Asks the host to draw again, when the inspected step moved. */
  readonly fire: () => void;
}

export interface SessionChartView {
  /** Draws the figure, its hit slots, its totals, its legend and the reading. */
  render(input: SessionChartInput): UiNode;
  /** Names one step as the reading, from the keyboard or a caller, or clears it. */
  inspect(index: number | undefined): void;
  /** The step on screen: the pointer's, else the keyboard's, for a test. */
  inspected(): number | undefined;
  /** Frees the image the view holds. */
  dispose(): void;
}

/** A share of a box, as the length the host reads. */
function percent(value: number): `${number}%` {
  return `${Number.isFinite(value) ? value : 0}%`;
}

/** One legend entry's mark, at the shape 1.4.0 drew for it. */
function legendMark(entry: SessionLegendEntry): UiNode {
  switch (entry.mark) {
    case "dashed":
      return ui.row({ key: "swatch", gap: 2 }, [
        ui.box({ ...DASH, key: "dash-0", fill: entry.fill }, []),
        ui.box({ ...DASH, key: "dash-1", fill: entry.fill }, []),
      ]);
    case "diamond":
      // `.qg-legend__mark--model` was `transform: rotate(45deg) scale(0.85)`
      // (`74e8fcfd:src/ui/styles.css:1452-1456`), so the diamond reads a shade smaller
      // than the square it is cut from.
      return ui.box({ ...MARK, key: "swatch", fill: entry.fill, rotate: 45, scale: 0.85 }, []);
    case "hollow-square":
      return ui.box({ ...MARK, key: "swatch", border: entry.fill, borderWidth: 1.25 }, []);
    case "filled-square":
      // `.qg-legend__mark` was an 8-point box with a 1.25-point border
      // (`74e8fcfd:src/ui/styles.css:1444-1450`) and `.qg-legend__mark--input` painted
      // its background the same `--qg-text-secondary` (`:1461-1464`). The reset made
      // every box `border-box` (`74e8fcfd:src/ui/base.css:32-37`), so that border was
      // drawn inside the 8 points and the glyph still filled all 8: the ring and the
      // fill were one ink, and the mark reads as the filled square alone. A border is
      // not drawn for it here — in that one ink it changes nothing where the host paints
      // it inside the box, and widens the mark by 2.5 points where the host paints it
      // outside. 1.4.0 declared no radius for the mark, and this window's 1 point is
      // its own; it is left as it was.
      return ui.box({ ...MARK, key: "swatch", radius: 1, fill: entry.fill }, []);
    default:
      return ui.box({ ...SWATCH, key: "swatch", fill: entry.fill }, []);
  }
}

/**
 * One chart's lifetime: the figure it holds, the image it was decoded into, and the
 * step the pointer and the step the keyboard are inspecting — two indexes, as 1.4.0
 * kept them (`src/ui/chart-inspection.ts:4-8`).
 */
export function createSessionChartView(options: SessionChartViewOptions): SessionChartView {
  const images = createSvgChartImages(options.images);
  /** The figure whose image the cache holds, keyed by everything that draws it. */
  let built: string | undefined;
  let shown: ImageId | null = null;
  /**
   * The step under the pointer, and the step the keyboard walked to.
   *
   * They are kept apart because they end differently: the pointer's index goes when
   * the pointer leaves the plot, and the keyboard's stays until another key moves it,
   * so a reading does not vanish under a reader who never touched the plot. The
   * reading on screen is the pointer's when there is one, and the keyboard's
   * otherwise — 1.4.0's `active = pointerIndex ?? focusIndex`
   * (`src/ui/chart-inspection.ts:23-27`).
   */
  let pointerIndex: number | undefined;
  let focusIndex: number | undefined;
  const activeOf = (): number | undefined => pointerIndex ?? focusIndex;

  /**
   * The model for this frame: always the one this frame's input draws, with only the
   * image it was decoded into reused.
   *
   * The version keys the *drawing*, which is why the zone is not in it: no tick in
   * this figure is dated, so a zone change paints the same picture. The tooltip, the
   * step's own name and the compaction note are nodes, not pixels, and they carry the
   * zone's times — so they must come from this frame's model and never from the one
   * the last image happened to be built with. Returning a cached model here left a
   * reader's IST session reading its compaction at UTC's 09:15.
   *
   * The image is reused only once that image can be drawn: a session with no step
   * needs no image at all, and a decoded one is on screen. A refused decode —
   * `Images.FromSvg` answers `null` (`opencode.d.ts:10687`) — is neither, and the
   * cache does not remember it either, so the next frame asks again.
   */
  const modelOf = (input: SessionChartInput): SessionChartModel => {
    const model = buildSessionChartModel(input);
    if (built === model.version && (model.empty !== undefined || images.holds(model.version))) {
      return model;
    }
    shown = images.image(model.version, () =>
      model.empty === undefined ? renderSessionSvg(model) : null,
    );
    // The frame that draws the new image is the first one that no longer draws the
    // old one, so the old one is freed here and not before (`opencode.d.ts:10700-10701`).
    images.retain([model.version]);
    built = model.version;
    if (model.readings.length === 0) {
      pointerIndex = undefined;
      focusIndex = undefined;
    } else {
      const last = model.readings.length - 1;
      if (pointerIndex !== undefined) pointerIndex = Math.min(pointerIndex, last);
      if (focusIndex !== undefined) focusIndex = Math.min(focusIndex, last);
    }
    return model;
  };

  /** The pointer's departure is the only thing that clears the pointer's index. */
  const pointAt = (index: number | undefined): void => {
    if (pointerIndex === index) return;
    pointerIndex = index;
    options.fire();
  };

  /**
   * A deliberate selection: a key, or a caller naming a step.
   *
   * It clears the pointer's index as it goes, because a pointer that is still
   * standing on the plot must not outrank the step the reader just walked to
   * (`74e8fcfd:src/ui/components/session-chart.tsx:287-289`). `undefined` clears
   * both, which is what "inspect nothing" means.
   */
  const inspect = (index: number | undefined): void => {
    if (index === undefined) {
      if (pointerIndex === undefined && focusIndex === undefined) return;
      pointerIndex = undefined;
      focusIndex = undefined;
      options.fire();
      return;
    }
    if (focusIndex === index && pointerIndex === undefined) return;
    pointerIndex = undefined;
    focusIndex = index;
    options.fire();
  };

  /** 1.4.0's walk, on the inspected step or the first one when nothing is inspected. */
  const keyAt = (count: number, keyName: string | undefined): void => {
    if (count <= 0 || keyName === undefined) return;
    const current = activeOf() ?? 0;
    if (STEP_FORWARD.has(keyName)) {
      inspect(Math.min(count - 1, current + 1));
      return;
    }
    if (STEP_BACK.has(keyName)) {
      inspect(Math.max(0, current - 1));
      return;
    }
    if (keyName === "Home") inspect(0);
    else if (keyName === "End") inspect(count - 1);
  };

  /** The tooltip's lines: the head, then each group in the order 1.4.0 printed it. */
  const readingLines = (key: string, reading: SessionStepReading): (UiNode | null)[] => {
    const lines: (UiNode | null)[] = tooltipLines(`${key}-head`, reading.head, []);
    if (reading.headNote !== undefined) {
      lines.push(ui.text(reading.headNote, NOTE, { key: `${key}-head-note` }));
    }
    lines.push(...tooltipLines(`${key}-series`, undefined, reading.series));
    for (const [index, note] of reading.seriesNotes.entries()) {
      lines.push(ui.text(note, NOTE, { key: `${key}-series-note-${index}` }));
    }
    lines.push(...tooltipLines(`${key}-timing`, undefined, reading.timing));
    return lines;
  };

  /**
   * The plot's own inset band, as a column: what is above it, a row inside it, and
   * what is below. The shares are the plot's, so the layer sits over the drawing at
   * every width without a measurement (`plotInsetShares`).
   */
  const band = (model: SessionChartModel, key: string, content: readonly UiNode[]): UiNode => {
    const plot = model.geometry.plot;
    const shares = plotInsetShares(plot, model.size);
    return ui.col({ key: `${key}-insets`, w: "full", h: "full" }, [
      ui.box({ key: `${key}-above`, w: "full", h: percent(shares.top) }),
      ui.row(
        {
          key: `${key}-band`,
          w: "full",
          h: percent((plot.height / model.size.height) * 100),
          gap: 0,
        },
        [
          ui.box({ key: `${key}-left`, w: percent(shares.left) }),
          ui.row(
            { key: `${key}-plot`, w: percent((plot.width / model.size.width) * 100), gap: 0 },
            [...content],
          ),
          ui.box({ key: `${key}-right`, w: percent(shares.right) }),
        ],
      ),
      ui.box({ key: `${key}-below`, w: "full", h: percent(shares.bottom) }),
    ]);
  };

  /**
   * The layer the pointer and the keyboard inspect the plot through.
   *
   * Each slot is its own band of the plot — the steps whose nearest step it is — so a
   * pointer anywhere in the plot selects exactly the step 1.4.0's `chartIndexAt`
   * would have selected, and the bands tile the plot from its left edge to its right.
   * A band is not focusable: the plot's frame is the one tab stop, and a two-hundred
   * step session is one stop rather than two hundred. The crosshair and the rate
   * point are the active state 1.4.0 drew inside the figure, laid over the same band.
   */
  const inspectionLayer = (
    model: SessionChartModel,
    reading: SessionStepReading | undefined,
  ): UiNode => {
    const slots = model.readings.map((step) =>
      ui.box(
        { ...HIT, key: `${step.key}-hit`, w: percent(step.slot.width) },
        {
          label: step.ariaLabel,
          // 1.4.0's `onPointerEnter`/`onPointerLeave` on its surface, one slot per
          // step: only the departure of the inspected one clears, so moving between
          // two steps is one reading after another rather than a blank frame.
          onHover: (event: UiEvent) => {
            if (event.entered === false) {
              if (pointerIndex === step.number - 1) pointAt(undefined);
            } else pointAt(step.number - 1);
          },
        },
        [],
      ),
    );
    const cursor =
      reading === undefined
        ? []
        : [
            ui.box({ key: `${model.key}-cursor-gap`, w: percent(reading.xPct) }),
            // Both edges move, not just the left one: a share of the row can only
            // place an edge, and 1.4.0's rule was centred on the step. Its `<line>`
            // ran from `stepX(active)` to `stepX(active)`
            // (`74e8fcfd:src/ui/components/session-chart.tsx:577-583`) with a
            // one-point stroke (`src/ui/styles.css:1591-1595`), so it covered half a
            // point either side of that x — the same x the rate point's `cx` took
            // (`session-chart.tsx:587`). A point-wide box starting on the share would
            // put its centre half a point right of the ring's, and the two would read
            // as two steps on a narrow plot.
            ui.box(CROSSHAIR, { key: `${model.key}-cursor`, offset: { x: -0.5 } }, []),
          ];
    const point =
      reading === undefined || reading.ratePct === null
        ? []
        : [
            // The spacer is the step's own share across the plot, so the column that
            // holds the point starts on the step rather than on the plot's edge.
            ui.box({ key: `${model.key}-point-left`, w: percent(reading.xPct) }),
            ui.col({ key: `${model.key}-point-track`, h: "full", gap: 0 }, [
              ui.box({
                key: `${model.key}-point-gap`,
                w: "full",
                h: percent(100 - reading.ratePct),
              }),
              ui.box(
                {
                  ...ACTIVE_POINT,
                  fill: asColor(model.palette.surface),
                  // Centres the point on the rule and on its rate's height, since a
                  // share of the box can only place an edge: the ring is 7.25 points
                  // wide and tall, and the rule under it is one point wide.
                  offset: { x: -POINT_RADIUS, y: -POINT_RADIUS },
                },
                { key: `${model.key}-point` },
                [
                  ui.box(
                    { ...ACTIVE_POINT_DOT, fill: asColor(model.palette.rate) },
                    { key: `${model.key}-point-dot` },
                    [],
                  ),
                ],
              ),
            ]),
          ];
    return ui.box(CHART_OVERLAY, { key: `${model.key}-hits` }, [
      band(model, `${model.key}-slots`, [
        ui.row({ key: `${model.key}-slot-row`, w: "full", h: "full", gap: 0 }, slots),
      ]),
      reading === undefined ? null : band(model, `${model.key}-crosshair`, cursor),
      reading === undefined || reading.ratePct === null
        ? null
        : band(model, `${model.key}-point-band`, point),
    ]);
  };

  /**
   * The aside's counts, above the legend where 1.4.0's column sat
   * (`74e8fcfd:src/ui/components/session-chart.tsx:320-337`).
   */
  const totalsRow = (model: SessionChartModel): UiNode =>
    ui.row(
      TOTALS,
      { key: `${model.key}-totals`, role: "group" },
      model.totals.map((entry) =>
        ui.row({ gap: 4, align: "center", key: entry.key }, [
          ui.text(entry.label, HINT, { key: "label" }),
          ui.text(
            entry.value,
            { size: 12, tabular: true, color: "text-strong", noWrap: true },
            { key: "value" },
          ),
        ]),
      ),
    );

  /**
   * 1.4.0's legend: a series swatch or a marker glyph, then its name.
   *
   * 1.4.0 drew it as a `<div>` of `<div class="qg-legend__item">`s — a swatch and a
   * label each, no list and no name (`74e8fcfd:src/ui/components/session-chart.tsx:339-376`)
   * — and these are the same plain rows. No entry takes a press, so no role, no
   * `focusGroup` and no `listitem` belongs here: a list would announce a structure
   * 1.4.0's divs did not have, and a row of them takes no keys at all. The words draw
   * in the entry's own `--qg-text-secondary` #c7c7c7
   * (`74e8fcfd:src/ui/styles.css:1818`), the rank the frame's legend labels take
   * (`LEGEND_LABEL`), rather than the quieter hint the aside's counts above use — those
   * were `--qg-text-muted` (`:1893-1895`).
   */
  const legendRow = (model: SessionChartModel): UiNode =>
    ui.row(
      LEGEND,
      { key: `${model.key}-legend` },
      model.legend.map((entry) =>
        ui.row(LEGEND_ENTRY, { key: entry.key }, [
          legendMark(entry),
          ui.text(entry.label, LEGEND_LABEL, { key: "label", truncate: true }),
        ]),
      ),
    );

  return {
    render(input) {
      const model = modelOf(input);
      const active = activeOf();
      const reading = active === undefined ? undefined : model.readings[active];
      const plot = ui.frame(
        {
          ...chartFigureBox(model.size),
          key: `${model.key}-plot`,
          role: "group",
          // 1.4.0's slider carried `aria-label="Inspect session steps"` plus an
          // `aria-valuetext` of the inspected step (`session-chart.tsx:629-634`). A
          // host node has one name and no value text, so the name is the step's
          // whole reading once there is one, and the surface's own name before.
          label: reading === undefined ? SURFACE_LABEL : reading.ariaLabel,
          focusable: true,
          keys: [...WALK_KEYS],
          onKey: (event: UiEvent) => keyAt(model.readings.length, event.keyName),
          // A frame reports the pointer's own arrival and departure
          // (`opencode.d.ts:1207`) beside its keys, and the slots over the plot do
          // not: a pointer leaving one band enters another, so the frame's departure
          // is the only report that means the plot as a whole was left, which is
          // 1.4.0's `onPointerLeave`.
          onHover: (event: UiEvent) => {
            if (event.entered === false) pointAt(undefined);
          },
        },
        [
          ui.surface({
            key: `${model.key}-figure`,
            ...(shown === null ? {} : { image: shown }),
            ...FIGURE_SURFACE,
            label: model.label,
          }),
          inspectionLayer(model, reading),
        ],
      );
      const body = ui.col({ key: `${model.key}-body`, gap: 6 }, [
        ui.tooltip(
          {
            key: `${model.key}-tooltip`,
            side: "top",
            align: "center",
            // The reading is the tooltip: it opens while a step is inspected and
            // never on a bare hover of the plot's frame.
            open: reading !== undefined,
            disabled: reading === undefined,
          },
          [
            plot,
            ui.col(
              PREVIEW_CARD,
              { key: `${model.key}-tooltip-body` },
              reading === undefined ? [] : readingLines(model.key, reading),
            ),
          ],
        ),
        totalsRow(model),
        legendRow(model),
      ]);
      return chartFrame({
        key: model.key,
        title: model.title,
        figures: model.figures,
        body,
        ...(model.note === undefined ? {} : { note: model.note }),
        ...(model.empty === undefined ? {} : { empty: model.empty }),
      });
    },
    inspect,
    inspected() {
      return activeOf();
    },
    dispose() {
      images.dispose();
      shown = null;
      built = undefined;
      pointerIndex = undefined;
      focusIndex = undefined;
    },
  };
}
