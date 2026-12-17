/**
 * The model detail page's chart: model, parity and render, without a DOM.
 *
 * The page frame is what is new here, so the test pins the trail, the name and
 * the widened totals strip, and then asserts that the chart underneath is the
 * Models builder's own answer rather than a second, drifting implementation:
 * every column, axis tick and legend entry must match it exactly.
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
import { formatCostText, identityLabel, usageTitle } from "../src/ui/model-analytics.js";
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

const HOST_LIBRARY = "@opencode/ui";

let restoreHostLibrary: () => void;
let buildModelDetailChartModel: typeof import("../src/psychoscript/ui/charts/model-detail-chart.js").buildModelDetailChartModel;
let renderModelDetailChart: typeof import("../src/psychoscript/ui/charts/model-detail-chart.js").renderModelDetailChart;
let buildModelsRankingChartModel: typeof import("../src/psychoscript/ui/charts/models-ranking-chart.js").buildModelsRankingChartModel;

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
  ({ buildModelDetailChartModel, renderModelDetailChart } = await import(
    "../src/psychoscript/ui/charts/model-detail-chart.js"
  ));
  ({ buildModelsRankingChartModel } = await import(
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

function propsOf(node: FakeNode): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const arg of node.args) {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg) || isNode(arg)) continue;
    Object.assign(merged, arg);
  }
  return merged;
}

/* Model --------------------------------------------------------------------- */

describe("the model detail chart's model", () => {
  const identity = { kind: "known" as const, id: "claude-opus-4" };

  it("draws the chart the Models page draws, not a second implementation", () => {
    const model = buildModelDetailChartModel({ snapshot: SNAPSHOT, identity, zone: UTC });
    const shared = buildModelsRankingChartModel({
      snapshot: SNAPSHOT,
      zone: UTC,
      title: usageTitle(SNAPSHOT.dimension),
    });

    expect(model.chart.columns).toEqual(shared.columns);
    expect(model.chart.legend).toEqual(shared.legend);
    expect(model.chart.leftTicks).toEqual(shared.leftTicks);
    expect(model.chart.rightTicks).toEqual(shared.rightTicks);
    expect(model.chart.title).toBe(shared.title);
    expect(model.chart.key).toBe("model-detail-chart");
  });

  it("widens the shared totals strip with the payload's own cache rate", () => {
    const model = buildModelDetailChartModel({ snapshot: SNAPSHOT, identity, zone: UTC });
    const rate = cacheHitRate(SNAPSHOT.totals);

    expect(model.chart.figures.map((figure) => figure.label)).toEqual([
      "Total tokens",
      "API-equivalent estimate",
      "Sessions",
      "Cache hit rate",
    ]);
    expect(model.chart.figures[0]?.value).toBe(formatExactCount(SNAPSHOT.totals.total));
    expect(model.chart.figures[0]?.emphasis).toBe("primary");
    expect(model.chart.figures[1]?.value).toBe(formatCostText(SNAPSHOT.totals));
    expect(model.chart.figures[2]?.value).toBe(formatExactCount(SNAPSHOT.sessionCount));
    expect(model.chart.figures[3]?.value).toBe(formatPercentExact(rate));
  });

  it("omits the rate when no step reported an input side", () => {
    const totals = costed({ output: 4_000 });
    const model = buildModelDetailChartModel({
      snapshot: { ...SNAPSHOT, totals },
      identity,
      zone: UTC,
    });

    expect(cacheHitRate(totals)).toBeNull();
    expect(model.chart.figures.map((figure) => figure.label)).not.toContain("Cache hit rate");
  });

  it("opens with the trail v1.4.0's detail page carried", () => {
    const model = buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      modelsGroup: "model",
    });

    expect(model.breadcrumbs.map((crumb) => crumb.label)).toEqual([
      "Analytics",
      "Models · model",
      identityLabel(identity, "model"),
    ]);
    expect(model.breadcrumbs.filter((crumb) => crumb.current)).toHaveLength(1);
    expect(model.breadcrumbs.at(-1)?.current).toBe(true);
    expect(model.title).toBe(identityLabel(identity, "model"));
  });

  it("names an entity the payload could not identify", () => {
    const model = buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity: { kind: "unknown" },
      zone: UTC,
    });

    expect(model.title).toBe("Unknown model");
    expect(model.breadcrumbs.at(-1)?.label).toBe("Unknown model");
  });
});

/* Render -------------------------------------------------------------------- */

describe("the model detail chart's render", () => {
  const identity = { kind: "known" as const, id: "claude-opus-4" };

  it("draws the trail, the entity's name and the chart beneath them", () => {
    const model = buildModelDetailChartModel({ snapshot: SNAPSHOT, identity, zone: UTC });
    const tree = renderModelDetailChart(model);
    const texts = textsOf(tree);

    for (const crumb of model.breadcrumbs) expect(texts).toContain(crumb.label);
    // The name is on the page, and again where the chart shell named the chart.
    expect(texts.filter((text) => text === model.title).length).toBeGreaterThanOrEqual(1);
    expect(texts).toContain(model.chart.title);
    for (const figure of model.chart.figures) {
      expect(texts).toContain(figure.label);
      expect(texts).toContain(figure.value);
    }

    const crumbs = nodesOf(tree, "row").find((node) => propsOf(node).key === "breadcrumbs")!;
    expect(propsOf(crumbs).label).toBe("Breadcrumb");
    // The trail reads as three crumbs separated by two chevrons.
    expect(nodesOf(crumbs, "text")).toHaveLength(model.breadcrumbs.length + 2);
  });

  it("keeps the plot and its bucket tooltips under the page frame", () => {
    const model = buildModelDetailChartModel({ snapshot: SNAPSHOT, identity, zone: UTC });
    const tree = renderModelDetailChart(model);

    expect(nodesOf(tree, "tooltip")).toHaveLength(model.chart.columns.length);
    const bars = nodesOf(tree, "box").filter((node) =>
      String(propsOf(node).key ?? "").startsWith("bar-"),
    );
    expect(bars).toHaveLength(
      model.chart.columns.reduce((count, column) => count + column.bars.length, 0),
    );
  });
});
