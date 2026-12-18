/**
 * The model detail page's chart: the trail's links, the page frame and the shared
 * chart, without a DOM.
 *
 * The page frame is what is new here, so the test pins the trail, its link targets
 * and the widened totals strip, and then asserts that the chart underneath is the
 * Models builder's own answer rather than a second, drifting implementation: the
 * same read, the same segments, the same legend and the same figure.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AnalyticsBucketBoundary,
  AnalyticsGroupSnapshot,
  AnalyticsSeries,
  CostedTokens,
  TokenStack,
} from "../src/contracts/dashboard.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { formatExactCount } from "../src/shared/number-format.js";
import { cacheHitRate } from "../src/ui/chart-geometry.js";
import { formatPercentExact } from "../src/ui/format.js";
import {
  costValueTitle,
  formatCostText,
  identityLabel,
  rankSeries,
  usageTitle,
} from "../src/ui/model-analytics.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* Fixtures ------------------------------------------------------------------ */

const HOUR_MS = 3_600_000;
const FIRST_MS = Date.UTC(2026, 11, 3, 9, 0, 0);
const UTC: ZoneOffset = () => 0;

/** The same inks the Models page resolves, so the two pages draw one picture. */
const PALETTE = {
  ranks: ["#51a2ffff", "#a684ffff", "#00d5beff", "#9ae600ff", "#00bc7dff"],
  other: "#969696ff",
  cost: "#ffb900ff",
  costQuiet: "#b9b9b9ff",
  grid: "#ffffff14",
  axisText: "#969696ff",
  highlight: "#ffffffff",
} as const;

function stack(fields: Partial<TokenStack>): TokenStack {
  return {
    input: fields.input ?? 0,
    cacheRead: fields.cacheRead ?? 0,
    cacheWrite: fields.cacheWrite ?? 0,
    output: fields.output ?? 0,
    reasoning: fields.reasoning ?? 0,
  };
}

function costed(fields: Partial<TokenStack>, cost: number | null = 0.000002): CostedTokens {
  const tokens = stack(fields);
  const total =
    tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output + tokens.reasoning;
  return {
    ...tokens,
    total,
    apiEquivalentCostUsd: cost === null ? null : total * cost,
    unpricedTokens: cost === null ? total : 0,
    unknownTokens: 0,
  };
}

function sumCosted(list: readonly CostedTokens[]): CostedTokens {
  return list.reduce<CostedTokens>((sum, entry) => {
    sum.input += entry.input;
    sum.cacheRead += entry.cacheRead;
    sum.cacheWrite += entry.cacheWrite;
    sum.output += entry.output;
    sum.reasoning += entry.reasoning;
    sum.total += entry.total;
    sum.unpricedTokens += entry.unpricedTokens;
    sum.unknownTokens += entry.unknownTokens;
    if (entry.apiEquivalentCostUsd !== null) {
      sum.apiEquivalentCostUsd = (sum.apiEquivalentCostUsd ?? 0) + entry.apiEquivalentCostUsd;
    }
    return sum;
  }, costed({}));
}

function entity(id: string, buckets: readonly CostedTokens[]): AnalyticsSeries {
  return {
    kind: "entity",
    identity: { kind: "known", id },
    tokens: sumCosted(buckets),
    buckets: [...buckets],
  };
}

const BOUNDARIES: AnalyticsBucketBoundary[] = Array.from({ length: 3 }, (_, index) => ({
  startMs: FIRST_MS + index * HOUR_MS,
  endMs: FIRST_MS + (index + 1) * HOUR_MS,
}));

const SERIES: AnalyticsSeries[] = [
  entity("claude-opus-4", [
    costed({ cacheRead: 50_000, input: 5_000, output: 9_000 }),
    costed({ cacheRead: 41_000, input: 4_100, output: 8_000 }),
    costed({ cacheRead: 30_000, input: 3_000, output: 6_000 }),
  ]),
  entity("gpt-5-codex", [
    costed({ cacheRead: 20_000, input: 2_000, output: 4_000 }),
    costed({ cacheRead: 18_000, input: 1_800, output: 3_600 }),
    costed({ cacheRead: 11_000, input: 1_100, output: 2_200 }),
  ]),
];

