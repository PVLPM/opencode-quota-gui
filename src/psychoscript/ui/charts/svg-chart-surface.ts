/**
 * What every Psychoscript chart that draws a figure shares: the SVG document it
 * serializes, the axis type it sets, and the images it holds.
 *
 * v1.4.0's charts were live DOM — a `<svg>` a renderer re-ran on every frame, with
 * a stylesheet supplying the ink (`74e8fcfd:src/ui/styles.css:1264-1420`). The host
 * has no line, path or circle node (its whole member list is
 * `opencode.d.ts:11446-11610`), so a chart hands the figure over as one image:
 * `Images.FromSvg` (`opencode.d.ts:10687`) decodes an SVG document off the UI
 * thread, and `ui.surface` (`opencode.d.ts:1973-2106`) draws it. A decode is the
 * expensive part, so a figure is built once per payload and kept — the failure the
 * image cache makes possible is holding two of them, or freeing one while the
 * screen still draws it.
 *
 * So this module is small on purpose. It has no `require("@opencode/ui")`: the
 * document writers are pure string builders a test can compare, and the image
 * cache takes the host's `Images` service as an argument.
 *
 * The inks arrive as strings, because an SVG cannot read the window's theme: a
 * caller resolves the tokens v1.4.0's stylesheet named with `Theme.Resolve`
 * (`opencode.d.ts:10163`), which answers `#RRGGBBAA` for the theme in use. Nothing
 * here holds a palette of its own.
 *
 * Two things every figure gets from here rather than deciding for itself, because
 * both charts can get them wrong the same way. The box is shaped as the figure
 * (`chartFigureBox`), so a surface's proportional fit fills it and a share of the
 * box is a share of the drawing — an overlay drawn over a letterboxed image names
 * a point that is not under it. The key is the zone's own steps over the axis
 * (`zoneFingerprint`, or `offsetSpansFingerprint` from the payload's table), so a
 * change between two samples cannot leave a stale tick on screen.
 */
import type { UtcOffsetSpan } from "../../../contracts/dashboard.js";
import type { ZoneOffset } from "../../../shared/date-format.js";
import type { ChartSize, PlotRect } from "../../../ui/chart-geometry.js";

/** The XML a text or attribute value cannot carry unescaped. */
const XML_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

/** A value as element content or an attribute: the XML it cannot carry, escaped. */
export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => XML_ENTITIES[character] ?? character);
}

/** A coordinate as the shortest figure the SVG syntax needs. */
export function svgNumber(value: number): string {
  return String(Number.isFinite(value) ? Math.round(value * 100) / 100 : 0);
}

/** One attribute, or nothing when the value is absent. */
export type SvgAttribute = readonly [string, string | number | undefined];

/**
 * One element.
 *
 * Attributes keep the order they are listed in, so the same figure always spells
 * the same string and a caller can compare two of them. Content is escaped here
 * rather than by the caller: a label is a formatter's string, and an `&` in one is
 * not markup.
 */
export function svgElement(
  tag: string,
  attributes: readonly SvgAttribute[],
  content?: string,
): string {
  let written = "";
  for (const [name, value] of attributes) {
    if (value === undefined) continue;
    written += ` ${name}="${escapeXml(String(value))}"`;
  }
  return content === undefined
    ? `<${tag}${written}/>`
    : `<${tag}${written}>${escapeXml(content)}</${tag}>`;
}

/**
 * The axis figures' own size and stack, as 1.4.0's stylesheet set them: 10 px
 * (`styles.css:1288-1292`) in the app's sans stack — what `--font-family-sans`
 * resolved to when the app did not set it (`74e8fcfd:src/ui/base.css:28`).
 */
export const AXIS_FONT_SIZE = 10;
export const AXIS_FONT_FAMILY = "ui-sans-serif, system-ui, sans-serif";
/**
 * `font-variant-numeric: tabular-nums`, which 1.4.0's `.qg-chart__axis-label`
 * set (`styles.css:1290`), so a percentage that changes keeps its width and the
 * axis figures do not jitter under a redraw. A raster asks CSS, not the SVG 1.1
 * presentation attributes — `font-variant-numeric` is not one of them — so it
 * travels in a `style` declaration.
 */
