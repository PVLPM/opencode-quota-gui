/**
 * The Models page's chart: model, parity and render, without a DOM.
 *
 * The model is checked against the two pure modules v1.4.0's `ModelUsageChart`
 * drew from: `buildModelChartGeometry` for the ranked segments and the token
 * axis, `buildModelCostOverlayGeometry` for the cost axis. The render is checked
 * through the fake `@opencode/ui`, which records what the real module asked the
 * host to draw — one tooltip per bucket, themed bars, a provider's own logo in
 * the legend, and a cost strip where the cost line used to be.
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
import {
  axisRangeCaption,
  formatApiEquivalentCostTick,
  formatTokenCount,
} from "../src/ui/format.js";
import {
  combineEstimates,
  disambiguatedIdentityLabel,
  formatCostText,
  rankSeries,
  seriesKey,
} from "../src/ui/model-analytics.js";
import {
  buildModelChartGeometry,
  DEFAULT_MODEL_USAGE_SIZE,
} from "../src/ui/model-chart-geometry.js";
import { buildModelCostOverlayGeometry } from "../src/ui/model-cost-overlay.js";
import { resolveProviderPresentation } from "../src/ui/provider-catalog.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* Fixtures ------------------------------------------------------------------ */

const HOUR_MS = 3_600_000;
const FIRST_MS = Date.UTC(2026, 11, 3, 9, 0, 0);
const UTC: ZoneOffset = () => 0;

function stack(fields: Partial<TokenStack>): TokenStack {
  return {
    input: fields.input ?? 0,
    cacheRead: fields.cacheRead ?? 0,
    cacheWrite: fields.cacheWrite ?? 0,
    output: fields.output ?? 0,
    reasoning: fields.reasoning ?? 0,
  };
}

/** A costed total; `cost` null means the route is unpriced, as a host reports it. */
function costed(fields: Partial<TokenStack>, cost: number | null): CostedTokens {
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
  const total = list.reduce<CostedTokens>(
    (sum, entry) => {
      sum.input += entry.input;
      sum.cacheRead += entry.cacheRead;
      sum.cacheWrite += entry.cacheWrite;
      sum.output += entry.output;
      sum.reasoning += entry.reasoning;
      sum.total += entry.total;
      sum.unpricedTokens += entry.unpricedTokens;
      sum.unknownTokens += entry.unknownTokens;
      sum.apiEquivalentCostUsd =
        (sum.apiEquivalentCostUsd ?? 0) + (entry.apiEquivalentCostUsd ?? 0);
      return sum;
    },
    costed({}, 0),
  );
  return total;
}

function entity(id: string, buckets: readonly CostedTokens[]): AnalyticsSeries {
  return {
    kind: "entity",
    identity: { kind: "known", id },
    tokens: sumCosted(buckets),
    buckets: [...buckets],
  };
}

function other(buckets: readonly CostedTokens[]): AnalyticsSeries {
  return { kind: "other", tokens: sumCosted(buckets), buckets: [...buckets] };
}

const BOUNDARIES: AnalyticsBucketBoundary[] = Array.from({ length: 4 }, (_, index) => ({
  startMs: FIRST_MS + index * HOUR_MS,
  endMs: FIRST_MS + (index + 1) * HOUR_MS,
}));

/** Two models and the Other aggregate; the third bucket is unpriced. */
const SERIES: AnalyticsSeries[] = [
  entity("claude-opus-4", [
    costed({ cacheRead: 40_000, input: 4_000, output: 9_000 }, 0.000002),
    costed({ cacheRead: 52_000, input: 5_000, output: 11_000 }, 0.000002),
    costed({ cacheRead: 61_000, input: 6_000, output: 13_000 }, 0.000002),
    costed({ cacheRead: 20_000, input: 2_000, output: 4_000 }, 0.000002),
  ]),
  entity("gpt-5-codex", [
    costed({ cacheRead: 30_000, input: 3_000, output: 8_000 }, 0.0000015),
    costed({ cacheRead: 33_000, input: 3_500, output: 9_000 }, 0.0000015),
    costed({ cacheRead: 12_000, input: 1_200, output: 2_400 }, null),
    costed({ output: 600 }, 0.0000015),
  ]),
  other([
    costed({ cacheRead: 9_000, input: 900, output: 1_200 }, 0.000003),
    costed({ cacheRead: 4_000, input: 500, output: 700 }, 0.000003),
    costed({ input: 300, output: 400 }, 0.000003),
    costed({ cacheRead: 1_000, input: 100, output: 200 }, 0.000003),
  ]),
];