const SNAPSHOT: AnalyticsGroupSnapshot = {
  dimension: "provider",
  range: "7d",
  window: { sinceMs: FIRST_MS, untilMs: FIRST_MS + 3 * HOUR_MS },
  bucketUnit: "hour",
  timeZone: "UTC",
  filter: { dimension: "model", identity: { kind: "known", id: "claude-opus-4" } },
  buckets: BOUNDARIES,
  totals: sumCosted(SERIES.flatMap((entry) => entry.buckets)),
  sessionCount: 5,
  stepCount: 9,
  rows: [],
  series: SERIES,
  stale: false,
};

/* The harness --------------------------------------------------------------- */

const surface = (...args: unknown[]) => ({ kind: "surface", args });
const HOST_LIBRARY = { ...hostUi, surface };

let restoreHostLibrary: () => void;
let detail: typeof import("../src/psychoscript/ui/charts/model-detail-chart.js");
let modelsRanking: typeof import("../src/psychoscript/ui/charts/models-ranking-chart.js");
let chartsView: typeof import("../src/psychoscript/ui/charts/models-ranking-chart-view.js");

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
  detail = await import("../src/psychoscript/ui/charts/model-detail-chart.js");
  modelsRanking = await import("../src/psychoscript/ui/charts/models-ranking-chart.js");
  chartsView = await import("../src/psychoscript/ui/charts/models-ranking-chart-view.js");
});

afterAll(() => {
  restoreHostLibrary();
});

interface RenderedNode {
  readonly kind: string;
  readonly args: readonly unknown[];
}

function isNode(value: unknown): value is RenderedNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { kind?: unknown }).kind === "string" &&
    Array.isArray((value as { args?: unknown }).args)
  );
}

function childrenOf(node: unknown): unknown[] {
  if (!isNode(node)) return [];
  const last = node.args[node.args.length - 1];
  return Array.isArray(last) ? last : [];
}

function descendants(node: unknown): RenderedNode[] {
  const found: RenderedNode[] = [];
  const visit = (current: unknown): void => {
    if (Array.isArray(current)) {
      for (const child of current) visit(child);
      return;
    }
    if (!isNode(current)) return;
    found.push(current);
    for (const child of childrenOf(current)) visit(child);
  };
  visit(node);
  return found;
}

function allOf(node: unknown, kind: string): RenderedNode[] {
  return descendants(node).filter((rendered) => rendered.kind === kind);
}

function propsOf(node: RenderedNode): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const arg of node.args) {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg) || isNode(arg)) continue;
    Object.assign(merged, arg);
  }
  return merged;
}

function texts(node: unknown): string[] {
  return allOf(node, "text").map((rendered) => String(rendered.args[0]));
}

/** A fake image cache: one host service, and the record of what it was asked. */
function fakeImages() {
  let next = 0;
  const created: string[] = [];
  const released: unknown[] = [];
  const service = {
    FromSvg(svg: string): unknown {
      created.push(svg);
      next += 1;
      return { id: next };
    },
    Release(image: unknown): void {
      released.push(image);
    },
  };
  return { created, released, service: service as unknown as ImagesService };
}

/** The chart view this page draws through, as a page constructs one. */
function chartView(images: ReturnType<typeof fakeImages>) {
  return chartsView.createModelUsageChartView({
    images: images.service,
    fire: () => {
      // A test drives one render per assertion; the redraw is the host's own.
    },
  });
}

/* Model --------------------------------------------------------------------- */

