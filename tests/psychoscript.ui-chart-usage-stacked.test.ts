/**
 * The Analytics range chart: the figure, the columns over it, and the tooltip.
 *
 * Three things are pinned here. First, parity: the figure is drawn from the same
 * pure geometry v1.4.0 drew from (`buildUsageGeometry`, `cacheHitRate`), so every
 * segment's rect is compared against that module's own segment, and the whole
 * document is compared against a golden string for a fixture small enough to read.
 * Second, the drawing itself: v1.4.0 put both axes, their ticks, the axis titles and
 * the bucket labels *inside* its `<svg>`, so they are inside the document here too
 * and not host text beside it. Third, the surface: the host draws no lines, so the
 * figure is one image with a transparent focusable box over each bucket — the hit
 * columns v1.4.0 built as buttons — and one tooltip whose rows are that bucket's
 * exact figures.
 *
 * The zone is the payload's own (`ZoneOffset`, no `Intl`): one fixture is dated in
 * +05:30, so a tick that followed the window's zone would print another day.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Bucket,
  type CostedTokens,
  emptyCostedTokens,
  type Usage,
} from "../src/contracts/dashboard.js";
import {
  bucketRangeText,
  buildUsageStackedChartModel,
  renderUsageStackedSvg,
  type UsageStackedChartModel,
  type UsageStackedChartPalette,
} from "../src/psychoscript/ui/charts/usage-stacked-chart.js";
import { formatBucketTick, type ZoneOffset } from "../src/shared/date-format.js";
import { formatExactCount } from "../src/shared/number-format.js";
import { buildUsageGeometry, DEFAULT_USAGE_SIZE } from "../src/ui/chart-geometry.js";
import { formatPercentTick, formatTokenCount } from "../src/ui/format.js";
import { slotShares } from "../src/ui/plot-rect.js";
import type { ProjectChartComposition } from "../src/ui/project-composition.js";
import { compositionTokenShare } from "../src/ui/project-composition.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* Fixtures ------------------------------------------------------------------ */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const FIRST_DAY_MS = Date.UTC(2026, 11, 2, 20, 0, 0);
/** 00:00 on 3 Dec in +05:30, so a bucket is one *local* day there. */
const FIRST_LOCAL_DAY_MS = Date.UTC(2026, 11, 2, 18, 30, 0);

/** A zone as the payload's own offset table reads it. */
const UTC: ZoneOffset = () => 0;
const IST: ZoneOffset = () => 19_800;

/**
 * The five inks and the three single-series inks, resolved for a theme.
 *
 * 1.4.0 carried them as CSS variables (`src/ui/styles.css:45-60`); an SVG cannot
 * read the window's theme, so the caller resolves the app's tokens and hands the
 * `#RRGGBBAA` answers over.
 */
const PALETTE: UsageStackedChartPalette = {
  categories: {
    cacheRead: "#51a2ffff",
    input: "#a684ffff",
    reasoning: "#00d5beff",
    output: "#9ae600ff",
    cacheWrite: "#00d3f2ff",
  },
  rate: "#ffb900ff",
  grid: "#ffffff14",
  axisText: "#969696ff",
};

function costed(
  input: Omit<CostedTokens, "total" | "apiEquivalentCostUsd" | "unpricedTokens" | "unknownTokens">,
): CostedTokens {
  const total = input.input + input.cacheRead + input.cacheWrite + input.output + input.reasoning;
  return {
    ...input,
    total,
    apiEquivalentCostUsd: total * 0.000003,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

/** A step's worth of tokens, so buckets differ in categories and height. */
function stepTokens(index: number): CostedTokens {
  return costed({
    cacheRead: 1200 + index * 130,
    input: 300 + index * 17,
    reasoning: 40 + (index % 3) * 25,
    output: 260 + (index % 4) * 31,
    cacheWrite: index % 5 === 0 ? 0 : 90 + index,
  });
}

/** One usage answer, its totals summed from the buckets the way the host does. */
function usageOf(buckets: Bucket[], fields: Partial<Usage> = {}): Usage {
  const totals = buckets.reduce<CostedTokens>((sum, bucket) => {
    sum.cacheRead += bucket.tokens.cacheRead;
    sum.input += bucket.tokens.input;
    sum.cacheWrite += bucket.tokens.cacheWrite;
    sum.output += bucket.tokens.output;
    sum.reasoning += bucket.tokens.reasoning;
    sum.total += bucket.tokens.total;
    sum.unpricedTokens += bucket.tokens.unpricedTokens;
    sum.unknownTokens += bucket.tokens.unknownTokens;
    const usd = bucket.tokens.apiEquivalentCostUsd;
    if (usd !== null) sum.apiEquivalentCostUsd = (sum.apiEquivalentCostUsd ?? 0) + usd;
    return sum;
  }, emptyCostedTokens());
  return {
    range: "24h",
    window: { sinceMs: buckets[0]?.startMs, untilMs: buckets.at(-1)?.endMs ?? FIRST_DAY_MS },
    bucketUnit: "hour",
    timeZone: "UTC",
    buckets,
    totals,
    stepCount: buckets.length,
    sessionCount: 2,
    stale: false,
    ...fields,
  };
}

/** Forty hourly buckets: the label stride skips some, which exercises the caption. */
const HOURLY: Bucket[] = Array.from({ length: 40 }, (_, index) => ({
  startMs: FIRST_DAY_MS + index * HOUR_MS,
  endMs: FIRST_DAY_MS + (index + 1) * HOUR_MS,
  tokens: index === 7 ? emptyCostedTokens() : stepTokens(index),
}));

/** Three local days in +05:30, so a window-zone tick would print another date. */
const DAILY: Bucket[] = Array.from({ length: 3 }, (_, index) => ({
  startMs: FIRST_LOCAL_DAY_MS + index * DAY_MS,
  endMs: FIRST_LOCAL_DAY_MS + (index + 1) * DAY_MS,
  tokens: stepTokens(index + 3),
}));

/** One bucket with two categories: small enough to pin the whole figure as a string. */
const ONE_BUCKET: Bucket[] = [
  {
    startMs: Date.UTC(2026, 11, 2, 12),
    endMs: Date.UTC(2026, 11, 2, 13),
    tokens: costed({ cacheRead: 1000, input: 500, reasoning: 0, output: 0, cacheWrite: 0 }),
  },
];

/** The chart's own model, as the panel's data builds it. */
function modelOf(usage: Usage, zone: ZoneOffset = UTC, extra: Record<string, unknown> = {}) {
  return buildUsageStackedChartModel({ usage, zone, palette: PALETTE, ...extra });
}

/* The harness --------------------------------------------------------------- */

/** One node the fake library handed back: its kind and the arguments it took. */
type RenderedNode = ReturnType<typeof hostUi.box>;

/** `ui.surface`: the props whole, so a test can read what was drawn. */
function surface(props: Record<string, unknown>): RenderedNode {
  return { kind: "surface", args: [props] };
}

const HOST_LIBRARY = { ...hostUi, surface };

let restoreHostLibrary: () => void;
let viewModule: typeof import("../src/psychoscript/ui/charts/usage-stacked-chart-view.js");

beforeAll(async () => {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === "@opencode/ui") return HOST_LIBRARY;
    return load.call(this, request, parent, isMain);
  };
  restoreHostLibrary = () => {
    loader._load = load;
  };
  viewModule = await import("../src/psychoscript/ui/charts/usage-stacked-chart-view.js");
});

afterAll(() => {
  restoreHostLibrary();
});

/* Reading the tree and the document ----------------------------------------- */

function childrenOf(node: unknown): unknown[] {
  if (node === null || typeof node !== "object") return [];
  const args = (node as RenderedNode).args;
  const last = args[args.length - 1];
  return Array.isArray(last) ? last : [];
}

function descendants(node: unknown): RenderedNode[] {
  const found: RenderedNode[] = [];
  const visit = (current: unknown): void => {
    if (current === null || typeof current !== "object") return;
    const rendered = current as RenderedNode;
    if (typeof rendered.kind !== "string") return;
    found.push(rendered);
    for (const child of childrenOf(rendered)) visit(child);
  };
  visit(node);
  return found;
}

function allOf(node: unknown, kind: string): RenderedNode[] {
  return descendants(node).filter((rendered) => rendered.kind === kind);
}

/** A node's props: every plain-object argument it was given, style and all. */
function propsOf(node: RenderedNode): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const arg of node.args) {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg)) continue;
    if (typeof (arg as { kind?: unknown }).kind === "string") continue;
    Object.assign(merged, arg);
  }
  return merged;
}

function texts(node: unknown): string[] {
  return allOf(node, "text").map((rendered) => String(rendered.args[0]));
}

/** The one surface in a tree, as the props it was given. */
function surfaceProps(node: unknown): Record<string, unknown> {
  const drawn = allOf(node, "surface");
  expect(drawn).toHaveLength(1);
  return propsOf(drawn[0]!);
}

/** The hit columns: the focusable, transparent boxes over the plot. */
function hitColumns(node: unknown): RenderedNode[] {
  return allOf(node, "box").filter((rendered) => {
    const props = propsOf(rendered);
    return props.focusable === true && props.fill === "#00000000";
  });
}

