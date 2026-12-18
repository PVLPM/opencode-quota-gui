/**
 * The surface every Psychoscript chart draws with.
 *
 * Two halves, and both are things a chart cannot see fail on its own. The document
 * writers are what lets a figure be compared as a string: a coordinate spelled
 * `42.6699999` and one spelled `42.67` draw the same picture but never compare
 * equal, so the rounding rule is pinned here rather than trusted. The image cache
 * is the other half: it is the only place that knows which figures are on screen,
 * and freeing an image the host still draws is a blank plot, not an exception. So
 * these tests drive the cache through the states a frame can put it in — a decode,
 * a refused decode, a replacement, a second variant, a disposal — and read both the
 * answer and the calls it made, in order.
 *
 * The module takes the host's `Images` service as an argument and holds no
 * `require("@opencode/ui")`, so this file needs no library fixture.
 */
import { describe, expect, it } from "vitest";
import {
  AXIS_FONT_FAMILY,
  AXIS_FONT_SIZE,
  AXIS_TEXT_STYLE,
  AXIS_TITLE_TYPE,
  axisFigure,
  axisFigureAttributes,
  CHART_OVERLAY,
  chartFigureBox,
  createSvgChartImages,
  escapeXml,
  FIGURE_SURFACE,
  offsetSpansFingerprint,
  svgDocument,
  svgElement,
  svgNumber,
  zoneFingerprint,
} from "../src/psychoscript/ui/charts/svg-chart-surface.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { DEFAULT_USAGE_SIZE } from "../src/ui/chart-geometry.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/* The document writers ------------------------------------------------------- */

describe("the SVG document", () => {
  it("writes a coordinate at the precision the figure needs and nowhere finer", () => {
    expect(svgNumber(42.66999999999)).toBe("42.67");
    expect(svgNumber(48)).toBe("48");
    expect(svgNumber(-0.004)).toBe("0");
    expect(svgNumber(1 / 3)).toBe("0.33");
    // A coordinate that is not a number would print `NaN` into the document and
    // make the whole figure undecodable, so it is drawn at the origin instead.
    expect(svgNumber(Number.NaN)).toBe("0");
    expect(svgNumber(Number.POSITIVE_INFINITY)).toBe("0");
  });

  it("escapes the five characters XML cannot carry bare", () => {
    expect(escapeXml(`Cache & "Read" <5> it's`)).toBe(
      "Cache &amp; &quot;Read&quot; &lt;5&gt; it&apos;s",
    );
    expect(escapeXml("plain")).toBe("plain");
  });

  it("writes an element's attributes in the order they are listed", () => {
    expect(
      svgElement("rect", [
        ["x", 1],
        ["y", undefined],
        ["fill", "#51a2ff"],
      ]),
    ).toBe('<rect x="1" fill="#51a2ff"/>');
    expect(svgElement("text", [["x", 2]], "20k")).toBe('<text x="2">20k</text>');
    // Element content is escaped too: a bucket label is a formatter's string.
    expect(svgElement("text", [], "A & B")).toBe("<text>A &amp; B</text>");
  });

  it("wraps a figure in one svg of the chart's own units and name", () => {
    const svg = svgDocument({
      size: DEFAULT_USAGE_SIZE,
      label: 'Hourly token usage. Stacked "usage" & more.',
      parts: [svgElement("rect", [["x", 1]])],
    });

    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain(`width="900" height="260" viewBox="0 0 900 260"`);
    expect(svg).toContain('role="img"');
    expect(svg).toContain('aria-label="Hourly token usage. Stacked &quot;usage&quot; &amp; more."');
    expect(svg).toContain('<rect x="1"/>');
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    // The figure's parts are joined, not separated: whitespace between elements is
    // a text node in some rasterizers.
    expect(svg).toContain('"><rect x="1"/></svg>');
  });

  it("sets an axis figure in the app's sans stack at 10 px, tabular", () => {
    expect(axisFigureAttributes("#969696")).toEqual([
      ["font-size", 10],
      ["font-family", "ui-sans-serif, system-ui, sans-serif"],
      ["style", "font-variant-numeric: tabular-nums"],
      ["fill", "#969696"],
    ]);
    // The constants are the ones the attributes are built from: a caller that
    // wants the same type elsewhere spells the same figure.
    expect(AXIS_FONT_SIZE).toBe(10);
    expect(AXIS_FONT_FAMILY).toBe("ui-sans-serif, system-ui, sans-serif");
    expect(AXIS_TEXT_STYLE).toBe("font-variant-numeric: tabular-nums");
  });

  it("sets an axis title's own weight and tracking, and nothing else", () => {
    // `.qg-chart__axis-title` (`74e8fcfd:src/ui/styles.css:1473-1479`): 550 with a
    // `0.06em` tracking on the axis' own 10 px. A title's words are already upper
    // case, so the rule's `text-transform` has nothing to add.
    expect(AXIS_TITLE_TYPE).toEqual([
      ["font-weight", 550],
      ["letter-spacing", "0.06em"],
    ]);
    // It rides on an axis figure, after the axis' own type and before anything the
    // caller adds, so a title cannot disagree with the ticks beside it.
    const title = axisFigure({
      part: "axis-title",
      axis: "cost",
      x: 842,
      y: 6,
      anchor: "end",
      fill: "#ffb900ff",
      content: "API-EQUIVALENT ($)",
      extra: AXIS_TITLE_TYPE,
    });
    expect(title).toBe(
      '<text data-part="axis-title" data-axis="cost" x="842" y="6" text-anchor="end" ' +
        'font-size="10" font-family="ui-sans-serif, system-ui, sans-serif" ' +
        'style="font-variant-numeric: tabular-nums" fill="#ffb900ff" font-weight="550" ' +
        'letter-spacing="0.06em">API-EQUIVALENT ($)</text>',
    );
  });

  it("pins a chart's own markup to the four edges of the figure's box", () => {
    expect(CHART_OVERLAY.pin).toEqual({ left: 0, top: 0, right: 0, bottom: 0 });
  });
});