describe("the model detail chart's model", () => {
  const identity = { kind: "known" as const, id: "claude-opus-4" };

  it("draws the chart the Models page draws, not a second implementation", () => {
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
    });
    const shared = modelsRanking.buildModelsRankingChartModel({
      snapshot: SNAPSHOT,
      zone: UTC,
      palette: PALETTE,
      title: usageTitle(SNAPSHOT.dimension),
    });

    expect(model.chart.key).toBe("model-detail-chart");
    // The read, the figure and the legend are the Models builder's own answer, so a
    // segment, a tick or a series cannot drift between the two pages.
    expect(model.chart.readings).toEqual(shared.readings);
    expect(model.chart.legend).toEqual(shared.legend);
    expect(model.chart.geometry.bars).toEqual(shared.geometry.bars);
    expect(model.chart.cost).toEqual(shared.cost);
    expect(model.chart.ranked).toEqual(shared.ranked);
    expect(model.chart.size).toEqual(shared.size);
    expect(model.chart.title).toBe(shared.title);
    // The figure's own document is the same picture, drawn from the same version.
    expect(model.chart.version).toBe(shared.version);
    expect(modelsRanking.renderModelUsageChartSvg(model.chart)).toBe(
      modelsRanking.renderModelUsageChartSvg(shared),
    );
    expect(rankSeries(SNAPSHOT.series)).toEqual(shared.ranked);
  });

  it("widens the shared totals strip with the payload's own cache rate", () => {
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
    });
    const rate = cacheHitRate(SNAPSHOT.totals);

    // `74e8fcfd:src/ui/views/model.tsx:63-72`: the shared Analytics three, then the
    // rate when the cache semantics yield a denominator.
    expect(model.chart.figures.map((figure) => figure.label)).toEqual([
      "Total tokens",
      "API-equivalent estimate",
      "Sessions",
      "Cache hit rate",
    ]);
    expect(model.chart.figures[0]?.value).toBe(formatExactCount(SNAPSHOT.totals.total));
    expect(model.chart.figures[0]?.emphasis).toBe("primary");
    expect(model.chart.figures[1]?.value).toBe(formatCostText(SNAPSHOT.totals));
    expect(model.chart.figures[1]?.title).toBe(costValueTitle(SNAPSHOT.totals));
    expect(model.chart.figures[2]?.value).toBe(formatExactCount(SNAPSHOT.sessionCount));
    expect(model.chart.figures[3]?.value).toBe(formatPercentExact(rate));
  });

  it("omits the rate when no step reported an input side", () => {
    const totals = costed({ output: 4_000 });
    const model = detail.buildModelDetailChartModel({
      snapshot: { ...SNAPSHOT, totals },
      identity,
      zone: UTC,
      palette: PALETTE,
    });

    expect(cacheHitRate(totals)).toBeNull();
    expect(model.chart.figures.map((figure) => figure.label)).not.toContain("Cache hit rate");
  });

  it("names an entity the payload could not identify", () => {
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity: { kind: "unknown" },
      zone: UTC,
      palette: PALETTE,
    });

    expect(model.title).toBe("Unknown model");
    expect(model.breadcrumbs.at(-1)?.label).toBe("Unknown model");
  });
});

/* Render -------------------------------------------------------------------- */

describe("the model detail chart's render", () => {
  const identity = { kind: "known" as const, id: "claude-opus-4" };

  it("keeps the trail, the entity's name and the shared chart beneath them", () => {
    const images = fakeImages();
    const view = chartView(images);
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
    });
    const tree = detail.renderModelDetailChart(model, view);
    const flow = texts(tree);
    // The trail is a row of steps separated by the app's own chevron.
    expect(flow).toEqual(expect.arrayContaining(model.breadcrumbs.map((crumb) => crumb.label)));
    const trail = allOf(tree, "row").find(
      (node) => (node.args[1] as { label?: string } | undefined)?.label === "Breadcrumb",
    );
    expect(trail).toBeDefined();
    expect(texts(trail)).toHaveLength(model.breadcrumbs.length * 2 - 1);
    expect(flow).toContain(model.title);
    expect(flow).toContain(model.chart.title);
    for (const figure of model.chart.figures) {
      expect(flow).toContain(figure.label);
      expect(flow).toContain(figure.value);
    }
    // The heading the page carries is a heading role, as v1.4.0's `h2` was — the
    // trail's last step names the same entity and is not a heading.
    const heading = allOf(tree, "text").find((node) => propsOf(node).role === "heading")!;
    expect(String(heading.args[0])).toBe(model.title);
  });

  it("keeps the plot, its columns, its legend and its tooltips under the page frame", () => {
    const images = fakeImages();
    const view = chartView(images);
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
    });
    const tree = detail.renderModelDetailChart(model, view);

    // One figure, one transparent column per bucket, one tooltip, one badge per series.
    expect(allOf(tree, "surface")).toHaveLength(1);
    expect(images.created).toHaveLength(1);
    const hits = allOf(tree, "box").filter(
      (node) => propsOf(node).focusable === true && propsOf(node).fill === "#00000000",
    );
    expect(hits).toHaveLength(model.chart.readings.length);
    expect(allOf(tree, "tooltip")).toHaveLength(1);
    const badges = allOf(tree, "row").filter((node) =>
      node.args.some(
        (arg) => (arg as { label?: unknown }).label === model.chart.legend[0]?.ariaLabel,
      ),
    );
    expect(badges).toHaveLength(1);
    view.dispose();
  });
});