/**
 * The summary strip's cells, in reading order.
 *
 * One cell per figure, each with the line keys and the text lines it drew: what a
 * cell's own height comes from, so two states of the strip can be compared line for
 * line rather than field by field.
 */
function figureCells(
  node: unknown,
  chartKey: string,
): {
  key: string;
  lines: string[];
  text: string[];
  minH: Record<string, unknown>;
  lineHeight: Record<string, unknown>;
}[] {
  // The strip is a row until a figure explains itself and a focus group then, so the
  // cells are read off whichever node it is (`opencode.d.ts:1307-1311`).
  const strip = descendants(node).find((rendered) => {
    const props = rendered.args[1] as { key?: string } | undefined;
    return (
      (rendered.kind === "row" || rendered.kind === "frame") && props?.key === `${chartKey}-figures`
    );
  });
  expect(strip).toBeDefined();
  return childrenOf(strip!).map((child) => {
    const cell = child as RenderedNode;
    const props = cell.args[1] as { key?: string } | undefined;
    // Every text line the cell draws, however it wraps it: a value that explains
    // itself sits in its own focusable box, and a line the cell does not draw is
    // absent — which is exactly the difference a reserved line covers.
    const lines = descendants(cell).filter((line) => line.kind === "text");
    const minH: Record<string, unknown> = {};
    const lineHeight: Record<string, unknown> = {};
    for (const line of lines) {
      minH[String(propsOf(line).key)] = propsOf(line).minH;
      lineHeight[String(propsOf(line).key)] = propsOf(line).lineHeight;
    }
    return {
      key: String(props?.key),
      lines: lines.map((line) => String(propsOf(line).key)),
      text: lines.map((line) => String(line.args[0])),
      minH,
      lineHeight,
    };
  });
}

/**
 * The figure strip: the focus group over the summary cells.
 *
 * It is a plain row until a figure explains itself and a frame then, so both kinds
 * are searched (`opencode.d.ts:1307-1311`).
 */
function stripOf(node: unknown, chartKey: string): RenderedNode {
  const strip = descendants(node).find(
    (rendered) =>
      (rendered.kind === "row" || rendered.kind === "frame") &&
      propsOf(rendered).key === `${chartKey}-figures`,
  );
  expect(strip).toBeDefined();
  return strip!;
}

/** The stop that explains a figure, by the line key the frame gives it. */
function stopOf(node: unknown): RenderedNode {
  const stop = allOf(node, "box").find((rendered) => propsOf(rendered).key === "explained");
  expect(stop).toBeDefined();
  return stop!;
}

/** The value line inside the stop: the line that carries the explanation. */
function explainedLineOf(node: unknown): RenderedNode {
  const line = allOf(stopOf(node), "text").find((rendered) => propsOf(rendered).key === "value");
  expect(line).toBeDefined();
  return line!;
}

/** One pointer arrival or departure on a node's own handler. */
function hoverNode(node: RenderedNode, entered: boolean): void {
  const onHover = propsOf(node).onHover as ((event: { entered?: boolean }) => void) | undefined;
  expect(onHover, "the node declares no onHover").toBeTypeOf("function");
  onHover?.({ entered });
}

/** One key press on a node's own handler, as the host reports it. */
function pressKey(node: RenderedNode, keyName: string): void {
  const onKey = propsOf(node).onKey as ((event: { keyName?: string }) => void) | undefined;
  expect(onKey, "the node declares no onKey").toBeTypeOf("function");
  onKey?.({ keyName });
}

/** One element's attributes, as the document spells them. */
function attributesOf(part: string, svg: string): Record<string, string>[] {
  const found = new RegExp(`<[a-z]+ data-part="${part}"([^>]*)/?>`, "gu");
  const rows: Record<string, string>[] = [];
  for (const match of svg.matchAll(found)) {
    const attributes: Record<string, string> = {};
    for (const pair of (match[1] ?? "").matchAll(/([a-z0-9-]+)="([^"]*)"/gu)) {
      attributes[pair[1] as string] = pair[2] as string;
    }
    rows.push(attributes);
  }
  return rows;
}

interface FakeImages {
  readonly created: string[];
  readonly released: unknown[];
  readonly order: string[];
  readonly service: ImagesService;
}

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

function viewFor(images: FakeImages): {
  view: import("../src/psychoscript/ui/charts/usage-stacked-chart-view.js").UsageStackedChartView;
  fires: number[];
} {
  const fires: number[] = [];
  const view = viewModule.createUsageStackedChartView({
    images: images.service,
    fire: () => {
      fires.push(fires.length);
    },
  });
  return { view, fires };
}

/* Model parity -------------------------------------------------------------- */

describe("the Analytics range chart's model", () => {
  it("uses the shared geometry v1.4.0 placed every bar from", () => {
    const usage = usageOf(HOURLY);
    const model = modelOf(usage);
    const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);

    // The geometry is 1.4.0's own module: nothing here recomputes a placement.
    expect(model.geometry.bars).toHaveLength(geometry.bars.length);
    expect(model.geometry.slot).toBe(geometry.slot);
    expect(model.geometry.barWidth).toBe(geometry.barWidth);
    expect(model.geometry.scaleMax).toBe(geometry.scaleMax);
    expect(model.geometry.visibleCategories).toEqual(geometry.visibleCategories);
    expect(model.geometry.labelIndexes).toEqual(geometry.labelIndexes);
    expect(model.geometry.ticks).toEqual(geometry.ticks);
    expect(model.geometry.cacheRateTicks).toEqual(geometry.cacheRateTicks);
    expect(model.geometry.cacheRatePath).toBe(geometry.cacheRatePath);
  });

  it("draws only the categories with usage in this range, and totals them", () => {
    const usage = usageOf(DAILY);
    const model = modelOf(usage, IST);
    const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);

    expect(model.legend.map((entry) => entry.label)).toEqual(
      geometry.visibleCategories.map((category) => category.label),
    );
    for (const category of geometry.visibleCategories) {
      const entry = model.legend.find((item) => item.key === category.key);
      expect(entry?.value).toBe(formatTokenCount(usage.totals[category.key]));
      // A legend swatch is painted with the exact ink the figure was drawn with.
      expect(entry?.fill).toBe(PALETTE.categories[category.key]);
    }
    // A category the range never used is absent from the legend entirely.
    const withZero = modelOf(
      usageOf([
        {
          startMs: FIRST_DAY_MS,
          endMs: FIRST_DAY_MS + HOUR_MS,
          tokens: costed({ cacheRead: 10, input: 5, reasoning: 0, output: 0, cacheWrite: 0 }),
        },
      ]),
    );
    expect(withZero.legend.map((entry) => entry.label)).not.toContain("Cache Write");
  });

  it("names each bucket the way v1.4.0 labelled its button", () => {
    const usage = usageOf(DAILY, { bucketUnit: "day", timeZone: "Asia/Kolkata" });
    const model = modelOf(usage, IST);
    const first = usage.buckets[0]!;
    const reading = model.readings[0]!;

    // Tick, exact total, every visible category, cache rate
    // (`74e8fcfd:src/ui/components/usage-chart.tsx:242-254`).
    expect(reading.ariaLabel).toContain(
      `3 Dec: total ${formatExactCount(first.tokens.total)} tokens`,
    );
    expect(reading.ariaLabel).toContain(`Cache Read ${formatExactCount(first.tokens.cacheRead)}`);
    expect(reading.ariaLabel).toMatch(/cache rate \d+\.\d{2}%/);
    // The tooltip's head is the bucket's printed range and its exact total.
    expect(reading.head.label).toBe("3 Dec");
    expect(reading.head.value).toBe(formatExactCount(first.tokens.total));
    expect(bucketRangeText(first.startMs, first.endMs, "day", IST)).toBe("3 Dec");
    // Then one row per visible category, and the rate last.
    expect(reading.details.map((detail) => detail.label)).toEqual([
      "Cache Read",
      "Input",
      "Reasoning",
      "Output",
      "Cache Write",
      "Cache rate",
    ]);
    expect(reading.details.at(-1)?.value).toBe(reading.rateText);
  });

  it("reports no rate for a bucket with no input-side traffic", () => {
    const model = modelOf(usageOf(HOURLY));

    // Bucket 7 has no tokens at all: an empty bucket, not a 0% rate.
    expect(model.readings[7]?.rateText).toBe("—");
    expect(model.geometry.bars[7]?.segments).toHaveLength(0);
    expect(model.readings[8]?.rateText).not.toBe("—");
  });

  it("captions the range when the axis cannot label its final bucket", () => {
    const usage = usageOf(HOURLY);
    const model = modelOf(usage);
    const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);

    expect(geometry.labelIndexes).not.toContain(usage.buckets.length - 1);
    // v1.4.0 captioned the range's *last instant*, one millisecond inside the final
    // half-open bucket (`74e8fcfd:src/ui/format.ts:233-245`): an hourly range ends at
    // the last minute of its last hour, not at the next hour's boundary. The last
    // bucket here opens at 11:00 UTC and closes at 12:00.
    expect(model.caption).toBe("Through 11:59");
    expect(model.caption).not.toBe(
      `Through ${formatBucketTick(usage.buckets.at(-1)!.endMs, "hour", UTC)}`,
    );
    // A range whose last bucket is labelled needs no caption at all.
    expect(modelOf(usageOf(DAILY)).caption).toBeUndefined();
  });

  it("says so when the range has no bucket", () => {
    const model = modelOf(usageOf([]));

    expect(model.readings).toEqual([]);
    expect(model.legend).toEqual([]);
    expect(model.empty).toBe("No activity in this range.");
    // A page's own sentence wins, as `UsageChart`'s `emptyMessage` did.
    expect(modelOf(usageOf([]), UTC, { empty: "Nothing here." }).empty).toBe("Nothing here.");
  });

  it("carries a page's own figures after the two shared ones", () => {
    const model = modelOf(usageOf(DAILY, { bucketUnit: "day" }), UTC, {
      figures: [{ key: "sessions", label: "Sessions", value: "4" }],
    });

    expect(model.figures.map((figure) => figure.label)).toEqual([
      "Total tokens",
      "API-equivalent estimate",
      "Sessions",
    ]);
    expect(model.figures[0]?.emphasis).toBe("primary");
  });

  it("carries the estimate's own explanation on the figure that prints it", () => {
    // 1.4.0's `EstimateInfo` (`74e8fcfd:src/ui/components/estimate.tsx:10-28`):
    // list prices rather than billed spend, then what the estimate leaves out, the
    // unknown tokens before the unpriced ones.
    const leaving: Bucket[] = [
      {
        startMs: FIRST_DAY_MS,
        endMs: FIRST_DAY_MS + HOUR_MS,
        tokens: {
          ...costed({ cacheRead: 1000, input: 500, reasoning: 0, output: 0, cacheWrite: 0 }),
          unpricedTokens: 7,
          unknownTokens: 5,
        },
      },
    ];
    const leavingCost = modelOf(usageOf(leaving)).figures.find((figure) => figure.key === "cost");
    expect(leavingCost?.title).toBe(
      [
        "API-equivalent estimate from list prices, not actual subscription spend.",
        "5 unknown tokens are excluded from the estimate.",
        "7 unpriced tokens are excluded from the estimate.",
      ].join(" "),
    );

    // A figure that left nothing out still says it is an estimate: 1.4.0 did not
    // make the qualification depend on a loss.
    const allPriced = modelOf(usageOf(DAILY), IST).figures.find((figure) => figure.key === "cost");
    expect(allPriced?.title).toBe(
      "API-equivalent estimate from list prices, not actual subscription spend. All reported tokens are priced; the figure is still an estimate.",
    );

    // The selected project's figure carried its own `EstimateInfo`, over the
    // project's totals and not the range's (`74e8fcfd:src/ui/components/usage-chart.tsx:192`).
    const usage = usageOf(DAILY);
    const composed = modelOf(usage, IST, { composition: compositionOf(usage) });
    const project = composed.figures.find((figure) => figure.key === "composition");
    expect(project?.title).toBe(
      "API-equivalent estimate from list prices, not actual subscription spend. All reported tokens are priced; the figure is still an estimate.",
    );
  });

  it("keys a rebuild by the data, the inks, the size and the zone", () => {
    const usage = usageOf(DAILY);
    const base = modelOf(usage, IST).version;
    // A payload that is the same answers the same key, or every frame would decode.
    expect(modelOf(usage, IST).version).toBe(base);
    expect(modelOf(usage, UTC).version).not.toBe(base);
    expect(modelOf(usage, IST, { palette: { ...PALETTE, rate: "#ffffffff" } }).version).not.toBe(
      base,
    );
    expect(
      modelOf(usage, IST, {
        size: { ...DEFAULT_USAGE_SIZE, width: 640 },
      }).version,
    ).not.toBe(base);
    // A bucket whose counts moved draws different bars, so it draws a new figure.
    // (`total` alone would not: it is the same sum the segments already key.)
    const moved: Bucket[] = usage.buckets.map((bucket, index) =>
      index === 0
        ? { ...bucket, tokens: { ...bucket.tokens, cacheRead: bucket.tokens.cacheRead + 1 } }
        : bucket,
    );
    expect(modelOf(usageOf(moved), IST).version).not.toBe(base);
  });
});