/* The zone fingerprint ------------------------------------------------------- */

/** Europe/London's clocks went forward at 01:00Z on 29 March 2026. */
const DST_CHANGE_MS = Date.UTC(2026, 2, 29, 1);
const london: ZoneOffset = (ms) => (ms >= DST_CHANGE_MS ? 3600 : 0);

/** Six days around that change, the span a 24h-analytics axis could cover. */
const axis = { startMs: Date.UTC(2026, 2, 28), endMs: Date.UTC(2026, 3, 3) } as const;

describe("the zone fingerprint", () => {
  it("writes the zone's own steps, not samples of it", () => {
    const utc: ZoneOffset = () => 0;
    expect(zoneFingerprint(utc, axis)).toBe(`${axis.startMs}@0`);
    // Five samples of this span read `0/3600/3600/3600/3600` both before and after
    // a change that lands between the first two: the step and its instant are
    // what a tick depends on, so both are in the key.
    expect(zoneFingerprint(london, axis)).toBe(`${axis.startMs}@0|${DST_CHANGE_MS}@3600`);
    // An axis that starts after the change has one step, at its own start.
    const after = { startMs: DST_CHANGE_MS + HOUR_MS, endMs: axis.endMs };
    expect(zoneFingerprint(london, after)).toBe(`${after.startMs}@3600`);
  });

  it("folds in the offset in force across the axis, not the closure's identity", () => {
    const utc: ZoneOffset = () => 0;
    // A payload's own table is a new closure every frame, so two zones built the
    // same way have to fingerprint the same.
    expect(zoneFingerprint((): number => 0, axis)).toBe(zoneFingerprint(utc, axis));
    expect(zoneFingerprint(london, axis)).not.toBe(zoneFingerprint(utc, axis));
  });

  it("finds a change the five-sample walk could not tell from another", () => {
    // Two zones that agree at every quarter of the span and differ in between:
    // the old key was the same string for both, so one of them kept stale ticks.
    const early: ZoneOffset = (ms) => (ms >= axis.startMs + DAY_MS ? 3600 : 0);
    const late: ZoneOffset = (ms) => (ms >= axis.startMs + 2 * DAY_MS ? 3600 : 0);
    expect(zoneFingerprint(early, axis)).not.toBe(zoneFingerprint(late, axis));
  });

  it("reads the payload's own table when the caller has it", () => {
    const spans = [
      { fromMs: axis.startMs - DAY_MS, offsetSeconds: 0 },
      { fromMs: DST_CHANGE_MS, offsetSeconds: 3600 },
      { fromMs: axis.endMs + DAY_MS, offsetSeconds: 7200 },
    ];
    // The entry in force at the axis start, then every entry inside the axis: the
    // entry after it is another payload's business.
    expect(offsetSpansFingerprint(spans, axis)).toBe(`${axis.startMs}@0|${DST_CHANGE_MS}@3600`);
    // An axis narrower than the table sees only its own entry.
    const narrow = { startMs: DST_CHANGE_MS + HOUR_MS, endMs: DST_CHANGE_MS + DAY_MS };
    expect(offsetSpansFingerprint(spans, narrow)).toBe(`${narrow.startMs}@3600`);
    // Before the table starts, the nearest entry's offset is the one in force
    // (`src/shared/date-format.ts:47`), which is what the fingerprint says.
    expect(offsetSpansFingerprint(spans, { startMs: 0, endMs: 1 })).toBe("0@0");
    // An empty table is UTC, which is what the seam falls back to.
    expect(offsetSpansFingerprint([], axis)).toBe(`${axis.startMs}@0`);
    // And it agrees with the walk over the function the table builds.
    expect(
      offsetSpansFingerprint(spans, axis)
        .split("|")
        .map((part) => part.split("@")[1]),
    ).toEqual(
      zoneFingerprint((ms) => (ms >= DST_CHANGE_MS ? 3600 : 0), axis)
        .split("|")
        .map((part) => part.split("@")[1]),
    );
  });
});

