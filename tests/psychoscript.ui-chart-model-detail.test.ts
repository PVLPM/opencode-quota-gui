/**
 * The model detail page's chart: the trail's links, the page frame and the shared
 * chart, without a DOM.
 *
 * The page frame is what is new here, so the test pins the trail — each leading step
 * its own link, with the target it hands the page — and the widened totals strip, and
 * then asserts that the chart underneath is the Models builder's own answer rather
 * than a second, drifting implementation: the same read, the same segments, the same
 * legend and the same figure.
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
  API_EQUIVALENT_TOOLTIP,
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

/**
 * The trail's own node: the named set that holds the steps and its chevrons.
 *
 * A trail the page answers navigation for is a frame with `focusGroup` — the one node
 * that takes one (`opencode.d.ts:1307-1311`) — and a trail drawn as text is a plain
 * row, so both kinds are searched.
 */
function trailOf(tree: unknown): RenderedNode {
  const trail = descendants(tree).find(
    (node) =>
      (node.kind === "row" || node.kind === "frame") && propsOf(node).label === "Breadcrumb",
  );
  expect(trail).toBeDefined();
  return trail!;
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
    // The strip's estimate row carried a `CostInfo` in v1.4.0
    // (`74e8fcfd:src/ui/summary-items.tsx:19-27`), and this figure keeps both parts of
    // what it said: the shared explanation, then this total's own.
    expect(model.chart.figures[1]?.title).toContain(API_EQUIVALENT_TOOLTIP);
    expect(model.chart.figures[1]?.title).toContain(costValueTitle(SNAPSHOT.totals));
    // The trigger `CostInfo` drew carried its own short name over that tooltip text
    // (`74e8fcfd:src/ui/components/cost-estimate.tsx:23`), which is the sentence the
    // figure's stop is named with; the tooltip stays the explanation above.
    expect(model.chart.figures[1]?.name).toBe("About the API-equivalent estimate");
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

  it("opens with the trail v1.4.0's detail page carried, each leading step a target", () => {
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
      modelsGroup: "model",
    });

    expect(model.breadcrumbs.map((crumb) => crumb.label)).toEqual([
      "Analytics",
      "Models",
      identityLabel(identity, "model"),
    ]);
    // The two leading steps went somewhere and the last one was the current page
    // (`74e8fcfd:src/ui/views/model.tsx:78-95`). What they carry is the page and the
    // range — the dashboard's own vocabulary — not a URL, because a host link's href
    // is only reported back to the plugin (`opencode.d.ts:562-566`).
    expect(model.breadcrumbs.map((crumb) => crumb.target)).toEqual([
      { page: "analytics", range: SNAPSHOT.range },
      { page: "models", range: SNAPSHOT.range, group: "model" },
      undefined,
    ]);
    expect(model.breadcrumbs.filter((crumb) => crumb.current)).toHaveLength(1);
    expect(model.breadcrumbs.at(-1)?.current).toBe(true);
    expect(model.title).toBe(identityLabel(identity, "model"));
  });

  it("names the Models list's own grouping, and the model default when there is none", () => {
    const byProvider = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
      modelsGroup: "provider",
    });
    const ungrouped = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
    });

    // The grouping is the list's, never the payload's: this detail page groups its
    // entity by the opposite dimension, so `SNAPSHOT.dimension` is the wrong answer.
    expect(byProvider.breadcrumbs[1]?.target).toEqual({
      page: "models",
      range: SNAPSHOT.range,
      group: "provider",
    });
    expect(SNAPSHOT.dimension).toBe("provider");
    // v1.4.0 fell back to the Models default (`74e8fcfd:src/ui/views/model.tsx:78-87`).
    expect(ungrouped.breadcrumbs[1]?.target).toEqual({
      page: "models",
      range: SNAPSHOT.range,
      group: "model",
    });
  });

  it("leaves the current page without a target, and names the payload's range", () => {
    const model = detail.buildModelDetailChartModel({
      snapshot: { ...SNAPSHOT, range: "30d" },
      identity,
      zone: UTC,
      palette: PALETTE,
    });

    expect(model.breadcrumbs.map((crumb) => crumb.target)).toEqual([
      { page: "analytics", range: "30d" },
      { page: "models", range: "30d", group: "model" },
      undefined,
    ]);
    expect(model.breadcrumbs.map((crumb) => crumb.label)).toEqual([
      "Analytics",
      "Models",
      identityLabel(identity, "model"),
    ]);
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

  it("draws each leading step as its own link, with muted chevrons between", () => {
    const images = fakeImages();
    const view = chartView(images);
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
    });
    const navigations: unknown[] = [];
    const tree = detail.renderModelDetailChart(model, view, {
      onNavigate: (target) => {
        navigations.push(target);
      },
    });
    const steps = childrenOf(trailOf(tree));

    // `Analytics › Models › <label>` (`styles.css:389-412`) as five nodes: each link is
    // its own Tab stop, and the chevron is never inside a link's name.
    expect(steps.map((node) => texts(node))).toEqual([
      ["Analytics"],
      ["›"],
      ["Models"],
      ["›"],
      [identityLabel(identity, "model")],
    ]);
    const [analytics, firstChevron, models, secondChevron, current] = steps as RenderedNode[];
    // 1.4.0's two leading steps were `<a href>`s (`74e8fcfd:src/ui/views/model.tsx:78-94`):
    // a link's role, its own name, and a press that answers it.
    for (const link of [analytics!, models!]) {
      expect(propsOf(link).role).toBe("link");
      expect(propsOf(link).focusable).toBe(true);
      expect(typeof propsOf(link).onPress).toBe("function");
    }
    expect(propsOf(analytics!).label).toBe("Analytics");
    expect(propsOf(models!).label).toBe("Models");
    // The links are one focus group on the trail's frame — the only node that takes
    // one (`opencode.d.ts:1307-1311`): one Tab stop for the trail, every arrow key
    // between the links, and Space following the focused one. The role is `group`
    // because the trail is a row: `opencode.d.ts:1308` moves a `list` group on Up and
    // Down only and adds Left and Right "otherwise", while Return is the key only a
    // `list` adds — no role gives both, so Left and Right are kept and Return is what
    // this costs. 1.4.0's `<nav aria-label="Breadcrumb">` of `<a>`s
    // (`74e8fcfd:src/ui/views/model.tsx:76-91`) has no `nav` here (`:154`).
    const trail = trailOf(tree);
    expect(trail.kind).toBe("frame");
    expect(propsOf(trail).role).toBe("group");
    expect(propsOf(trail).focusGroup).toBe(true);
    // A press hands the page the target the step names — the page and the range, never a
    // URL: a host link's href is reported back to the plugin, not to the page
    // (`opencode.d.ts:562-566`).
    (propsOf(analytics!).onPress as () => void)();
    (propsOf(models!).onPress as () => void)();
    expect(navigations).toEqual([
      { page: "analytics", range: SNAPSHOT.range },
      { page: "models", range: SNAPSHOT.range, group: "model" },
    ]);
    // The chevrons are decoration outside the pressable nodes, in the trail's own ink:
    // the host's role list has no `aria-hidden` to carry that (`opencode.d.ts:154`).
    // They were spans inside `.qg-breadcrumbs`, which set `--qg-text-muted` #969696
    // (`styles.css:394`), so they inherited the trail's ink and not a tone below it.
    for (const chevron of [firstChevron!, secondChevron!]) {
      expect(propsOf(chevron).role).toBeUndefined();
      expect(propsOf(chevron).color).toBe("text-weak");
    }
    // A leading step reads in the trail's own muted ink, never the hint tone below it:
    // `.qg-breadcrumbs` set `--qg-text-muted` #969696 (`styles.css:389-396`) and its
    // links inherited it (`:398-408`), which is this window's `text-weak`.
    for (const link of [analytics!, models!]) {
      expect(propsOf(allOf(link, "text")[0]!).color).toBe("text-weak");
    }
    // The step the page is on is text at full strength, as `[aria-current="page"]` was
    // (`styles.css:410-412`).
    expect(propsOf(current!).role).toBeUndefined();
    expect(propsOf(current!).focusable).toBeUndefined();
    expect(propsOf(allOf(current, "text")[0]!).color).toBe("text-strong");
    view.dispose();
  });

  it("draws the steps as text when the page answers no navigation", () => {
    const images = fakeImages();
    const view = chartView(images);
    const model = detail.buildModelDetailChartModel({
      snapshot: SNAPSHOT,
      identity,
      zone: UTC,
      palette: PALETTE,
    });
    const tree = detail.renderModelDetailChart(model, view);
    const steps = childrenOf(trailOf(tree));

    expect(steps.map((node) => texts(node))).toEqual([
      ["Analytics"],
      ["›"],
      ["Models"],
      ["›"],
      [identityLabel(identity, "model")],
    ]);
    // A `role="link"` node nothing answers is a Tab stop that does nothing.
    for (const step of steps) {
      expect(propsOf(step).role).toBeUndefined();
      expect(propsOf(step).focusable).toBeUndefined();
      expect(propsOf(step).onPress).toBeUndefined();
    }
    // And with nothing pressable there is no group to be one Tab stop for.
    expect(trailOf(tree).kind).toBe("row");
    expect(propsOf(trailOf(tree)).focusGroup).toBeUndefined();
    view.dispose();
  });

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
    // The trail is a row of steps, so each step is its own text node.
    expect(
      childrenOf(trailOf(tree))
        .filter((step) => texts(step)[0] !== "›")
        .map((step) => texts(step)[0]),
    ).toEqual(model.breadcrumbs.map((crumb) => crumb.label));
    expect(flow).toContain(model.title);
    expect(flow).toContain(model.chart.title);
    for (const figure of model.chart.figures) {
      expect(flow).toContain(figure.label);
      expect(flow).toContain(figure.value);
    }
    // The heading the page carries is a heading role, as v1.4.0's `h2` was. The trail's
    // current step prints the same label, so the role is what tells the two apart.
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