/* The figure ---------------------------------------------------------------- */

describe("the Analytics range chart's figure", () => {
  it("draws every segment exactly where the shared geometry puts it", () => {
    const usage = usageOf(HOURLY);
    const model = modelOf(usage);
    const drawn = attributesOf("segment", renderUsageStackedSvg(model));

    // One rect per visible segment, in the geometry's own order.
    expect(drawn).toHaveLength(
      model.geometry.bars.reduce((sum, bar) => sum + bar.segments.length, 0),
    );
    let index = 0;
    for (const bar of model.geometry.bars) {
      for (const segment of bar.segments) {
        const rect = drawn[index]!;
        expect(rect["data-category"]).toBe(segment.key);
        expect(Number(rect.x)).toBeCloseTo(segment.x, 2);
        expect(Number(rect.y)).toBeCloseTo(segment.y, 2);
        expect(Number(rect.width)).toBeCloseTo(segment.width, 2);
        expect(Number(rect.height)).toBeCloseTo(segment.height, 2);
        // The radius is 1.4.0's, constrained by the segment's own size.
        expect(Number(rect.rx)).toBeCloseTo(segment.radius, 2);
        expect(Number(rect.ry)).toBeCloseTo(segment.radius, 2);
        // And the ink is the resolved category colour, never a CSS variable.
        expect(rect.fill).toBe(PALETTE.categories[segment.key]);
        index += 1;
      }
    }
  });

  it("puts both axes, their ticks, the titles and the bucket labels in the figure", () => {
    const usage = usageOf(DAILY, { bucketUnit: "day", timeZone: "Asia/Kolkata" });
    const model = modelOf(usage, IST);
    const svg = renderUsageStackedSvg(model);

    // 1.4.0 drew them inside its `<svg>` (`usage-chart.tsx:390-540`), so they are
    // inside the document here: an axis as host text beside the image could not
    // line up with a figure the host scales.
    const grid = attributesOf("grid", svg);
    expect(grid).toHaveLength(model.geometry.ticks.length);
    model.geometry.ticks.forEach((tick, tickIndex) => {
      expect(Number(grid[tickIndex]?.y1)).toBeCloseTo(tick.y, 2);
      expect(Number(grid[tickIndex]?.x1)).toBeCloseTo(model.geometry.plot.left, 2);
      expect(Number(grid[tickIndex]?.x2)).toBeCloseTo(model.geometry.plot.right, 2);
      expect(svg).toContain(`>${formatTokenCount(tick.value)}</text>`);
    });
    const marks = attributesOf("tick-mark", svg);
    expect(marks).toHaveLength(model.geometry.cacheRateTicks.length);
    model.geometry.cacheRateTicks.forEach((tick, tickIndex) => {
      expect(Number(marks[tickIndex]?.y1)).toBeCloseTo(tick.y, 2);
      expect(svg).toContain(`>${formatPercentTick(tick.value)}</text>`);
    });
    expect(svg).toContain(">TOKEN USAGE</text>");
    expect(svg).toContain(">CACHE HIT RATE</text>");
    // The bucket labels are the payload's own zone read back.
    expect(svg).toContain(">3 Dec</text>");
    expect(svg).toContain(">5 Dec</text>");
  });

  it("draws the cache-hit rate as the line 1.4.0 drew", () => {
    const model = modelOf(usageOf(DAILY), IST);
    const svg = renderUsageStackedSvg(model);
    const [line] = attributesOf("rate-line", svg);

    expect(line?.d).toBe(model.geometry.cacheRatePath);
    // `.qg-chart__rate-line`: the rate's own ink, 1.25 wide, round joins
    // (`src/ui/styles.css:1374-1381`).
    expect(line?.stroke).toBe(PALETTE.rate);
    expect(line?.["stroke-width"]).toBe("1.25");
    expect(line?.["stroke-linecap"]).toBe("round");
    expect(line?.fill).toBe("none");
    // More than one point draws a path and no dot.
    expect(model.geometry.cacheRatePoints.length).toBeGreaterThan(1);
    expect(attributesOf("rate-point", svg)).toHaveLength(0);
  });

  it("marks a lone rate with a point, as the dashboard did", () => {
    const model = modelOf(usageOf(ONE_BUCKET));
    const svg = renderUsageStackedSvg(model);
    const [point] = attributesOf("rate-point", svg);

    expect(model.geometry.cacheRatePoints).toHaveLength(1);
    expect(Number(point?.cx)).toBeCloseTo(model.geometry.cacheRatePoints[0]!.x, 2);
    expect(Number(point?.cy)).toBeCloseTo(model.geometry.cacheRatePoints[0]!.y, 2);
    expect(point?.fill).toBe(PALETTE.rate);
  });

  it("is the golden figure for one bucket", () => {
    const model = modelOf(usageOf(ONE_BUCKET));

    expect(renderUsageStackedSvg(model)).toBe(GOLDEN);
  });
});

/* The golden figure ---------------------------------------------------------- */