/* The figure's box ----------------------------------------------------------- */

describe("the figure's box", () => {
  it("is the figure's own shape, so a proportional fit fills it exactly", () => {
    const box = chartFigureBox(DEFAULT_USAGE_SIZE);
    expect(box.w).toBe("full");
    expect(box.aspect).toBeCloseTo(900 / 260, 10);
    // The surface inside takes the whole box and never stretches the drawing.
    expect(FIGURE_SURFACE).toEqual({ w: "full", h: "full", fit: "contain" });
  });

  it("leaves no letterbox at any width, and so no drift for an overlay's share", () => {
    const size = DEFAULT_USAGE_SIZE;
    const aspect = size.width / size.height;
    // The figure's own width, a narrow panel, and one wider than the figure: at
    // all three, what `contain` draws into is the box itself, so a percentage of
    // the box is a percentage of the drawing. A box with a fixed height instead
    // would letterbox from 900 units up, and an overlay positioned by a share of
    // that box would sit up to half the letterbox away from its point.
    for (const width of [420, 900, 1440]) {
      const boxHeight = width / aspect;
      const scale = Math.min(width / size.width, boxHeight / size.height);
      expect(size.width * scale).toBeCloseTo(width, 6);
      expect(size.height * scale).toBeCloseTo(boxHeight, 6);
    }
  });
});

/* The image cache ------------------------------------------------------------ */

interface FakeImages {
  /** Every SVG handed to `FromSvg`, in decode order. */
  readonly created: string[];
  /** Every image handed to `Release`, in release order. */
  readonly released: unknown[];
  /** The calls themselves, so their order can be read. */
  readonly order: string[];
  readonly service: ImagesService;
}

/** The host's image cache: it hands out ids and records what the chart did. */
function fakeImages(refusals = 0): FakeImages {
  let left = refusals;
  let next = 0;
  const created: string[] = [];
  const released: unknown[] = [];
  const order: string[] = [];
  const service = {
    FromSvg(svg: string): unknown {
      created.push(svg);
      order.push("FromSvg");
      if (left > 0) {
        left -= 1;
        return null;
      }
      next += 1;
      return { id: next };
    },
    Release(image: unknown): void {
      released.push(image);
      order.push("Release");
    },
  };
  return { created, released, order, service: service as unknown as ImagesService };
}