function snapshotOf(fields: Partial<AnalyticsGroupSnapshot> = {}): AnalyticsGroupSnapshot {
  const series = fields.series ?? SERIES;
  const totals = sumCosted(series.flatMap((entry) => entry.buckets));
  return {
    dimension: "model",
    range: "7d",
    window: { sinceMs: FIRST_MS, untilMs: FIRST_MS + 4 * HOUR_MS },
    bucketUnit: "hour",
    timeZone: "UTC",
    buckets: BOUNDARIES,
    totals,
    sessionCount: 3,
    stepCount: 12,
    rows: [],
    series,
    stale: false,
    ...fields,
  };
}

/* The harness --------------------------------------------------------------- */

const HOST_LIBRARY = "@opencode/ui";

let restoreHostLibrary: () => void;
let buildModelsRankingChartModel: typeof import("../src/psychoscript/ui/charts/models-ranking-chart.js").buildModelsRankingChartModel;
let renderModelsRankingChart: typeof import("../src/psychoscript/ui/charts/models-ranking-chart.js").renderModelsRankingChart;
let rankInk: typeof import("../src/psychoscript/ui/charts/models-ranking-chart.js").rankInk;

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
  ({ buildModelsRankingChartModel, renderModelsRankingChart, rankInk } = await import(
    "../src/psychoscript/ui/charts/models-ranking-chart.js"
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

describe("the Models page's chart model", () => {
  it("stacks the ranked series exactly where the shared geometry puts them", () => {
    const snapshot = snapshotOf();
    const model = buildModelsRankingChartModel({ snapshot, zone: UTC });
    const ranked = rankSeries(snapshot.series);
    const geometry = buildModelChartGeometry(ranked, snapshot.buckets, DEFAULT_MODEL_USAGE_SIZE);

    expect(model.columns).toHaveLength(snapshot.buckets.length);
    expect(model.leftTicks).toEqual(geometry.ticks.map((tick) => formatTokenCount(tick.value)));
    for (const [bucketIndex, column] of model.columns.entries()) {
      const segments = geometry.bars[bucketIndex]?.segments ?? [];
      expect(column.bars).toHaveLength(segments.length);
      for (const [segmentIndex, segment] of segments.entries()) {
        const bar = column.bars[segmentIndex]!;
        const share = (segment.height / geometry.plot.height) * 100;
        expect(bar.key).toBe(`bar-${bucketIndex}-${segment.seriesIndex}`);
        expect(Math.abs(bar.heightPct - share)).toBeLessThanOrEqual(0.05);
        expect(bar.widthPct).toBe(72);
        // A segment carries its rank's ink, and the aggregate keeps its own.
        expect(bar.fill).toBe(rankInk(segment.seriesIndex, ranked[segment.seriesIndex]!.kind));
      }
    }
  });

  it("reads the cost axis from the cost overlay, and gaps an unpriced bucket", () => {
    const snapshot = snapshotOf();
    const model = buildModelsRankingChartModel({ snapshot, zone: UTC });
    const ranked = rankSeries(snapshot.series);
    const geometry = buildModelChartGeometry(ranked, snapshot.buckets, DEFAULT_MODEL_USAGE_SIZE);
    const overlay = buildModelCostOverlayGeometry(ranked, snapshot.buckets, geometry);

    expect(model.hasCost).toBe(true);
    expect(model.rightTicks).toEqual(
      overlay.ticks.map((tick) => formatApiEquivalentCostTick(tick.value, overlay.tickStep)),
    );
    expect(model.rightAxisTitle).toBe("API-EQUIVALENT ($)");

    // Bucket 2 mixes a priced series with an unpriced one: a lower bound, so the
    // strip marks it as partial rather than drawing a confident bar.
    const partial = model.columns[2]!;
    expect(partial.cost.fill).toBe("status-warning");
    // Every bucket here is at least partly priced, so each one has a bar.
    for (const column of model.columns) expect(column.cost.heightPct).toBeDefined();
    // A range with no price at all raises no cost axis.
    const unpriced = snapshotOf({
      series: [
        entity("claude-opus-4", [
          costed({ cacheRead: 1_000, input: 100 }, null),
          costed({ cacheRead: 900, input: 90 }, null),
          costed({ cacheRead: 800, input: 80 }, null),
          costed({ cacheRead: 700, input: 70 }, null),
        ]),
      ],
    });
    const noCost = buildModelsRankingChartModel({ snapshot: unpriced, zone: UTC });
    expect(noCost.hasCost).toBe(false);
    expect(noCost.rightTicks).toEqual([]);
  });

  it("ranks the legend by tokens and names the aggregate", () => {
    const model = buildModelsRankingChartModel({ snapshot: snapshotOf(), zone: UTC });
    const ranked = rankSeries(SERIES);

    expect(model.legend.map((entry) => entry.value)).toEqual(
      ranked.map((entry) => formatTokenCount(entry.tokens.total)),
    );
    expect(model.legend.at(-1)?.label).toBe("Other");
    expect(model.legend.at(-1)?.fill).toBe("text-weaker");
    expect(model.legend[0]?.fill).toBe("avatar-orange");
    // A model grouping has no provider mark to draw.
    for (const entry of model.legend) expect(entry.logoKey).toBeUndefined();
  });

  it("keeps each provider's own logo when the grouping is by provider", () => {
    const providerSeries: AnalyticsSeries[] = [
      entity("anthropic", SERIES[0]!.buckets),
      entity("openai", SERIES[1]!.buckets),
      other(SERIES[2]!.buckets),
    ];
    const model = buildModelsRankingChartModel({
      snapshot: snapshotOf({ dimension: "provider", series: providerSeries }),
      zone: UTC,
    });

    expect(model.dimension).toBe("provider");
    expect(model.legend[0]?.logoKey).toBe(resolveProviderPresentation("anthropic").logoKey);
    expect(model.legend[1]?.logoKey).toBe(resolveProviderPresentation("openai").logoKey);
    // The aggregate has no identity, so it keeps the swatch.
    expect(model.legend.at(-1)?.logoKey).toBeUndefined();
    expect(model.title).toBe("Usage by provider");
  });

  it("carries each bucket's rows and its exact total into the tooltip", () => {
    const snapshot = snapshotOf();
    const model = buildModelsRankingChartModel({ snapshot, zone: UTC });
    const ranked = rankSeries(snapshot.series);
    const first = model.columns[0]!;
    const estimate = combineEstimates(ranked.map((entry) => entry.buckets[0]!));

    expect(first.head?.value).toBe(formatExactCount(estimate.total));
    expect(first.head?.label).toMatch(/^\d{2}:\d{2} – \d{2}:\d{2}$/);
    const peers = ranked.flatMap((entry) => (entry.kind === "entity" ? [entry.identity] : []));
    expect(first.details.map((detail) => detail.label)).toEqual([
      ...ranked.map((entry) =>
        entry.kind === "other"
          ? "Other"
          : disambiguatedIdentityLabel(entry.identity, "model", peers),
      ),
      "API-equivalent total",
    ]);
    expect(first.details[0]?.value).toBe(
      `${formatExactCount(ranked[0]!.buckets[0]!.total)} · ${formatCostText(ranked[0]!.buckets[0]!)}`,
    );
    expect(first.details.at(-1)?.value).toBe(formatCostText(estimate));
    // The accessible name restates the whole bucket.
    expect(first.ariaLabel).toContain(`total ${formatExactCount(estimate.total)} tokens`);
    expect(first.ariaLabel).toContain("API-equivalent total");
  });

  it("captions an axis whose last bucket is unlabelled", () => {
    // Forty-one buckets at this design width take a stride of three, which
    // leaves the final bucket unlabelled: the caption names it instead.
    const boundaries: AnalyticsBucketBoundary[] = Array.from({ length: 41 }, (_, index) => ({
      startMs: FIRST_MS + index * HOUR_MS,
      endMs: FIRST_MS + (index + 1) * HOUR_MS,
    }));
    const series = SERIES.map(
      (entry): AnalyticsSeries =>
        entry.kind === "entity"
          ? {
              ...entry,
              buckets: boundaries.map((_boundary, index) =>
                costed({ cacheRead: 1_000 + index }, 0.000002),
              ),
            }
          : { ...entry, buckets: boundaries.map(() => costed({ cacheRead: 10 }, 0.000002)) },
    );
    const model = buildModelsRankingChartModel({
      snapshot: snapshotOf({ buckets: boundaries, series }),
      zone: UTC,
    });
    const geometry = buildModelChartGeometry(
      rankSeries(series),
      boundaries,
      DEFAULT_MODEL_USAGE_SIZE,
    );

    expect(
      axisRangeCaption(
        model.columns.at(-1)!.head!.label.split(" – ").at(-1)!,
        boundaries.length,
        geometry.labelIndexes,
      ),
    ).toBe(model.caption);
    expect(model.caption).toMatch(/^Through \d{2}:\d{2}$/);
  });

  it("says so when the answer carries no series yet", () => {
    const model = buildModelsRankingChartModel({ snapshot: undefined, zone: UTC });

    expect(model.columns).toEqual([]);
    expect(model.legend).toEqual([]);
    expect(model.figures).toEqual([]);
    expect(model.empty).toBe("No activity in this range.");
    expect(model.title).toBe("Usage by model");
  });
});

/* Render -------------------------------------------------------------------- */

describe("the Models page's chart render", () => {
  it("draws ranked bars in rank ink, one tooltip per bucket", () => {
    const model = buildModelsRankingChartModel({ snapshot: snapshotOf(), zone: UTC });
    const tree = renderModelsRankingChart(model);
    const tooltips = nodesOf(tree, "tooltip");

    expect(tooltips).toHaveLength(model.columns.length);
    expect(textsOf(tree)).toContain(model.title);
    expect(textsOf(tree)).toContain("Processed tokens");

    const boxes = nodesOf(tree, "box");
    for (const column of model.columns) {
      for (const bar of column.bars) {
        const match = boxes.find((node) => propsOf(node).key === bar.key)!;
        expect(propsOf(match).fill).toBe(bar.fill);
        expect(propsOf(match).h).toBe(`${bar.heightPct}%`);
      }
    }

    // The trigger of each tooltip is the bucket column, named in full.
    const children = tooltips[0]!.args[1] as unknown[];
    const trigger = children[0] as FakeNode;
    expect(propsOf(trigger).role).toBe("img");
    expect(propsOf(trigger).label).toBe(model.columns[0]!.ariaLabel);
    expect(textsOf(children[1])).toContain("API-equivalent total");
  });

  it("draws the cost strip at the model's own values", () => {
    const model = buildModelsRankingChartModel({ snapshot: snapshotOf(), zone: UTC });
    const tree = renderModelsRankingChart(model);

    expect(textsOf(tree)).toContain("API-EQUIVALENT ($)");
    const cells = nodesOf(tree, "col").filter((node) =>
      String(propsOf(node).key ?? "").endsWith("-cost-cell"),
    );
    expect(cells).toHaveLength(model.columns.length);
    for (const column of model.columns) {
      const cell = cells.find((node) => propsOf(node).key === `${column.key}-cost-cell`)!;
      expect(propsOf(cell).label).toBe(`API-equivalent ${column.cost.text}`);
    }
    const bars = nodesOf(tree, "box").filter((node) =>
      String(propsOf(node).key ?? "").endsWith("-cost-bar"),
    );
    expect(bars).toHaveLength(
      model.columns.filter((column) => column.cost.heightPct !== undefined).length,
    );
    expect(propsOf(bars[0]!).h).toBe(`${model.columns[0]!.cost.heightPct}%`);
  });

  it("draws a provider's own mark in the legend, and the aggregate's swatch", () => {
    const providerSeries: AnalyticsSeries[] = [
      entity("anthropic", SERIES[0]!.buckets),
      other(SERIES[2]!.buckets),
    ];
    const model = buildModelsRankingChartModel({
      snapshot: snapshotOf({ dimension: "provider", series: providerSeries }),
      zone: UTC,
    });
    const tree = renderModelsRankingChart(model);

    const icons = nodesOf(tree, "icon").map((node) => node.args[0]);
    expect(icons).toContain(resolveProviderPresentation("anthropic").logoKey);
    // The Other entry has no identity, so it draws the swatch box instead.
    const swatches = nodesOf(tree, "box").filter((node) => propsOf(node).key === "swatch");
    expect(swatches).toHaveLength(1);
    expect(propsOf(swatches[0]!).fill).toBe("text-weaker");
  });

  it("places the page's own control beside the heading", () => {
    const model = buildModelsRankingChartModel({ snapshot: snapshotOf(), zone: UTC });
    const control = hostUi.segmented({ items: [] });
    const tree = renderModelsRankingChart(model, { actions: [control] });

    expect(nodesOf(tree, "segmented")).toHaveLength(1);
    expect(nodesOf(tree, "text").some((node) => node.args[0] === model.title)).toBe(true);
  });

  it("draws the empty sentence instead of a plot when there is no series", () => {
    const tree = renderModelsRankingChart(
      buildModelsRankingChartModel({ snapshot: undefined, zone: UTC }),
    );

    expect(textsOf(tree)).toContain("No activity in this range.");
    expect(nodesOf(tree, "tooltip")).toHaveLength(0);
  });

  it("keeps the series keys the legend and the bars share", () => {
    const model = buildModelsRankingChartModel({ snapshot: snapshotOf(), zone: UTC });
    const ranked = rankSeries(SERIES);

    expect(model.legend.map((entry) => entry.key)).toEqual(
      ranked.map((entry) => `legend-${seriesKey(entry, "model")}`),
    );
  });
});