/**
 * The whole document for one bucket, element for element.
 *
 * A golden rather than an assertion per element, because what the picture looks
 * like is the contract: a coordinate, an ink or an attribute that moves shows up
 * as one line of the diff instead of passing every count in the file. The fixture
 * is the smallest that still draws both axes, both segment inks, the rate point
 * and a bucket label.
 */
const GOLDEN =
  '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="260" viewBox="0 0 9' +
  '00 260" role="img" aria-label="Hourly token usage. Stacked token usage with a cach' +
  'e hit rate on the right axis."><line data-part="grid" x1="48" x2="854" y1="236' +
  '" y2="236" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" data-a' +
  'xis="tokens" x="40" y="239" text-anchor="end" font-size="10" font-family="u' +
  'i-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fil' +
  'l="#969696ff">0</text><line data-part="grid" x1="48" x2="854" y1="208" y2="' +
  '208" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" data-axis="to' +
  'kens" x="40" y="211" text-anchor="end" font-size="10" font-family="ui-sans-s' +
  'erif, system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fill="#969' +
  '696ff">200</text><line data-part="grid" x1="48" x2="854" y1="180" y2="180" ' +
  'stroke="#ffffff14" stroke-width="1"/><text data-part="axis" data-axis="tokens"' +
  ' x="40" y="183" text-anchor="end" font-size="10" font-family="ui-sans-serif, ' +
  'system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fill="#969696ff' +
  '">400</text><line data-part="grid" x1="48" x2="854" y1="152" y2="152" strok' +
  'e="#ffffff14" stroke-width="1"/><text data-part="axis" data-axis="tokens" x="' +
  '40" y="155" text-anchor="end" font-size="10" font-family="ui-sans-serif, syste' +
  'm-ui, sans-serif" style="font-variant-numeric: tabular-nums" fill="#969696ff">600' +
  '</text><line data-part="grid" x1="48" x2="854" y1="124" y2="124" stroke="#f' +
  'fffff14" stroke-width="1"/><text data-part="axis" data-axis="tokens" x="40" y' +
  '="127" text-anchor="end" font-size="10" font-family="ui-sans-serif, system-ui, ' +
  'sans-serif" style="font-variant-numeric: tabular-nums" fill="#969696ff">800</text' +
  '><line data-part="grid" x1="48" x2="854" y1="96" y2="96" stroke="#ffffff14' +
  '" stroke-width="1"/><text data-part="axis" data-axis="tokens" x="40" y="99"' +
  ' text-anchor="end" font-size="10" font-family="ui-sans-serif, system-ui, sans-ser' +
  'if" style="font-variant-numeric: tabular-nums" fill="#969696ff">1.0k</text><line ' +
  'data-part="grid" x1="48" x2="854" y1="68" y2="68" stroke="#ffffff14" strok' +
  'e-width="1"/><text data-part="axis" data-axis="tokens" x="40" y="71" text-an' +
  'chor="end" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif" sty' +
  'le="font-variant-numeric: tabular-nums" fill="#969696ff">1.2k</text><line data-par' +
  't="grid" x1="48" x2="854" y1="40" y2="40" stroke="#ffffff14" stroke-width=' +
  '"1"/><text data-part="axis" data-axis="tokens" x="40" y="43" text-anchor="e' +
  'nd" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif" style="fon' +
  't-variant-numeric: tabular-nums" fill="#969696ff">1.4k</text><line data-part="grid' +
  '" x1="48" x2="854" y1="12" y2="12" stroke="#ffffff14" stroke-width="1"/><' +
  'text data-part="axis" data-axis="tokens" x="40" y="15" text-anchor="end" fon' +
  't-size="10" font-family="ui-sans-serif, system-ui, sans-serif" style="font-varian' +
  't-numeric: tabular-nums" fill="#969696ff">1.6k</text><text data-part="axis-title"' +
  ' data-axis="tokens" x="48" y="6" text-anchor="start" font-size="10" font-fam' +
  'ily="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-num' +
  's" fill="#969696ff" font-weight="550" letter-spacing="0.06em">TOKEN USAGE</text' +
  '><text data-part="axis-title" data-axis="rate" x="854" y="6" text-anchor="end' +
  '" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif" style="font-' +
  'variant-numeric: tabular-nums" fill="#ffb900ff" font-weight="550" letter-spacing=' +
  '"0.06em">CACHE HIT RATE</text><line data-part="tick-mark" x1="854" x2="858" y1' +
  '="236" y2="236" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" ' +
  'data-axis="rate" x="862" y="239" text-anchor="start" font-size="10" font-fam' +
  'ily="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-num' +
  's" fill="#ffb900ff">0%</text><line data-part="tick-mark" x1="854" x2="858" y1' +
  '="180" y2="180" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" ' +
  'data-axis="rate" x="862" y="183" text-anchor="start" font-size="10" font-fam' +
  'ily="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-num' +
  's" fill="#ffb900ff">25%</text><line data-part="tick-mark" x1="854" x2="858" y' +
  '1="124" y2="124" stroke="#ffffff14" stroke-width="1"/><text data-part="axis"' +
  ' data-axis="rate" x="862" y="127" text-anchor="start" font-size="10" font-fa' +
  'mily="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-nu' +
  'ms" fill="#ffb900ff">50%</text><line data-part="tick-mark" x1="854" x2="858" ' +
  'y1="68" y2="68" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" ' +
  'data-axis="rate" x="862" y="71" text-anchor="start" font-size="10" font-fami' +
  'ly="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-nums' +
  '" fill="#ffb900ff">75%</text><line data-part="tick-mark" x1="854" x2="858" y1' +
  '="12" y2="12" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" da' +
  'ta-axis="rate" x="862" y="15" text-anchor="start" font-size="10" font-family' +
  '="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-nums"' +
  ' fill="#ffb900ff">100%</text><rect data-part="segment" data-category="cacheRead"' +
  ' x="160.84" y="96" width="580.32" height="140" rx="1" ry="1" fill="#51a2f' +
  'fff"/><rect data-part="segment" data-category="input" x="160.84" y="25" width' +
  '="580.32" height="70" rx="1" ry="1" fill="#a684ffff"/><path data-part="rate' +
  '-line" d="M 451.00 86.67 L 451.00 86.67" fill="none" stroke="#ffb900ff" stroke-' +
  'width="1.25" stroke-linecap="round" stroke-linejoin="round"/><circle data-part=' +
  '"rate-point" cx="451" cy="86.67" r="2" fill="#ffb900ff"/><text data-part="a' +
  'xis" data-axis="buckets" x="451" y="252" text-anchor="middle" font-size="10' +
  '" font-family="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: ' +
  'tabular-nums" fill="#969696ff">12:00</text></svg>';

/* The surface --------------------------------------------------------------- */

/** The box that owns the surface: the figure's own frame. */
function plotBox(node: unknown): RenderedNode {
  const drawn = allOf(node, "box").find((rendered) =>
    childrenOf(rendered).some((child) => (child as RenderedNode | null)?.kind === "surface"),
  );
  expect(drawn).toBeDefined();
  return drawn as RenderedNode;
}