describe("the chart's images", () => {
  it("decodes a figure once and hands the same image back", () => {
    const images = fakeImages();
    const surface = createSvgChartImages(images.service);
    let asked = 0;

    expect(
      surface.image("payload", () => {
        asked += 1;
        return "<svg/>";
      }),
    ).toEqual({ id: 1 });
    expect(surface.holds("payload")).toBe(true);
    // The document is asked for only on a miss: a frame that has the image must not
    // rebuild the figure it already draws.
    expect(surface.image("payload", () => "<svg id='rebuilt'/>")).toEqual({ id: 1 });
    expect(asked).toBe(1);
    expect(images.created).toEqual(["<svg/>"]);
    expect(surface.holds("other")).toBe(false);
  });

  it("hands nothing over when the figure is empty", () => {
    const images = fakeImages();
    const surface = createSvgChartImages(images.service);

    // An empty plot draws its own empty state: no document, no image, no decode.
    expect(surface.image("payload", () => null)).toBeNull();
    expect(surface.holds("payload")).toBe(false);
    expect(images.order).toEqual([]);
  });

  it("does not remember a refused decode", () => {
    const images = fakeImages(1);
    const surface = createSvgChartImages(images.service);

    // `Images.FromSvg` answers `null` when it will not take the document
    // (`opencode.d.ts:10687`). Caching that would leave the plot blank for as
    // long as the payload lived.
    expect(surface.image("payload", () => "<svg/>")).toBeNull();
    expect(surface.holds("payload")).toBe(false);
    expect(surface.image("payload", () => "<svg/>")).toEqual({ id: 1 });
    expect(images.created).toHaveLength(2);
  });

  it("frees a figure only after its replacement is decoded", () => {
    const images = fakeImages();
    const surface = createSvgChartImages(images.service);

    surface.image("a", () => "<svg id='a'/>");
    expect(surface.image("b", () => "<svg id='b'/>")).toEqual({ id: 2 });
    surface.retain(["b"]);

    // The frame that draws the new image is the first that no longer draws the
    // old one, so the release follows the decode and never precedes it.
    expect(images.order).toEqual(["FromSvg", "FromSvg", "Release"]);
    expect(images.released).toEqual([{ id: 1 }]);
    expect(surface.holds("a")).toBe(false);
    expect(surface.holds("b")).toBe(true);
  });

  it("keeps every variant the caller still draws", () => {
    const images = fakeImages();
    const surface = createSvgChartImages(images.service);

    surface.image("quiet", () => "<svg id='quiet'/>");
    surface.image("emphasised", () => "<svg id='emphasised'/>");
    // A chart may hold two figures of the same payload — the quiet one and the one
    // with a series emphasised — because they are swapped on a pointer's edges.
    surface.retain(["quiet", "emphasised"]);
    expect(images.released).toEqual([]);

    // The emphasis moved to a third series: the two drawn figures stay, and the one
    // that is no longer drawn goes — after its replacement exists.
    surface.image("another", () => "<svg id='another'/>");
    surface.retain(["quiet", "another"]);
    expect(images.released).toEqual([{ id: 2 }]);
  });

  it("frees every image it holds on dispose, once", () => {
    const images = fakeImages();
    const surface = createSvgChartImages(images.service);

    surface.image("a", () => "<svg id='a'/>");
    surface.image("b", () => "<svg id='b'/>");
    surface.dispose();

    expect(images.released).toEqual([{ id: 1 }, { id: 2 }]);
    expect(surface.holds("a")).toBe(false);
    expect(surface.holds("b")).toBe(false);
    // Disposing twice is what a view's `dispose` and its owner's both do; the
    // second must not hand the host an image it has already freed.
    surface.dispose();
    expect(images.released).toHaveLength(2);
  });

  it("frees an image once even when the key is asked for again", () => {
    const images = fakeImages();
    const surface = createSvgChartImages(images.service);

    surface.image("payload", () => "<svg/>");
    surface.retain(["payload"]);
    surface.image("payload", () => "<svg/>");
    surface.retain(["payload"]);
    surface.dispose();

    // One decode, one release: `retain` is about what the screen draws, not about
    // what the caller asked for this frame.
    expect(images.created).toHaveLength(1);
    expect(images.released).toEqual([{ id: 1 }]);
  });
});