export const AXIS_TEXT_STYLE = "font-variant-numeric: tabular-nums";

/** The type an axis figure is set in, and the ink it is written with. */
export function axisFigureAttributes(fill: string): readonly SvgAttribute[] {
  return [
    ["font-size", AXIS_FONT_SIZE],
    ["font-family", AXIS_FONT_FAMILY],
    ["style", AXIS_TEXT_STYLE],
    ["fill", fill],
  ];
}

/**
 * An axis title's own type, as `.qg-chart__axis-title` set it
 * (`74e8fcfd:src/ui/styles.css:1473-1479`): 550 with a `0.06em` tracking. The words
 * a title carries are already upper case, so the rule's `text-transform` has
 * nothing to do.
 *
 * It is `axisFigure`'s `extra` rather than a second writer: a title is an axis
 * figure with this much more, and a chart that sets both its title and its ticks
 * from one function cannot drift from the stylesheet's own type.
 */
export const AXIS_TITLE_TYPE: readonly SvgAttribute[] = Object.freeze([
  ["font-weight", 550],
  ["letter-spacing", "0.06em"],
] as SvgAttribute[]);

/**
 * One grid line across the plot.
 *
 * Both charts draw their grid the way 1.4.0's `.qg-chart__grid-line` was drawn
 * (`74e8fcfd:src/ui/styles.css:1273-1276`): one chart unit wide, in the theme's
 * weakest border ink, from the plot's left edge to its right.
 */
export function gridLine(input: {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  ink: string;
}): string {
  return svgElement("line", [
    ["data-part", "grid"],
    ["x1", svgNumber(input.x1)],
    ["x2", svgNumber(input.x2)],
    ["y1", svgNumber(input.y1)],
    ["y2", svgNumber(input.y2)],
    ["stroke", input.ink],
    ["stroke-width", 1],
  ]);
}

/**
 * One grid rule across a plot, at `y`: `gridLine` for the width every cartesian chart
 * gives it.
 *
 * A plot's grid runs from the axis figure's edge to the far one, so the two edges are
 * the plot's, never the caller's: a chart that hands over a y and an ink cannot draw a
 * grid line that stops short of the axis it belongs to.
 */
export function plotGridLine(plot: PlotRect, y: number, ink: string): string {
  return gridLine({ x1: plot.left, x2: plot.right, y1: y, y2: y, ink });
}

/**
 * One axis figure: a count or a label set at a point, anchored, in the axis type.
 *
 * `part` is the chart's own marker (`axis`, `axis-title`) and `axis` says which of
 * the two axes the figure belongs to, which is what a test reads the picture back
 * by. `extra` carries type an axis title adds to the axis' own: weight and
 * letter spacing, as `.qg-chart__axis-title` set them
 * (`74e8fcfd:src/ui/styles.css:1473-1479`).
 */
export function axisFigure(input: {
  part: string;
  axis?: string;
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
  fill: string;
  content: string;
  extra?: readonly SvgAttribute[];
}): string {
  return svgElement(
    "text",
    [
      ["data-part", input.part],
      ["data-axis", input.axis],
      ["x", svgNumber(input.x)],
      ["y", svgNumber(input.y)],
      ["text-anchor", input.anchor],
      ...axisFigureAttributes(input.fill),
      ...(input.extra ?? []),
    ],
    input.content,
  );
}

/**
 * A resolved colour as the `Color` a node prop takes.
 *
 * `Theme.Resolve` answers `#RRGGBBAA` for the theme in use (`opencode.d.ts:10163`)
 * and types its answer `string`; a hex string *is* a `Color` (`HexColor`,
 * `opencode.d.ts:343`), so a swatch can be painted with the exact ink the figure
 * was drawn with rather than a token that resolves to something near it.
 */
export function asColor(value: string): Color {
  return value as Color;
}

/**
 * The figure, wrapped in the document an image cache decodes.
 *
 * The `width` and `height` are the chart's own units, so an aspect-preserving fit
 * (`UiSurfaceProps.fit`, `opencode.d.ts:2054-2059`) draws the same figure at any
 * width; `role` and `aria-label` are what v1.4.0's `<svg>` carried
 * (`74e8fcfd:src/ui/components/usage-chart.tsx:390`).
 */