describe("the Analytics range chart's surface", () => {
  it("draws one focusable transparent column per bucket, named as 1.4.0 named it", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const tree = view.render(model);

    const hits = hitColumns(tree);
    expect(hits).toHaveLength(model.readings.length);
    model.readings.forEach((reading, index) => {
      const props = propsOf(hits[index]!);
      // v1.4.0's `<button class="qg-chart__hit">`: one per bucket, reachable by
      // Tab, labelled with the whole bucket.
      expect(props.label).toBe(reading.ariaLabel);
      expect(props.focusable).toBe(true);
      // It answers a press, so it says it is a control (`opencode.d.ts:154`, `:698`,
      // `:929-930`): a focusable box with a name and no role was reached by Tab and
      // read as nothing.
      expect(props.role).toBe("button");
    });
    // The buckets are one focus group on a frame, which is the only node that takes
    // one (`opencode.d.ts:1307-1311`): one Tab stop for the plot, the arrow keys
    // between the columns, and Space or Return pressing the focused one. Without it
    // the boxes above were reachable and no key pressed them.
    const group = descendants(tree).find((node) => propsOf(node).key === `${model.key}-hits`)!;
    expect(group.kind).toBe("frame");
    // The buckets are a row of buttons, so the set is a `group`: a `list` focus group
    // moves on Up and Down only (`opencode.d.ts:1308`), which would leave Left and
    // Right dead on the row a reader walks. Return is the key that costs.
    expect(propsOf(group).role).toBe("group");
    expect(propsOf(group).focusGroup).toBe(true);
    // The figure is one image, fitted proportionally, named like its `<svg>` was.
    const figure = surfaceProps(tree);
    expect(figure.fit).toBe("contain");
    expect(figure.w).toBe("full");
    expect(figure.h).toBe("full");
    expect(figure.image).toEqual({ id: 1 });
    expect(figure.label).toBe(model.label);
    view.dispose();
  });

  it("shapes the plot box as the figure, so a column sits over its own bar", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const box = plotBox(view.render(model));
    const style = propsOf(box);

    // The shares below are shares of the drawing only when the box is the drawing's
    // own shape; `contain` centres what it fits, so any other box letterboxes it.
    expect(style.aspect).toBeCloseTo(model.size.width / model.size.height, 10);
    const plot = model.geometry.plot;
    // The columns are the plot's inset, in the plot's own shares: the axis strips
    // beside them stay out of the hit area, as 1.4.0's absolutely placed buttons did.
    const above = descendants(view.render(model)).find(
      (rendered) => (rendered.args[0] as { key?: string } | undefined)?.key === "above-plot",
    );
    expect(above).toBeDefined();
    expect(propsOf(above!).h).toBe(`${(plot.top / model.size.height) * 100}%`);
    const columns = allOf(view.render(model), "row").find(
      (rendered) =>
        (rendered.args[1] as { key?: string } | undefined)?.key === `${model.key}-columns`,
    );
    expect(columns).toBeDefined();
    const columnProps = propsOf(columns!);
    expect(columnProps.w).toBe(`${(plot.width / model.size.width) * 100}%`);
    expect(columnProps.gap).toBe(0);
    // Each column carries its own slot's share instead of one equal nth of the row:
    // a `cols` row divides to whatever the host can lay out, and a slot is where the
    // bar is. The next test pins the numbers.
    expect(columnProps.cols).toBeUndefined();
    view.dispose();
  });

  it("places each column by its own slot, as 1.4.0 positioned its buttons", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(HOURLY));
    const plot = model.geometry.plot;
    const drawn = hitColumns(view.render(model));

    expect(drawn).toHaveLength(model.readings.length);
    // `slotShares(plot, slotX, slot)` is what 1.4.0's absolute `left`/`width` were
    // (`src/ui/plot-rect.ts:59`, applied at `chart-layout.ts:28-39`), so a column
    // sits over the bars it names rather than in the layout's own division.
    let placed = 0;
    model.readings.forEach((reading, index) => {
      const slot = slotShares(plot, model.geometry.slotX(index), model.geometry.slot);
      const props = propsOf(drawn[index]!);
      expect(props.w).toBe(`${slot.width}%`);
      expect(props.label).toBe(reading.ariaLabel);
      // A slot begins where the previous one ended, so the columns tile the plot.
      expect(slot.left).toBeCloseTo(placed, 9);
      placed += slot.width;
    });
    expect(placed).toBeCloseTo(100, 9);
    view.dispose();
  });

  it("tiles the plot exactly at a density a slot cannot be floored at", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    // 1,100 hourly buckets: 0.73 chart units a slot, under the one unit `slotShares`
    // widens a slot to (`src/ui/plot-rect.ts:59-64`).
    const dense: Bucket[] = Array.from({ length: 1100 }, (_, index) => ({
      startMs: FIRST_DAY_MS + index * HOUR_MS,
      endMs: FIRST_DAY_MS + (index + 1) * HOUR_MS,
      tokens: stepTokens(index),
    }));
    const model = modelOf(usageOf(dense));
    const plot = model.geometry.plot;
    expect(model.geometry.slot).toBeLessThan(1);
    // Laid out end to end, floored slots would claim 136% of the plot, and every
    // column past its right edge would sit on the rate axis.
    const floored = slotShares(plot, model.geometry.slotX(0), model.geometry.slot).width;
    expect(floored * model.readings.length).toBeCloseTo(136.5, 1);

    const widths = hitColumns(view.render(model)).map((node) =>
      Number(String(propsOf(node).w).replace("%", "")),
    );
    expect(widths).toHaveLength(model.readings.length);
    // Every column is its own slot's share of the plot, so the row ends at its edge.
    expect(widths.reduce((sum, width) => sum + width, 0)).toBeCloseTo(100, 6);
    view.dispose();
  });

  it("opens one tooltip on the inspected bucket, with that bucket's own figures", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const idle = allOf(view.render(model), "tooltip")[0]!;
    const idleProps = propsOf(idle);
    // Nothing is inspected, so nothing shows and a bare hover opens nothing: the
    // reading is the tooltip, and 1.4.0 drew no empty one.
    expect(idleProps.open).toBe(false);
    expect(idleProps.disabled).toBe(true);
    expect(idleProps.side).toBe("top");

    const hover = propsOf(hitColumns(view.render(model))[1]!).onHover as (event: {
      kind: "hover";
      entered: boolean;
    }) => void;
    hover({ kind: "hover", entered: true });
    expect(view.inspected()).toBe(1);
    expect(fires).toHaveLength(1);

    const drawn = view.render(model);
    const shown = allOf(drawn, "tooltip")[0]!;
    const props = propsOf(shown);
    expect(props.open).toBe(true);
    expect(props.disabled).toBe(false);
    const body = texts(childrenOf(shown)[1]);
    const reading = model.readings[1]!;
    expect(body).toContain(reading.head.label);
    expect(body).toContain(reading.head.value);
    for (const detail of reading.details) {
      expect(body).toContain(detail.label);
      expect(body).toContain(detail.value);
    }
    // The rate is the last row, as v1.4.0's output carried it.
    expect(body).toContain("Cache rate");
    expect(body.at(-1)).toBe(reading.rateText);
    // The tooltip cost a node, not a decode.
    expect(images.created).toHaveLength(1);
    view.dispose();
  });

  it("keeps the reading while the pointer walks the plot, and clears it on the plot's departure", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const hoverOf = (index: number) =>
      propsOf(hitColumns(view.render(model))[index]!).onHover as (event: {
        kind: "hover";
        entered: boolean;
      }) => void;
    const plotHover = () =>
      propsOf(
        allOf(view.render(model), "row").find(
          (rendered) =>
            (rendered.args[1] as { key?: string } | undefined)?.key === `${model.key}-columns`,
        )!,
      ).onHover as (event: { kind: "hover"; entered: boolean }) => void;

    hoverOf(2)({ kind: "hover", entered: true });
    expect(view.inspected()).toBe(2);
    // Passing over another column reads that one: one reading after another, never
    // a blank frame between them (`usage-chart.tsx:470-475`).
    hoverOf(1)({ kind: "hover", entered: true });
    expect(view.inspected()).toBe(1);
    // A column's own departure is not the hit surface's: 1.4.0 put the leave on
    // the container (`usage-chart.tsx:458-461`), so walking off one bucket keeps
    // the reading the next arrival is about to replace.
    hoverOf(2)({ kind: "hover", entered: false });
    expect(view.inspected()).toBe(1);
    hoverOf(1)({ kind: "hover", entered: false });
    expect(view.inspected()).toBe(1);
    // Leaving the plot itself ends it.
    plotHover()({ kind: "hover", entered: false });
    expect(view.inspected()).toBeUndefined();
    expect(fires).toHaveLength(3);
    view.dispose();
  });

  it("inspects a bucket on a press, which is the keyboard's way in", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const press = propsOf(hitColumns(view.render(model))[1]!).onPress as () => void;

    // A box reports no focus arriving, so a Tab plus Enter or Space is what
    // inspects a column from the keyboard: 1.4.0's `onFocus` had no host event.
    press();
    expect(view.inspected()).toBe(1);
    const body = texts(childrenOf(allOf(view.render(model), "tooltip")[0]!)[1]);
    expect(body).toContain(model.readings[1]!.head.value);
    view.dispose();
  });

  it("decodes one image per figure and frees it only after the next one", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    view.render(model);
    view.render(model);
    view.render(modelOf(usageOf(DAILY), IST));
    // The same data is the same version: one decode, however many frames draw it.
    expect(images.created).toHaveLength(1);

    // Another range draws another figure, and the old image is freed only once the
    // new one exists.
    view.render(modelOf(usageOf(HOURLY)));
    expect(images.order).toEqual(["FromSvg", "FromSvg", "Release"]);
    expect(images.released).toEqual([{ id: 1 }]);
    view.dispose();
    expect(images.released).toEqual([{ id: 1 }, { id: 2 }]);
    // Disposing twice is what a view's `dispose` and its owner's both do.
    view.dispose();
    expect(images.released).toHaveLength(2);
  });

  it("decodes only the figure a frame shows, never the one it replaces", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    // A badge can be emphasised before the first frame draws — a restored pin, or a
    // pointer that arrived while the payload was still arriving. The emphasised
    // figure is the picture, so decoding the quiet one on the way to it would be two
    // decodes for one frame.
    view.hover("cacheRead");
    const first = view.render(model);
    expect(images.created).toHaveLength(1);
    expect(surfaceProps(first).image).toEqual({ id: 1 });

    // Leaving the badge draws the quiet figure, and only now decodes it.
    view.hover(undefined);
    view.render(model);
    expect(images.created).toHaveLength(2);
    // Both are held, so arriving again is still free.
    view.hover("cacheRead");
    view.render(model);
    expect(images.created).toHaveLength(2);
    view.dispose();
  });

  it("hovers the explanation 1.4.0's info affordance carried", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const cost = model.figures.find((figure) => figure.key === "cost");
    expect(cost?.title).toBeDefined();

    // The figure's value carries the whole qualification as its hover title, which
    // is where a host figure puts what 1.4.0's `EstimateInfo` popover said
    // (`chart-frame.ts:213-221`, `:480-493`).
    const valued = allOf(view.render(model), "text").filter(
      (rendered) => String(rendered.args[0]) === cost?.value,
    );
    expect(valued).toHaveLength(1);
    expect(propsOf(valued[0]!).help).toBe(cost?.title);
    view.dispose();
  });

  it("explains a figure through one press on its stop, named by 1.4.0's sentence", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const usage = usageOf(DAILY);
    const model = modelOf(usage, IST);
    const cost = model.figures.find((figure) => figure.key === "cost");
    /** The stops that explain a figure: the host's focus is opt-in. */
    const explained = (tree: unknown) =>
      allOf(tree, "box").filter(
        (rendered) => propsOf(rendered).focusable === true && propsOf(rendered).key === "explained",
      );
    /** The value a stop wraps: the line whose `help` is the explanation. */
    const valueLineOf = (stop: RenderedNode) =>
      descendants(stop).find((line) => line.kind === "text" && propsOf(line).key === "value")!;

    // 1.4.0's `EstimateInfo` was a tooltip trigger with `triggerTabIndex={0}` whose
    // tooltip opened as it took focus, and a separate `sr-only` name over it
    // (`74e8fcfd:src/ui/components/estimate.tsx:30-46`). A host node reports no focus
    // event (`opencode.d.ts:220`), so a press opens the explanation instead: the stop
    // says what the estimate leaves out, and `helpOpen` holds its tooltip open
    // (`opencode.d.ts:705-709`).
    const stops = explained(view.render(model));
    expect(stops).toHaveLength(1);
    // It takes a press, so it says what it is (`opencode.d.ts:154`, `:698`, `:929-930`),
    // and 1.4.0 named its trigger with a short sentence over the tooltip's own text
    // (`74e8fcfd:src/ui/components/estimate.tsx:40`): the visible label is the cell's
    // own line above the stop, so the name is neither it nor the paragraph.
    expect(propsOf(stops[0]!).role).toBe("button");
    expect(propsOf(stops[0]!).label).toBe("About the API-equivalent estimate");
    expect(propsOf(stops[0]!).label).not.toBe(cost?.title);
    expect(texts(stops[0]!)).toEqual([cost?.value]);
    // Nothing is held open until the stop is pressed.
    expect(propsOf(valueLineOf(stops[0]!)).helpOpen).toBeUndefined();
    expect(propsOf(valueLineOf(stops[0]!)).help).toBe(cost?.title);

    // The strip is the focus group that makes the press reachable: a role and a focus
    // flag are not enough on their own (`opencode.d.ts:1307-1311`).
    const strip = descendants(view.render(model)).find(
      (node) => propsOf(node).key === `${model.key}-figures`,
    )!;
    expect(strip.kind).toBe("frame");
    // As the hit columns: a row of controls takes `group`, the role whose arrows work
    // across a row (`opencode.d.ts:1308`).
    expect(propsOf(strip).role).toBe("group");
    expect(propsOf(strip).focusGroup).toBe(true);

    // A press opens it, and the same press closes it again.
    (propsOf(stops[0]!).onPress as () => void)();
    const opened = explained(view.render(model));
    expect(propsOf(valueLineOf(opened[0]!)).helpOpen).toBe(true);
    (propsOf(opened[0]!).onPress as () => void)();
    const closed = explained(view.render(model));
    expect(propsOf(valueLineOf(closed[0]!)).helpOpen).toBeUndefined();

    // The selected project's figure explains itself over the project's totals, so a
    // highlighted row is a second stop with its own explanation, and one press does
    // not open both.
    const composed = modelOf(usage, IST, { composition: compositionOf(usage) });
    const both = explained(view.render(composed));
    expect(both).toHaveLength(2);
    (propsOf(both[1]!).onPress as () => void)();
    const second = explained(view.render(composed));
    expect(propsOf(valueLineOf(second[0]!)).helpOpen).toBeUndefined();
    expect(propsOf(valueLineOf(second[1]!)).helpOpen).toBe(true);
    view.dispose();
  });

  it("closes an explanation the next payload did not open", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const daily = modelOf(usageOf(DAILY), IST);
    const hourly = modelOf(usageOf(HOURLY), IST);
    expect(hourly.version).not.toBe(daily.version);
    /** The stop that explains a figure, by the line key the frame gives it. */
    const stopOf = (tree: unknown) =>
      allOf(tree, "box").find((node) => propsOf(node).key === "explained")!;
    /** The value line inside the stop, which is the line that carries the tooltip. */
    const valueLineOf = (tree: unknown) =>
      allOf(stopOf(tree), "text").find((node) => propsOf(node).key === "value")!;

    // A press opens the estimate's explanation over this range's text.
    (propsOf(stopOf(view.render(daily))).onPress as () => void)();
    expect(propsOf(valueLineOf(view.render(daily))).helpOpen).toBe(true);

    // A range that moved replaces every word in it, and the stop that opened it is the
    // same key over the new figures: the tooltip a reader never pressed is closed, as
    // 1.4.0's hid when the pointer left its trigger
    // (`74e8fcfd:src/ui/components/estimate.tsx:30-46`).
    expect(propsOf(valueLineOf(view.render(hourly))).helpOpen).toBeUndefined();
    // And the state is the payload's, not the key's: coming back to the old range does
    // not resurrect the old opening either.
    expect(propsOf(valueLineOf(view.render(daily))).helpOpen).toBeUndefined();
    view.dispose();
  });

  it("closes the explanation when the pointer leaves the strip", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);

    // A press holds the explanation open with `helpOpen` whatever the pointer does
    // (`opencode.d.ts:705-709`), so the hide-on-leave and hide-on-blur 1.4.0 got from its
    // tooltip library (`node_modules/@opencode/ui/src/overlays/tooltip/tooltip.tsx:136-137`,
    // over the trigger at `74e8fcfd:src/ui/components/estimate.tsx:29-46`) has to be a
    // departure the strip reports itself.
    (propsOf(stopOf(view.render(model))).onPress as () => void)();
    const open = view.render(model);
    expect(propsOf(explainedLineOf(open)).helpOpen).toBe(true);

    // Arriving over the strip is not a departure: only the leave closes it.
    hoverNode(stripOf(open, model.key), true);
    expect(propsOf(explainedLineOf(view.render(model))).helpOpen).toBe(true);
    hoverNode(stripOf(open, model.key), false);
    expect(propsOf(explainedLineOf(view.render(model))).helpOpen).toBeUndefined();
    view.dispose();
  });

  it("closes the explanation when the plot is pressed", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);

    (propsOf(stopOf(view.render(model))).onPress as () => void)();
    const open = view.render(model);
    expect(propsOf(explainedLineOf(open)).helpOpen).toBe(true);

    // The press that dismisses the pin is the same press 1.4.0's chart used to hide
    // its tooltip (`74e8fcfd:src/ui/components/usage-chart.tsx:312-321`), so both
    // departures happen at once — and the reading the press asks for still opens.
    const hit = hitColumns(open)[0]!;
    (propsOf(hit).onPress as () => void)();
    expect(view.inspected()).toBe(0);
    expect(propsOf(explainedLineOf(view.render(model))).helpOpen).toBeUndefined();
    view.dispose();
  });

  it("closes the explanation on Escape while the strip has focus", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);

    (propsOf(stopOf(view.render(model))).onPress as () => void)();
    const open = view.render(model);
    expect(propsOf(explainedLineOf(open)).helpOpen).toBe(true);

    // The frame takes no key but Escape (`opencode.d.ts:1313-1321`), so the arrows the
    // `focusGroup` moves with are still the host's and only the dismissal is ours.
    const strip = stripOf(open, model.key);
    expect(propsOf(strip).keys).toEqual(["Escape"]);
    pressKey(strip, "Escape");
    expect(propsOf(explainedLineOf(view.render(model))).helpOpen).toBeUndefined();
    view.dispose();
  });

  it("retries a figure the image cache refused instead of caching the refusal", () => {
    const images = fakeImages(1);
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const first = view.render(model);
    expect(images.order).toEqual(["FromSvg"]);
    expect(surfaceProps(first).image).toBeUndefined();
    // `Images.FromSvg` answers `null` when it will not decode the document
    // (`opencode.d.ts:10687`): that is not a settled figure.
    const second = view.render(model);
    expect(images.order).toEqual(["FromSvg", "FromSvg"]);
    expect(surfaceProps(second).image).toEqual({ id: 1 });
    view.render(model);
    expect(images.created).toHaveLength(2);
    view.dispose();
  });

  it("prints the caption under the plot, and the empty sentence instead of it", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const hourly = modelOf(usageOf(HOURLY));
    expect(hourly.caption).toBeDefined();
    expect(texts(view.render(hourly))).toContain(hourly.caption);

    const empty = modelOf(usageOf([]));
    const tree = view.render(empty);
    expect(texts(tree)).toContain("No activity in this range.");
    // No plot at all: no surface to decode, no columns to tab through.
    expect(allOf(tree, "surface")).toHaveLength(0);
    expect(hitColumns(tree)).toHaveLength(0);
    expect(images.created).toHaveLength(1);
    view.dispose();
  });

  it("draws the legend from the same inks the figure paints with", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const tree = view.render(model);

    for (const entry of model.legend) {
      expect(texts(tree)).toContain(entry.label);
      expect(texts(tree)).toContain(entry.value!);
    }
    const swatches = allOf(tree, "box").filter((rendered) => {
      const fill = propsOf(rendered).fill;
      return typeof fill === "string" && fill.startsWith("#");
    });
    // Every legend swatch is the resolved category ink: the same `#RRGGBBAA` the
    // segment was drawn with, never a token that resolves elsewhere.
    for (const entry of model.legend) {
      expect(swatches.some((swatch) => propsOf(swatch).fill === entry.fill)).toBe(true);
    }
    view.dispose();
  });
});

