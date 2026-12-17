/**
 * The Analytics range chart, model and render, without a DOM.
 *
 * Two things are pinned here. First, parity: the model is built from the same
 * pure geometry v1.4.0 drew from (`buildUsageGeometry`, `cacheHitRate`), so the
 * test recomputes every bar's height, the axes' labels, the label stride and the
 * caption from that module and compares. Second, the render: a Psychoscript
 * render is a tree of host nodes, so the fake `@opencode/ui` records what the
 * real module asked the host to draw — bars as sized boxes, one tooltip per
 * bucket, theme tokens instead of the v1.4.0 palette's CSS variables.
 *
 * The zone is the payload's own (`ZoneOffset`, no `Intl`): one fixture is dated
 * in +05:30, so a tick that followed the window's zone would print another day.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Bucket,
  type CostedTokens,
  emptyCostedTokens,
  type Usage,
} from "../src/contracts/dashboard.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { formatExactCount } from "../src/shared/number-format.js";
import { buildUsageGeometry, DEFAULT_USAGE_SIZE } from "../src/ui/chart-geometry.js";
import { formatPercentTick, formatTokenCount, TOKEN_CATEGORIES } from "../src/ui/format.js";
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

/* The harness --------------------------------------------------------------- */

const HOST_LIBRARY = "@opencode/ui";

let restoreHostLibrary: () => void;
let buildUsageStackedChartModel: typeof import("../src/psychoscript/ui/charts/usage-stacked-chart.js").buildUsageStackedChartModel;
let renderUsageStackedChart: typeof import("../src/psychoscript/ui/charts/usage-stacked-chart.js").renderUsageStackedChart;
let bucketRangeText: typeof import("../src/psychoscript/ui/charts/usage-stacked-chart.js").bucketRangeText;

beforeAll(async () => {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === HOST_LIBRARY) return hostUi;
    return load.call(this, request, parent, isMain);
  };
  restoreHostLibrary = () => {
    loader._load = load;
  };
  ({ buildUsageStackedChartModel, renderUsageStackedChart, bucketRangeText } = await import(
    "../src/psychoscript/ui/charts/usage-stacked-chart.js"
  ));
});

afterAll(() => {
  restoreHostLibrary();
});

/* The rendered tree --------------------------------------------------------- */

interface FakeNode {
  readonly kind: string;
  readonly args: readonly unknown[];
}

function isNode(value: unknown): value is FakeNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { kind?: unknown }).kind === "string" &&
    Array.isArray((value as { args?: unknown }).args)
  );
}

function nodesOf(node: unknown, kind: string, found: FakeNode[] = []): FakeNode[] {
  if (Array.isArray(node)) {
    for (const child of node) nodesOf(child, kind, found);
    return found;
  }
  if (!isNode(node)) return found;
  if (node.kind === kind) found.push(node);
  for (const arg of node.args) nodesOf(arg, kind, found);
  return found;
}

function propsOf(node: FakeNode): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const arg of node.args) {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg) || isNode(arg)) continue;
    Object.assign(merged, arg);
  }
  return merged;
}

function textsOf(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, found);
    return found;
  }
  if (!isNode(node)) return found;
  if (node.kind === "text" && typeof node.args[0] === "string") found.push(node.args[0]);
  for (const arg of node.args) textsOf(arg, found);
  return found;
}

/* Model parity -------------------------------------------------------------- */