export function svgDocument(input: {
  size: ChartSize;
  label: string;
  parts: readonly string[];
}): string {
  const { size, label, parts } = input;
  const width = svgNumber(size.width);
  const height = svgNumber(size.height);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(label)}">` +
    `${parts.join("")}</svg>`
  );
}

/**
 * The out-of-flow layer a chart's own markup sits in: the figure's box, pinned to
 * all four of its edges, so a node inside is placed by its share of that box
 * rather than by a length the caller would have to know.
 */
export const CHART_OVERLAY: UiBoxProps = Object.freeze<UiBoxProps>({
  pin: { left: 0, top: 0, right: 0, bottom: 0 },
});

/**
 * The box a figure is drawn in: as wide as its parent, and as tall as its own
 * aspect makes it.
 *
 * The shape matters, and not for the picture. A surface sizes the image inside its
 * box by `fit`, and `contain` — the proportional fit, which is what 1.4.0's
 * `width: 100%; height: auto` did (`74e8fcfd:src/ui/styles.css:1269-1271`) —
 * centres what it draws inside the box's spare space. A box of any other shape
 * therefore letterboxes the drawing, and every share a chart positions over the
 * image (a crosshair, a bucket's hit column) is a share of the *box*: above the
 * figure's own width, a box that does not follow the figure drifts the crosshair
 * away from the point it names by up to half the letterbox.
 *
 * A box with the figure's own aspect has no spare space to letterbox, at any
 * width: the contained image *is* the box, so a share of one is a share of the
 * other, and the overlay needs no measurement of the image it cannot take.
 */
export function chartFigureBox(size: ChartSize): UiBoxProps {
  return { w: "full", aspect: size.width / size.height };
}

/**
 * The surface inside that box: the whole of it, and proportionally.
 *
 * `contain` rather than `fill` even though the box is the figure's shape — a
 * surface rounds its layout to the device's points, and a fraction of a point of
 * mismatch is a letterbox there and a stretched figure with `fill`.
 */
export const FIGURE_SURFACE: UiSurfaceProps = Object.freeze<UiSurfaceProps>({
  w: "full",
  h: "full",
  fit: "contain",
});

/**
 * The longest step the transition walk trusts in one go.
 *
 * A zone's offsets change at most twice a year, and no zone has changed one twice
 * inside six hours, so a cell this wide holds at most one change: the walk below
 * finds every one of them and bisects each to the instant it happens. A caller
 * that has the payload's own table does not need the cell at all — it can
 * fingerprint the table itself (`offsetSpansFingerprint`), which is exact by
 * construction.
 */
const OFFSET_CELL_MS = 6 * 60 * 60 * 1_000;

/** One step of a zone: the instant it takes over, and the offset it takes. */
function step(ms: number, offsetSeconds: number): string {
  return `${ms}@${offsetSeconds}`;
}

/**
 * The zone's own step function over the axis: every instant the offset changes,
 * and the offset that takes over from it.
 *
 * `offsetAt` is a function and not a value — a caller builds one per payload — so
 * two zones are two closures with no identity to compare, and a key that compared
 * them by identity would rebuild the figure on every frame. What a figure asks a
 * zone is which offset is in force at the instants it dates — the ticks it writes,
 * the local midnights a grid steps on — so the answer across the axis is what a
 * rebuild turns on. Five samples of it are not that answer: a change between two
 * samples moves a tick and leaves the key identical.
 *
 * So the axis is walked in cells, every cell whose ends disagree is bisected to
 * the millisecond the offset changes, and the steps that come out are the zone as
 * the figure sees it. Two changes inside one cell that cancel out are the one
 * thing this cannot see; a caller with the payload's table fingerprints that
 * instead.
 */