/* Emphasis ------------------------------------------------------------------ */

/** One project's aligned slice of the same buckets, at a fixed share of each. */
function compositionOf(usage: Usage, share = 0.5): ProjectChartComposition {
  const buckets = usage.buckets.map((bucket) =>
    costed({
      cacheRead: Math.floor(bucket.tokens.cacheRead * share),
      input: Math.floor(bucket.tokens.input * share),
      reasoning: 0,
      output: Math.floor(bucket.tokens.output * share),
      cacheWrite: 0,
    }),
  );
  const totals = buckets.reduce<CostedTokens>((sum, bucket) => {
    sum.cacheRead += bucket.cacheRead;
    sum.input += bucket.input;
    sum.cacheWrite += bucket.cacheWrite;
    sum.output += bucket.output;
    sum.reasoning += bucket.reasoning;
    sum.total += bucket.total;
    sum.apiEquivalentCostUsd = (sum.apiEquivalentCostUsd ?? 0) + (bucket.apiEquivalentCostUsd ?? 0);
    return sum;
  }, emptyCostedTokens());
  return { projectId: "prj_atlas", label: "atlas", buckets, totals };
}

describe("the Analytics range chart's emphasis", () => {
  it("quietens every other series in the figure and keeps the emphasised one at full ink", () => {
    const model = modelOf(usageOf(DAILY), IST);
    const quiet = attributesOf("segment", renderUsageStackedSvg(model, "cacheRead"));

    // `.qg-chart[data-highlight] .qg-chart__segment:not([data-highlighted])`: every
    // other series dims to 0.42 (`74e8fcfd:src/ui/styles.css:1370-1372`).
    let index = 0;
    for (const bar of model.geometry.bars) {
      for (const segment of bar.segments) {
        const rect = quiet[index]!;
        expect(rect["data-category"]).toBe(segment.key);
        expect(rect.opacity).toBe(segment.key === "cacheRead" ? undefined : "0.42");
        index += 1;
      }
    }
    // The unemphasised figure carries no opacity at all: it is one picture, not a
    // quiet one with nothing highlighted.
    for (const rect of attributesOf("segment", renderUsageStackedSvg(model))) {
      expect(rect.opacity).toBeUndefined();
    }
  });

  it("keeps a base segment under both rules at the composition's own opacity", () => {
    const usage = usageOf(DAILY);
    const composition = compositionOf(usage);
    const model = modelOf(usage, IST, { composition });

    // Both of 1.4.0's rules match a base segment here.
    // `[data-highlight] .qg-chart__segment:not([data-highlighted="true"])` outranks
    // `[data-composition="base"]` (`74e8fcfd:src/ui/styles.css:1333-1335`,
    // `:1370-1372`), so the other series take the emphasis's `0.42` — and the
    // emphasised segment keeps the `0.3` its composition rule still gives it: no rule
    // lifts a base segment back to full ink while a project's share is drawn over it.
    const segments = attributesOf("segment", renderUsageStackedSvg(model, "cacheRead"));
    let index = 0;
    for (const bar of model.geometry.bars) {
      for (const segment of bar.segments) {
        const rect = segments[index]!;
        expect(rect["data-category"]).toBe(segment.key);
        expect(rect["data-composition"]).toBe("base");
        expect(rect.opacity).toBe(segment.key === "cacheRead" ? "0.3" : "0.42");
        index += 1;
      }
    }

    // The project's own share over the stack keeps 1.4.0's overlay rule: full ink
    // where the badge emphasises it, `0.42` everywhere else
    // (`74e8fcfd:src/ui/styles.css:1342-1344`).
    const overlays = attributesOf("composition", renderUsageStackedSvg(model, "cacheRead"));
    expect(overlays.length).toBeGreaterThan(0);
    for (const rect of overlays) {
      expect(rect.opacity).toBe(rect["data-category"] === "cacheRead" ? undefined : "0.42");
    }
  });

  it("rebuilds the figure on a badge's arrival and departure, and only then", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    view.render(model);
    expect(images.created).toHaveLength(1);

    // The pointer arriving on a badge emphasises that category: one more decode.
    view.hover("input");
    expect(view.emphasis()).toBe("input");
    view.render(model);
    expect(images.created).toHaveLength(2);
    // Leaving it draws the quiet figure again, which is still on screen.
    view.hover(undefined);
    expect(view.emphasis()).toBeUndefined();
    view.render(model);
    expect(images.created).toHaveLength(2);
    // Arriving again is the same variant, so no decode: the two figures are held.
    view.hover("input");
    view.render(model);
    expect(images.created).toHaveLength(2);
    // A third category needs a third document — and frees the one nothing draws any
    // more, after the new one exists: at most two figures are ever held.
    view.hover("output");
    view.render(model);
    expect(images.created).toHaveLength(3);
    expect(images.order).toEqual(["FromSvg", "FromSvg", "FromSvg", "Release"]);
    // A move within one badge is not a change: the emphasis is on the edges.
    const changes = fires.length;
    view.hover("output");
    expect(fires).toHaveLength(changes);
    view.dispose();
  });

  it("turns the legend into badges that pin, and reports the pin as selected", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const badges = () =>
      allOf(view.render(model), "row").filter((rendered) =>
        String(propsOf(rendered).label ?? "").startsWith("Highlight "),
      );

    const drawn = badges();
    expect(drawn).toHaveLength(model.legend.length);
    model.legend.forEach((item, index) => {
      const props = propsOf(drawn[index]!);
      // v1.4.0's badge: a button named after the category it highlights.
      expect(props.label).toBe(`Highlight ${item.label}`);
      expect(props.onPress).toBeTypeOf("function");
      expect(props.onHover).toBeTypeOf("function");
      expect(props.selected).toBeUndefined();
      expect(props.border).toBeUndefined();
    });

    const first = propsOf(badges()[0]!);
    (first.onPress as () => void)();
    expect(view.emphasis()).toBe(model.legend[0]!.category);
    const pinned = propsOf(badges()[0]!);
    // Pressed in: reported as selected, framed as 1.4.0's `[data-pinned]` frame was.
    expect(pinned.selected).toBe(true);
    expect(pinned.border).toBe("border-weak");
    // The badge's swatch is the ink the figure paints that category with.
    const swatch = descendants(badges()[0]!).find(
      (rendered) => typeof propsOf(rendered).fill === "string",
    );
    expect(propsOf(swatch!).fill).toBe(model.legend[0]!.fill);
    // And the share beside the label is 13, the entry's own size: 1.4.0's
    // `.qg-legend__value` set only tabular figures and a colour
    // (`74e8fcfd:src/ui/styles.css:1874-1877`), so the figure inherited
    // `font-size: var(--font-size-small)` from the item (`:1820`,
    // `74e8fcfd:src/native/native.css:342`) rather than a row's 12.
    const figure = descendants(badges()[0]!).find(
      (rendered) => rendered.kind === "text" && propsOf(rendered).key === "value",
    );
    expect(propsOf(figure!).size).toBe(13);

    // Pressing it again unpins it, so the same press resets the bars.
    (pinned.onPress as () => void)();
    expect(view.emphasis()).toBeUndefined();
    expect(propsOf(badges()[0]!).selected).toBeUndefined();
    view.dispose();
  });

  it("gives the legend badges one focus group, so a key presses the focused one", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const tree = view.render(model);
    const badges = allOf(tree, "row").filter((rendered) =>
      String(propsOf(rendered).label ?? "").startsWith("Highlight "),
    );

    expect(badges.length).toBeGreaterThan(0);
    for (const badge of badges) {
      const props = propsOf(badge);
      // 1.4.0's badge was a `<button aria-pressed>` (`74e8fcfd:src/ui/styles.css:1838-1851`):
      // a control, so a reader is told it is one and a Tab reaches it. The host's focus
      // is opt-in and its role is declared, not inferred (`opencode.d.ts:929-930`,
      // `:154`), so a badge with a press and a pin but neither is pointer-only.
      expect(props.role).toBe("button");
      expect(props.focusable).toBe(true);
      // The pin still reports itself as pressed, as `aria-pressed` did.
      expect(props.onPress).toBeTypeOf("function");
    }

    // A role and a focus flag make a control reachable; pressing it is `focusGroup`'s,
    // and only a frame takes one (`opencode.d.ts:1307-1311`). The legend is that frame:
    // one Tab stop, the arrow keys between the badges, Space or Return pressing the
    // focused one. 1.4.0's `<ul class="qg-legend">` was the list this keeps
    // (`74e8fcfd:src/ui/components/model-usage-chart.tsx:256-304`).
    const legend = descendants(tree).find((node) => propsOf(node).key === `${model.key}-legend`)!;
    expect(legend.kind).toBe("frame");
    // And as the two strips: `group`, so Left and Right move between the badges of a row
    // (`opencode.d.ts:1308`); a `list` would move on Up and Down only.
    expect(propsOf(legend).role).toBe("group");
    expect(propsOf(legend).focusGroup).toBe(true);
    // No name: 1.4.0's Usage legend was a bare `<ul class="qg-legend">`
    // (`74e8fcfd:src/ui/components/usage-chart.tsx:273-278`), and only the Models legend
    // carried `aria-label={`${dimension} series`}`
    // (`74e8fcfd:src/ui/components/model-usage-chart.tsx:256-258`).
    expect(propsOf(legend).label).toBeUndefined();
    view.dispose();
  });

  it("clears the pin when the plot is pressed, as 1.4.0's chart did", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(usageOf(DAILY), IST);
    const badge = propsOf(
      allOf(view.render(model), "row").find((rendered) =>
        String(propsOf(rendered).label ?? "").startsWith("Highlight "),
      )!,
    );
    (badge.onPress as () => void)();
    expect(view.emphasis()).toBeDefined();

    // 1.4.0 cleared a pinned badge from a click anywhere on the chart
    // (`74e8fcfd:src/ui/components/usage-chart.tsx:312-321`); a hit column is the
    // part of the plot a press lands on here.
    const press = propsOf(hitColumns(view.render(model))[1]!).onPress as () => void;
    press();
    expect(view.emphasis()).toBeUndefined();
    // The press still inspects its own bucket.
    expect(view.inspected()).toBe(1);
    view.dispose();
  });
});