describe("the Analytics range chart's model", () => {
  it("places every segment exactly where the shared geometry puts it", () => {
    const usage = usageOf(HOURLY);
    const model = buildUsageStackedChartModel({ usage, zone: UTC });
    const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);

    expect(model.columns).toHaveLength(usage.buckets.length);
    usage.buckets.forEach((_bucket, bucketIndex) => {
      const column = model.columns[bucketIndex]!;
      const segments = geometry.bars[bucketIndex]?.segments ?? [];
      expect(column.bars).toHaveLength(segments.length);
      segments.forEach((segment, segmentIndex) => {
        const bar = column.bars[segmentIndex]!;
        // The model keeps the geometry's bottom-to-top order; a share of the
        // plot height is the same height in points.
        expect(bar.key).toBe(`bar-${bucketIndex}-${segment.key}`);
        // A tenth of a percent is the model's own resolution: the share is
        // rounded there so the host is handed a short length, not a float.
        const share = (segment.height / geometry.plot.height) * 100;
        expect(Math.abs(bar.heightPct - share)).toBeLessThanOrEqual(0.05);
        expect(bar.widthPct).toBeCloseTo(72, 5);
        expect(bar.radius).toBe(segment.radius);
      });
    });
  });

  it("draws only the categories with usage in this range, and totals them", () => {
    const usage = usageOf(DAILY);
    const model = buildUsageStackedChartModel({ usage, zone: IST });
    const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);

    expect(model.legend.map((entry) => entry.label)).toEqual(
      geometry.visibleCategories.map((category) => category.label),
    );
    for (const category of geometry.visibleCategories) {
      const entry = model.legend.find((item) => item.label === category.label);
      expect(entry?.value).toBe(formatTokenCount(usage.totals[category.key]));
    }
    // A category the range never used is absent from the legend entirely.
    const unused = TOKEN_CATEGORIES.filter((category) => usage.totals[category.key] === 0);
    expect(unused).toHaveLength(0);
    const withZero = buildUsageStackedChartModel({
      usage: usageOf([
        { startMs: FIRST_DAY_MS, endMs: FIRST_DAY_MS + HOUR_MS, tokens: stepTokens(0) },
      ]),
      zone: UTC,
    });
    expect(withZero.legend.map((entry) => entry.label)).not.toContain("Cache Write");
  });

  it("labels the axes from the same ticks, and the buckets from the payload's zone", () => {
    const usage = usageOf(DAILY, { bucketUnit: "day", timeZone: "Asia/Kolkata" });
    const model = buildUsageStackedChartModel({ usage, zone: IST });
    const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);

    expect(model.leftTicks).toEqual(geometry.ticks.map((tick) => formatTokenCount(tick.value)));
    expect(model.rightTicks).toEqual(
      geometry.cacheRateTicks.map((tick) => formatPercentTick(tick.value)),
    );
    // 2 Dec 20:00 UTC is 3 Dec 01:30 in the payload's zone, so the first tick is
    // a day the window's own UTC clock would have called 2 Dec.
    expect(model.columns.map((column) => column.label)).toEqual(["3 Dec", "4 Dec", "5 Dec"]);
    expect(model.title).toBe("Daily token usage");
  });

  it("keeps the exact figures in each bucket's accessible name and tooltip", () => {
    const usage = usageOf(DAILY, { bucketUnit: "day", timeZone: "Asia/Kolkata" });
    const model = buildUsageStackedChartModel({ usage, zone: IST });
    const first = usage.buckets[0]!;
    const column = model.columns[0]!;

    // v1.4.0's own label: tick, exact total, every visible category, cache rate.
    expect(column.ariaLabel).toContain(
      `3 Dec: total ${formatExactCount(first.tokens.total)} tokens`,
    );
    expect(column.ariaLabel).toContain(`Cache Read ${formatExactCount(first.tokens.cacheRead)}`);
    expect(column.ariaLabel).toMatch(/cache rate \d+\.\d{2}%/);
    expect(column.head?.label).toBe("3 Dec");
    expect(column.head?.value).toBe(formatExactCount(first.tokens.total));
    expect(bucketRangeText(first.startMs, first.endMs, "day", IST)).toBe("3 Dec");

    // The tooltip lists every visible category by exact count, then the rate.
    expect(column.details.map((detail) => detail.label)).toEqual([
      "Cache Read",
      "Input",
      "Reasoning",
      "Output",
      "Cache Write",
      "Cache rate",
    ]);
    expect(column.details.at(-1)?.value).toBe(column.rateText);
  });

  it("captions the range when the axis cannot label its final bucket", () => {
    // Forty hourly buckets at the 900-unit design width take a stride of two, so
    // the last bucket carries no tick and the caption names it instead.
    const usage = usageOf(HOURLY);
    const model = buildUsageStackedChartModel({ usage, zone: UTC });
    const geometry = buildUsageGeometry([...usage.buckets], DEFAULT_USAGE_SIZE);

    expect(geometry.labelIndexes).not.toContain(usage.buckets.length - 1);
    expect(model.caption).toMatch(/^Through \d{2}:\d{2}$/);
    // A range whose last bucket is labelled needs no caption at all.
    expect(
      buildUsageStackedChartModel({ usage: usageOf(DAILY), zone: UTC }).caption,
    ).toBeUndefined();
  });

  it("reports no rate for a bucket with no input-side traffic", () => {
    const model = buildUsageStackedChartModel({ usage: usageOf(HOURLY), zone: UTC });

    // Bucket 7 has no tokens at all: an empty bucket, not a 0% rate.
    expect(model.columns[7]?.ratePct).toBeNull();
    expect(model.columns[7]?.rateText).toBe("—");
    expect(model.columns[7]?.bars).toHaveLength(0);
    expect(model.columns[8]?.ratePct).not.toBeNull();
  });

  it("says so when the range has no bucket", () => {
    const model = buildUsageStackedChartModel({ usage: usageOf([]), zone: UTC });

    expect(model.columns).toEqual([]);
    expect(model.legend).toEqual([]);
    expect(model.empty).toBe("No activity in this range.");
    // A page's own sentence wins, as `UsageChart`'s `emptyMessage` did.
    expect(
      buildUsageStackedChartModel({ usage: usageOf([]), zone: UTC, empty: "Nothing here." }).empty,
    ).toBe("Nothing here.");
  });

  it("carries a page's own figures after the two shared ones", () => {
    const model = buildUsageStackedChartModel({
      usage: usageOf(DAILY, { bucketUnit: "day" }),
      zone: UTC,
      figures: [{ key: "sessions", label: "Sessions", value: "4" }],
    });

    expect(model.figures.map((figure) => figure.label)).toEqual([
      "Total tokens",
      "API-equivalent estimate",
      "Sessions",
    ]);
    expect(model.figures[0]?.emphasis).toBe("primary");
  });
});