export function zoneFingerprint(
  offsetAt: ZoneOffset,
  axis: { startMs: number; endMs: number },
): string {
  let offset = offsetAt(axis.startMs);
  const steps = [step(axis.startMs, offset)];
  let at = axis.startMs;
  while (at < axis.endMs) {
    const next = Math.min(axis.endMs, at + OFFSET_CELL_MS);
    const nextOffset = offsetAt(next);
    if (nextOffset !== offset) {
      // The first instant that reads `nextOffset`, to the millisecond: the step.
      let low = at;
      let high = next;
      while (high - low > 1) {
        const middle = low + Math.floor((high - low) / 2);
        if (offsetAt(middle) === offset) low = middle;
        else high = middle;
      }
      steps.push(step(high, nextOffset));
      offset = nextOffset;
    }
    at = next;
  }
  return steps.join("|");
}

/**
 * The same fingerprint, read from the payload's own offset table.
 *
 * `offsetFromSpans` (`src/shared/date-format.ts:47`) turns a table into a step
 * function whose steps are the table's entries, and the entries that cover the
 * axis are exactly the offset in force across it — the entry at the axis start,
 * then every entry that lands inside. Nothing is sampled, so nothing can be
 * missed, and the cost is the handful of entries the table holds rather than a
 * walk over the span.
 */
export function offsetSpansFingerprint(
  spans: readonly UtcOffsetSpan[],
  axis: { startMs: number; endMs: number },
): string {
  const first = spans[0];
  // An empty table reads as UTC, which is what the offset seam falls back to.
  if (first === undefined) return step(axis.startMs, 0);
  let index = 0;
  while (index + 1 < spans.length && spans[index + 1]!.fromMs <= axis.startMs) index += 1;
  const steps = [step(axis.startMs, spans[index]!.offsetSeconds)];
  for (index += 1; index < spans.length; index += 1) {
    const span = spans[index]!;
    if (span.fromMs > axis.endMs) break;
    steps.push(step(Math.max(span.fromMs, axis.startMs), span.offsetSeconds));
  }
  return steps.join("|");
}

/**
 * The images one chart holds, keyed by what drew them.
 *
 * A key names the figure *and* the variant drawn from it — a chart that emphasises
 * one series draws the same data twice, once quiet and once with the other series
 * dimmed — and a chart may hold several at a time, because the two are swapped on
 * the enter and leave edges the host reports. What it may not do is hold a figure
 * for data that has moved, or free one before its replacement is on screen: the
 * host draws what the render returns, so the frame that swaps images still has to
 * have one to draw (`Images.Release` frees an image "once nothing draws it",
 * `opencode.d.ts:10700-10701`).
 */
export interface SvgChartImages {
  /**
   * The image for `key`, decoded from what `svg` returns only when the chart holds
   * none for it.
   *
   * `svg` is asked only on a miss, because building a figure's document is work a
   * frame that already has the image must not repeat. `null` means there is nothing
   * to draw: either the figure is empty — no document is handed over at all — or
   * the cache refused it. A refusal is not cached — the next frame asks again —
   * because a remembered refusal would leave the plot blank for as long as the
   * payload lives.
   */
  image(key: string, svg: () => string | null): ImageId | null;
  /** Whether an image is held for `key`: a figure to draw, not one to build. */
  holds(key: string): boolean;
  /**
   * Frees every image whose key is not in `keys`.
   *
   * Called after the caller has decoded what it needs for this frame, which is
   * what makes the release follow the swap: the new image exists, and only then
   * do the ones nothing draws any more go.
   */
  retain(keys: readonly string[]): void;
  /** Frees every image the chart holds. */
  dispose(): void;
}

/** The host's image cache, as one chart's own set of figures. */
export function createSvgChartImages(images: ImagesService): SvgChartImages {
  const held = new Map<string, ImageId>();
  const retain = (keys: readonly string[]): void => {
    const keep = new Set(keys);
    for (const [key, image] of [...held]) {
      if (keep.has(key)) continue;
      held.delete(key);
      images.Release(image);
    }
  };
  return {
    image(key, svg) {
      const existing = held.get(key);
      if (existing !== undefined) return existing;
      const document = svg();
      if (document === null) return null;
      const decoded = images.FromSvg(document);
      if (decoded === null) return null;
      held.set(key, decoded);
      return decoded;
    },
    holds(key) {
      return held.has(key);
    },
    retain,
    dispose() {
      retain([]);
    },
  };
}