/* Composition --------------------------------------------------------------- */

describe("the Analytics range chart's composition", () => {
  it("quiets the stack and draws the project's share over it", () => {
    const usage = usageOf(DAILY);
    const composition = compositionOf(usage);
    const model = modelOf(usage, IST, { composition });
    const svg = renderUsageStackedSvg(model);

    const segments = attributesOf("segment", svg);
    // `.qg-chart__segment[data-composition="base"]`: the stack keeps its geometry and
    // only its tone moves (`74e8fcfd:src/ui/styles.css:1331-1335`).
    for (const segment of segments) {
      expect(segment["data-composition"]).toBe("base");
      expect(segment.opacity).toBe("0.3");
    }

    const overlays = attributesOf("composition", svg);
    // One inset rect per segment the project has tokens in, at the segment's own
    // bottom edge and its own radius.
    const expected = model.geometry.bars.flatMap((bar) =>
      bar.segments.flatMap((segment) => {
        const bucket = composition.buckets[segment.bucketIndex]!;
        const share = compositionTokenShare(bucket[segment.key], segment.value);
        if (share === undefined) return [];
        return [{ segment, share }];
      }),
    );
    expect(overlays).toHaveLength(expected.length);
    expected.forEach(({ segment, share }, index) => {
      const rect = overlays[index]!;
      const height = segment.height * share;
      expect(rect["data-category"]).toBe(segment.key);
      expect(Number(rect["data-bucket"])).toBe(segment.bucketIndex);
      expect(Number(rect.y)).toBeCloseTo(segment.y + segment.height - height, 2);
      expect(Number(rect.height)).toBeCloseTo(height, 2);
      // The share is drawn at full ink over the quieted stack.
      expect(rect.opacity).toBeUndefined();
      expect(rect.fill).toBe(PALETTE.categories[segment.key]);
    });
  });

  it("names the project in the tooltip, the accessible name and the figures", () => {
    const usage = usageOf(DAILY);
    const composition = compositionOf(usage);
    const model = modelOf(usage, IST, { composition });

    const first = model.readings[0]!;
    // 1.4.0 read the project's own part last, after the rate.
    expect(first.ariaLabel).toContain(
      `atlas ${formatExactCount(composition.buckets[0]!.total)} tokens, API-equivalent`,
    );
    const row = first.details.find((detail) => detail.label === "atlas");
    expect(row).toBeDefined();
    expect(row?.value).toContain(formatExactCount(composition.buckets[0]!.total));
    // An outline swatch, as `.qg-tooltip__swatch--project` drew it.
    expect(row?.swatch).toEqual({ fill: PALETTE.axisText, mark: "outline" });

    const figure = model.figures.find((item) => item.label === "atlas");
    expect(figure?.value).toContain(`${formatTokenCount(composition.totals.total)} tokens`);
    expect(figure?.note).toContain("of estimate");

    // The tooltip itself carries the row, with its mark.
    const images = fakeImages();
    const { view } = viewFor(images);
    const tree = view.render(model);
    (propsOf(hitColumns(tree)[0]!).onPress as () => void)();
    const body = childrenOf(allOf(view.render(model), "tooltip")[0]!)[1];
    expect(texts(body)).toContain("atlas");
    view.dispose();
  });

  it("keeps the summary slot when nothing is highlighted", () => {
    const usage = usageOf(DAILY);
    const withSlot = modelOf(usage, IST, { compositionSlot: true });
    // The reserved slot holds the panel's height while no project is active.
    expect(withSlot.figures.map((figure) => figure.key)).toContain("composition-slot");

    const highlighted = modelOf(usage, IST, {
      composition: compositionOf(usage),
      compositionSlot: true,
    });
    expect(highlighted.figures.map((figure) => figure.key)).toContain("composition");
    expect(highlighted.figures.map((figure) => figure.key)).not.toContain("composition-slot");

    // The reserved cell is the filled cell's own shape, line for line. 1.4.0 locked
    // one note line into every cell of the strip while the composition slot was
    // reserved (`74e8fcfd:src/ui/components/chart-shell.tsx:37-41,61-68`, set on
    // every cell at `usage-chart.tsx:202-227`), so the note a project brings on
    // highlight never makes the strip one line taller.
    const images = fakeImages();
    const { view } = viewFor(images);
    const reserved = figureCells(view.render(withSlot), withSlot.key);
    const filled = figureCells(view.render(highlighted), highlighted.key);
    const threeLines = ["label", "value", "note"];
    expect(reserved.map((cell) => cell.lines)).toEqual([threeLines, threeLines, threeLines]);
    expect(reserved.map((cell) => cell.lines)).toEqual(filled.map((cell) => cell.lines));
    expect(reserved.at(-1)?.key).toBe("composition-slot");
    expect(filled.at(-1)?.key).toBe("composition");
    // The note a project brings is the third line in both states: reserved empty,
    // filled with the project's cost.
    expect(filled.at(-1)?.text).toHaveLength(3);
    expect(filled.at(-1)?.text[2]).toContain("$");
    // The reserved line keeps 1.4.0's `min-height: 14px`
    // (`74e8fcfd:src/ui/styles.css:1962-1964`) as the host's own floor
    // (`opencode.d.ts:1339-1340`): an empty `ui.text` is not documented to draw a line
    // box, so without it a reserved cell could measure nothing. The filled cell's line
    // carries the same floor, so the two states are one height by one rule.
    expect(reserved.map((cell) => cell.minH.note)).toEqual([14, 14, 14]);
    expect(filled.map((cell) => cell.minH.note)).toEqual([14, 14, 14]);
    // And the line box itself is 14 in both states. 1.4.0's note was `font-size: 10px`
    // at `line-height: 1.4` (`74e8fcfd:src/ui/styles.css:1952-1959`), so its line stood
    // 14 points; a floor alone would leave the filled line to the host's default size
    // and line height (`opencode.d.ts:1401-1406`) and make the two states two heights.
    expect(reserved.map((cell) => cell.lineHeight.note)).toEqual([14, 14, 14]);
    expect(filled.map((cell) => cell.lineHeight.note)).toEqual([14, 14, 14]);
    view.dispose();
  });

  it("frees both figures when the payload moves, after their replacements exist", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const usage = usageOf(DAILY);
    const quiet = modelOf(usage, IST);
    view.render(quiet);
    view.hover("cacheRead");
    view.render(quiet);
    // A quiet figure and one drawn for the emphasised category, both held.
    expect(images.created).toHaveLength(2);
    expect(images.released).toHaveLength(0);

    // Another selection is another drawing. The frame is still under the emphasised
    // badge, so only that figure is decoded for it — and the two the old payload drew
    // are freed only once their replacement exists.
    const composed = modelOf(usage, IST, { composition: compositionOf(usage) });
    view.render(composed);
    expect(images.created).toHaveLength(3);
    expect(images.released).toHaveLength(2);

    // Leaving the badge draws the new payload's quiet figure, which is the fourth.
    view.hover(undefined);
    view.render(composed);
    expect(images.created).toHaveLength(4);
    expect(images.released).toHaveLength(2);

    view.dispose();
    // Every image the view ever decoded is freed exactly once.
    expect(images.released).toHaveLength(4);
    expect(new Set(images.released.map((image) => JSON.stringify(image))).size).toBe(4);
    view.dispose();
    expect(images.released).toHaveLength(4);
  });
});