/* Render -------------------------------------------------------------------- */

describe("the Analytics range chart's render", () => {
  it("draws one column per bucket, each segment a themed box at its share", () => {
    const model = buildUsageStackedChartModel({ usage: usageOf(DAILY), zone: UTC });
    const tree = renderUsageStackedChart(model);

    expect(textsOf(tree)).toContain(model.title);
    expect(textsOf(tree)).toContain("Total tokens");

    const boxes = nodesOf(tree, "box");
    const expected = model.columns.flatMap((column) => column.bars);
    for (const bar of expected) {
      const match = boxes.find((node) => propsOf(node).key === bar.key);
      expect(match, bar.key).toBeDefined();
      const props = propsOf(match!);
      expect(props.fill).toBe(bar.fill);
      expect(props.h).toBe(`${bar.heightPct}%`);
      expect(props.w).toBe(`${bar.widthPct}%`);
    }
    // The ink is the app's categorical tokens, never a v1.4.0 CSS variable.
    for (const fill of new Set(expected.map((bar) => bar.fill))) {
      expect(String(fill).startsWith("avatar-")).toBe(true);
    }
  });

  it("opens one tooltip per bucket with that bucket's own figures", () => {
    const model = buildUsageStackedChartModel({ usage: usageOf(DAILY), zone: IST });
    const tree = renderUsageStackedChart(model);
    const tooltips = nodesOf(tree, "tooltip");

    expect(tooltips).toHaveLength(model.columns.length);
    const first = tooltips[0]!;
    expect(propsOf(first).key).toBe(`tip-${model.columns[0]!.key}`);
    expect(propsOf(first).side).toBe("top");

    // Its trigger is the column, named with v1.4.0's whole-bucket label.
    const children = first.args[1] as unknown[];
    const trigger = children[0] as FakeNode;
    expect(propsOf(trigger).role).toBe("img");
    expect(propsOf(trigger).label).toBe(model.columns[0]!.ariaLabel);

    // Its body carries the bucket's head and every category's exact count.
    const bodyTexts = textsOf(children[1]);
    expect(bodyTexts).toContain(model.columns[0]!.head!.label);
    expect(bodyTexts).toContain(model.columns[0]!.head!.value);
    expect(bodyTexts).toContain("Cache rate");
    expect(bodyTexts).toContain(model.columns[0]!.rateText);
  });

  it("prints both axes, the bucket ticks, the legend and the rate strip", () => {
    const model = buildUsageStackedChartModel({ usage: usageOf(DAILY), zone: IST });
    const tree = renderUsageStackedChart(model);
    const texts = textsOf(tree);

    expect(texts).toContain("TOKEN USAGE");
    expect(texts).toContain("CACHE HIT RATE");
    for (const tick of [...model.leftTicks, ...model.rightTicks]) expect(texts).toContain(tick);
    for (const column of model.columns) expect(texts).toContain(column.label);
    for (const entry of model.legend) {
      expect(texts).toContain(entry.label);
      expect(texts).toContain(entry.value!);
    }

    // The rate strip is one labelled cell per bucket, and a bar only where the
    // bucket has an input side: an empty bucket keeps the gap, never a 0% bar.
    const cells = nodesOf(tree, "col").filter((node) =>
      String(propsOf(node).key ?? "").endsWith("-rate-cell"),
    );
    expect(cells).toHaveLength(model.columns.length);
    for (const column of model.columns) {
      const cell = cells.find((node) => propsOf(node).key === `${column.key}-rate-cell`)!;
      expect(propsOf(cell).label).toBe(`Cache hit rate ${column.rateText}`);
    }
    const rates = nodesOf(tree, "box").filter((node) =>
      String(propsOf(node).key ?? "").endsWith("-rate-bar"),
    );
    expect(rates).toHaveLength(model.columns.filter((column) => column.ratePct !== null).length);
    expect(propsOf(rates[0]!).h).toBe(`${model.columns[0]!.ratePct}%`);
    expect(propsOf(rates[0]!).fill).toBe("accent");
  });

  it("draws the empty sentence instead of a plot when there is no bucket", () => {
    const tree = renderUsageStackedChart(
      buildUsageStackedChartModel({ usage: usageOf([]), zone: UTC }),
    );

    expect(textsOf(tree)).toContain("No activity in this range.");
    expect(nodesOf(tree, "tooltip")).toHaveLength(0);
  });
});
