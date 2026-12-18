/**
 * The Models page's chart: the figure, the columns over it, the legend and the
 * tooltip.
 *
 * Three things are pinned here. First, parity: the figure is drawn from the same two
 * pure modules v1.4.0's `ModelUsageChart` drew from (`buildModelChartGeometry` for
 * the ranked segments and the token axis, `buildModelCostOverlayGeometry` for the
 * cost line and its own axis), so every rect and every path is compared against
 * those modules' own answer, and the whole document is compared against a golden
 * string for a fixture small enough to read. Second, the drawing itself: v1.4.0 put
 * both axes, their ticks, the two axis titles and the bucket labels *inside* its
 * `<svg>`, so they are inside the document here too. Third, the emphasis and the
 * subdivision: a legend badge quietens every other series and the cost line, and the
 * active series' bars divide into the opposite-dimension children the payload
 * carries — both in the figure, never in a node over it.
 *
 * The host draws no lines, so the figure is one image with a transparent focusable
 * box over each bucket — the buttons v1.4.0 positioned by hand — and one tooltip
 * whose rows are that bucket's exact figures, swatch and estimate footer.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AnalyticsBucketBoundary,
  AnalyticsGroupSnapshot,
  AnalyticsSeries,
  AnalyticsSeriesChildBucket,
  CostedTokens,
  TokenStack,
} from "../src/contracts/dashboard.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { formatBucketTick } from "../src/shared/date-format.js";
import { formatExactCount } from "../src/shared/number-format.js";
import {
  axisRangeCaption,
  formatApiEquivalentCostTick,
  formatTokenCount,
} from "../src/ui/format.js";
import {
  API_EQUIVALENT_TOOLTIP,
  combineEstimates,
  costValueTitle,
  disambiguatedIdentityLabel,
  entityKey,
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
  return list.reduce<CostedTokens>(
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
}

/** One opposite-dimension child inside a parent's bucket. */
function child(id: string, buckets: readonly CostedTokens[]): AnalyticsSeriesChildBucket[] {
  return buckets.map((tokens) => ({ identity: { kind: "known" as const, id }, tokens }));
}

function entity(
  id: string,
  buckets: readonly CostedTokens[],
  children?: AnalyticsSeriesChildBucket[][],
): AnalyticsSeries {
  return {
    kind: "entity",
    identity: { kind: "known", id },
    tokens: sumCosted(buckets),
    buckets: [...buckets],
    ...(children === undefined ? {} : { childBuckets: children }),
  };
}

function other(
  buckets: readonly CostedTokens[],
  children?: AnalyticsSeriesChildBucket[][],
  parents?: AnalyticsSeriesChildBucket[][],
): AnalyticsSeries {
  return {
    kind: "other",
    tokens: sumCosted(buckets),
    buckets: [...buckets],
    ...(children === undefined ? {} : { childBuckets: children }),
    ...(parents === undefined ? {} : { parentBuckets: parents }),
  };
}

/**
 * The inks, resolved for a theme the way the caller resolves them.
 *
 * 1.4.0 carried them as CSS variables (`74e8fcfd:src/ui/styles.css:44-70`); an SVG
 * cannot read the window's theme, so the five ranks, the aggregate's neutral and the
 * cost line's two tones arrive as `#RRGGBBAA` strings.
 */
const PALETTE = {
  ranks: ["#51a2ffff", "#a684ffff", "#00d5beff", "#9ae600ff", "#00bc7dff"],
  other: "#969696ff",
  cost: "#ffb900ff",
  costQuiet: "#b9b9b9ff",
  grid: "#ffffff14",
  axisText: "#969696ff",
  highlight: "#ffffffff",
} as const;

const BOUNDARIES: AnalyticsBucketBoundary[] = Array.from({ length: 4 }, (_, index) => ({
  startMs: FIRST_MS + index * HOUR_MS,
  endMs: FIRST_MS + (index + 1) * HOUR_MS,
}));

const OPUS_BUCKETS = [
  costed({ cacheRead: 40_000, input: 4_000, output: 9_000 }, 0.000002),
  costed({ cacheRead: 52_000, input: 5_000, output: 11_000 }, 0.000002),
  costed({ cacheRead: 61_000, input: 6_000, output: 13_000 }, 0.000002),
  costed({ cacheRead: 20_000, input: 2_000, output: 4_000 }, 0.000002),
];
const CODEX_BUCKETS = [
  costed({ cacheRead: 30_000, input: 3_000, output: 8_000 }, 0.0000015),
  costed({ cacheRead: 33_000, input: 3_500, output: 9_000 }, 0.0000015),
  costed({ cacheRead: 12_000, input: 1_200, output: 2_400 }, null),
  costed({ output: 600 }, 0.0000015),
];
const OTHER_BUCKETS = [
  costed({ cacheRead: 9_000, input: 900, output: 1_200 }, 0.000003),
  costed({ cacheRead: 4_000, input: 500, output: 700 }, 0.000003),
  costed({ input: 300, output: 400 }, 0.000003),
  costed({ cacheRead: 1_000, input: 100, output: 200 }, 0.000003),
];

/** Two children in every bucket, so a bar has two slices to divide into. */
function splitChildren(buckets: readonly CostedTokens[]): AnalyticsSeriesChildBucket[][] {
  return buckets.map((tokens) => {
    const first = Math.round(tokens.total * 0.6);
    const second = tokens.total - first;
    return [
      {
        identity: { kind: "known" as const, id: "anthropic" },
        tokens: {
          ...tokens,
          total: first,
          apiEquivalentCostUsd: (tokens.apiEquivalentCostUsd ?? 0) * 0.6,
        },
      },
      {
        identity: { kind: "known" as const, id: "openai" },
        tokens: {
          ...tokens,
          total: second,
          apiEquivalentCostUsd: (tokens.apiEquivalentCostUsd ?? 0) * 0.4,
        },
      },
    ];
  });
}

/** Two hidden models inside the aggregate: the Other series' own subdivision. */
const OTHER_PARENTS = OTHER_BUCKETS.map((tokens) => {
  const first = Math.round(tokens.total * 0.55);
  return [
    {
      identity: { kind: "known" as const, id: "gemini-3-pro" },
      tokens: {
        ...tokens,
        total: first,
        apiEquivalentCostUsd: (tokens.apiEquivalentCostUsd ?? 0) * 0.55,
      },
    },
    {
      identity: { kind: "known" as const, id: "grok-5" },
      tokens: {
        ...tokens,
        total: tokens.total - first,
        apiEquivalentCostUsd: (tokens.apiEquivalentCostUsd ?? 0) * 0.45,
      },
    },
  ];
});

/** Three ranked series and the aggregate; the third bucket mixes priced and unpriced. */
const SERIES: AnalyticsSeries[] = [
  entity("claude-opus-4", OPUS_BUCKETS, splitChildren(OPUS_BUCKETS)),
  entity("gpt-5-codex", CODEX_BUCKETS),
  other(OTHER_BUCKETS, splitChildren(OTHER_BUCKETS), OTHER_PARENTS),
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

/** The chart's own model, as a page's data builds it. */
function modelOf(
  snapshot: AnalyticsGroupSnapshot | undefined = snapshotOf(),
  extra: Record<string, unknown> = {},
) {
  return modelsRanking.buildModelsRankingChartModel({
    snapshot,
    zone: UTC,
    palette: PALETTE,
    ...extra,
  });
}

/* The harness --------------------------------------------------------------- */

/**
 * The fake `@opencode/ui`, with the two writers a host surface needs.
 *
 * `surface` records the props whole, so a test can read which image was drawn and
 * how it was named; `rich` records its segments, so a trail's links stay readable.
 */
const HOST_LIBRARY = {
  ...hostUi,
  surface: (...args: unknown[]) => ({ kind: "surface", args }),
  rich: (...args: unknown[]) => ({ kind: "rich", args }),
};

let restoreHostLibrary: () => void;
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
  const args = node.args;
  const last = args[args.length - 1];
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

/**
 * The document's parts in its own order, so a halo can be compared with what it sits
 * under: the element that names the part, and the attributes it spells.
 */
function orderedParts(svg: string): { part: string; attributes: Record<string, string> }[] {
  const rows: { part: string; attributes: Record<string, string> }[] = [];
  for (const match of svg.matchAll(/<(?:path|line) ([^>]*)\/>/gu)) {
    const attributes: Record<string, string> = {};
    for (const pair of (match[1] ?? "").matchAll(/([a-z0-9-]+)="([^"]*)"/gu)) {
      attributes[pair[1] as string] = pair[2] as string;
    }
    const part = attributes["data-part"];
    if (part !== undefined) rows.push({ part, attributes });
  }
  return rows;
}

/** The rendered segments, in the document's own order. */
function segmentsOf(svg: string): Record<string, string>[] {
  return [...svg.matchAll(/<rect data-part="segment"([^>]*)\/>/gu)].map((match) => {
    const attributes: Record<string, string> = {};
    for (const pair of (match[1] ?? "").matchAll(/([a-z0-9-]+)="([^"]*)"/gu)) {
      attributes[pair[1] as string] = pair[2] as string;
    }
    return attributes;
  });
}

/** The rendered slices, in the document's own order. */
function slicesOf(svg: string): Record<string, string>[] {
  return [...svg.matchAll(/<rect data-part="child-slice"([^>]*)\/>/gu)].map((match) => {
    const attributes: Record<string, string> = {};
    for (const pair of (match[1] ?? "").matchAll(/([a-z0-9-]+)="([^"]*)"/gu)) {
      attributes[pair[1] as string] = pair[2] as string;
    }
    return attributes;
  });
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

function viewFor(images: FakeImages) {
  const fires: number[] = [];
  const view = chartsView.createModelUsageChartView({
    images: images.service,
    fire: () => {
      fires.push(fires.length);
    },
  });
  return { view, fires };
}

/* Model parity -------------------------------------------------------------- */

describe("the Models page's chart model", () => {
  it("stacks the ranked series exactly where the shared geometry puts them", () => {
    const model = modelOf();
    const ranked = rankSeries(SERIES);
    const geometry = buildModelChartGeometry(ranked, BOUNDARIES, DEFAULT_MODEL_USAGE_SIZE);
    const drawn = segmentsOf(modelsRanking.renderModelUsageChartSvg(model));

    expect(model.ranked).toEqual(ranked);
    expect(drawn).toHaveLength(geometry.bars.reduce((sum, bar) => sum + bar.segments.length, 0));
    let index = 0;
    for (const bar of geometry.bars) {
      for (const segment of bar.segments) {
        const rect = drawn[index]!;
        // The geometry is 1.4.0's own module: nothing here recomputes a placement.
        expect(rect["data-series-key"]).toBe(seriesKey(ranked[segment.seriesIndex]!, "model"));
        expect(Number(rect["data-bucket-index"])).toBe(segment.bucketIndex);
        expect(Number(rect.x)).toBeCloseTo(segment.x, 2);
        expect(Number(rect.y)).toBeCloseTo(segment.y, 2);
        expect(Number(rect.width)).toBeCloseTo(segment.width, 2);
        expect(Number(rect.height)).toBeCloseTo(segment.height, 2);
        expect(Number(rect.rx)).toBeCloseTo(segment.radius, 2);
        expect(Number(rect.ry)).toBeCloseTo(segment.radius, 2);
        // The rank's ink, resolved for the theme and never a CSS variable.
        expect(rect.fill).toBe(
          ranked[segment.seriesIndex]?.kind === "other"
            ? PALETTE.other
            : PALETTE.ranks[segment.seriesIndex],
        );
        // `stroke: none` (`src/ui/styles.css:1325-1331`): the gap is the divider.
        expect(rect.stroke).toBeUndefined();
        index += 1;
      }
      // The external one-unit gap between two segments of one bar.
      for (let position = 1; position < bar.segments.length; position += 1) {
        const upper = bar.segments[position]!;
        const lower = bar.segments[position - 1]!;
        expect(lower.y - (upper.y + upper.height)).toBeCloseTo(1, 6);
      }
    }
  });

  it("reads the cost axis from the cost overlay, and raises none for a range with no price", () => {
    const model = modelOf();
    const ranked = rankSeries(SERIES);
    const geometry = buildModelChartGeometry(ranked, BOUNDARIES, DEFAULT_MODEL_USAGE_SIZE);
    const overlay = buildModelCostOverlayGeometry(ranked, BOUNDARIES, geometry);
    const svg = modelsRanking.renderModelUsageChartSvg(model);

    expect(model.cost).toEqual(overlay);
    expect(model.cost.hasNumeric).toBe(true);
    // 1.4.0's cost axis lives inside the figure, at the plot's right edge.
    expect(svg).toContain(">API-EQUIVALENT ($)</text>");
    const marks = attributesOf("tick-mark", svg);
    expect(marks).toHaveLength(overlay.ticks.length);
    overlay.ticks.forEach((tick, tickIndex) => {
      expect(Number(marks[tickIndex]?.y1)).toBeCloseTo(tick.y, 2);
      expect(Number(marks[tickIndex]?.x1)).toBeCloseTo(geometry.plot.right, 2);
      expect(Number(marks[tickIndex]?.x2)).toBeCloseTo(geometry.plot.right + 4, 2);
      expect(svg).toContain(`>${formatApiEquivalentCostTick(tick.value, overlay.tickStep)}</text>`);
    });

    // Bucket 2 mixes a priced series with an unpriced one: a lower bound, so the
    // overlay marks that run partial.
    expect(model.cost.points[2]?.status).toBe("partial");
    expect(model.cost.runs.some((run) => run.partial)).toBe(true);

    // A range with no price at all raises no cost axis and draws no line.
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
    const bare = modelOf(unpriced);
    const bareSvg = modelsRanking.renderModelUsageChartSvg(bare);
    expect(bare.cost.hasNumeric).toBe(false);
    expect(bareSvg).not.toContain("API-EQUIVALENT ($)");
    expect(attributesOf("cost-line", bareSvg)).toHaveLength(0);
    expect(attributesOf("tick-mark", bareSvg)).toHaveLength(0);
  });

  it("ranks the legend by tokens and names each badge as 1.4.0 named it", () => {
    const model = modelOf();
    const ranked = rankSeries(SERIES);

    expect(model.legend.map((entry) => entry.value)).toEqual(
      ranked.map((entry) => formatTokenCount(entry.tokens.total)),
    );
    expect(model.legend.map((entry) => entry.seriesKey)).toEqual(
      ranked.map((entry) => seriesKey(entry, "model")),
    );
    expect(model.legend.at(-1)?.label).toBe("Other");
    expect(model.legend.at(-1)?.fill).toBe(PALETTE.other);
    expect(model.legend[0]?.fill).toBe(PALETTE.ranks[0]);
    // The chart's own button name, exact count and all
    // (`74e8fcfd:src/ui/components/model-usage-chart.tsx:211`).
    expect(model.legend[0]?.ariaLabel).toBe(
      `Highlight ${model.legend[0]?.label}, ${formatExactCount(ranked[0]!.tokens.total)} tokens`,
    );
    // The aggregate explains itself on hover, as its `title` did.
    expect(model.legend.at(-1)?.help).toContain("never dropped");
    // A model grouping has no provider mark to draw.
    for (const entry of model.legend) expect(entry.logoKey).toBeUndefined();
  });

  it("keeps each provider's own logo when the grouping is by provider", () => {
    const providerSeries: AnalyticsSeries[] = [
      entity("anthropic", OPUS_BUCKETS),
      entity("openai", CODEX_BUCKETS),
      other(OTHER_BUCKETS),
    ];
    const model = modelOf(snapshotOf({ dimension: "provider", series: providerSeries }));

    expect(model.dimension).toBe("provider");
    expect(model.legend[0]?.logoKey).toBe(resolveProviderPresentation("anthropic").logoKey);
    expect(model.legend[1]?.logoKey).toBe(resolveProviderPresentation("openai").logoKey);
    // The aggregate has no provider identity, so it keeps the mark's column empty
    // rather than doing without it (`model-usage-chart.tsx:299-301`).
    expect(model.legend.at(-1)?.logoKey).toBeUndefined();
    expect(model.legend.at(-1)?.logoGutter).toBe(true);
    // Nothing else takes the gutter: an entity with a mark draws the mark.
    expect(model.legend.filter((entry) => entry.logoGutter === true)).toHaveLength(1);
    // A model grouping has no mark column at all, so nothing reserves it.
    expect(modelOf().legend.some((entry) => entry.logoGutter === true)).toBe(false);
    expect(model.title).toBe("Usage by provider");
  });

  it("carries each bucket's rows and its exact total into the reading", () => {
    const snapshot = snapshotOf();
    const model = modelOf(snapshot);
    const ranked = rankSeries(snapshot.series);
    const first = model.readings[0]!;
    const estimate = combineEstimates(ranked.map((entry) => entry.buckets[0]!));
    const peers = ranked.flatMap((entry) => (entry.kind === "entity" ? [entry.identity] : []));

    expect(first.head.value).toBe(formatExactCount(estimate.total));
    expect(first.head.label).toMatch(/^\d{2}:\d{2} – \d{2}:\d{2}$/);
    expect(first.details.map((detail) => detail.label)).toEqual([
      ...ranked.map((entry) =>
        entry.kind === "other"
          ? "Other"
          : disambiguatedIdentityLabel(entry.identity, "model", peers),
      ),
      "API-equivalent total",
    ]);
    // A row holds the exact count and the estimate in two columns, each with its own
    // figure: 1.4.0's four-column grid (`model-usage-chart.tsx:640-663`).
    const tokens = ranked[0]!.buckets[0]!;
    expect(first.details[0]?.value).toBe(formatExactCount(tokens.total));
    expect(first.details[0]?.title).toBe(`${formatExactCount(tokens.total)} tokens`);
    expect(first.details[0]?.trailing?.value).toBe(formatCostText(tokens));
    // The count reads in the text ink and the estimate in the muted one
    // (`src/ui/styles.css:2029-2049`), each titled with its own explanation. 1.4.0's
    // `--qg-text-muted` was #969696 (`:2043`), which is the body's `text-weak`; the
    // chrome's `text-muted` (`opencode.d.ts:24`) is another scale, and a tooltip is
    // not chrome.
    expect(first.details[0]?.trailing?.color).toBe("text-weak");
    // A priced figure keeps the row's own size; only `Unpriced` is a point smaller,
    // as 1.4.0 set it with `.qg-model-tooltip__cost[data-cost-status="unpriced"]`
    // (`src/ui/styles.css:2048-2050`).
    expect(first.details[0]?.trailing?.size).toBeUndefined();
    expect(first.details[0]?.trailing?.title).toBe(
      costValueTitle(tokens, first.details[0]?.label ?? ""),
    );
    expect(first.details[0]?.swatch?.fill).toBe(
      ranked[0]!.kind === "other" ? PALETTE.other : PALETTE.ranks[0],
    );
    expect(first.details.at(-1)?.value).toBe(formatCostText(estimate));
    expect(first.details.at(-1)?.title).toBe(costValueTitle(estimate));
    // The aggregate's own row is one figure, so it has no second column.
    expect(first.details.at(-1)?.trailing).toBeUndefined();
    // The third bucket mixes priced and unpriced: its unpriced row prints the word at
    // 11 px, and every other row in the same tooltip stays at 12.
    const mixed = model.readings[2]!;
    const unpriced = mixed.details.filter((detail) => detail.trailing?.value === "Unpriced");
    expect(unpriced.length).toBeGreaterThan(0);
    for (const detail of unpriced) expect(detail.trailing?.size).toBe(11);
    const priced = mixed.details.filter(
      (detail) => detail.trailing !== undefined && detail.trailing.value !== "Unpriced",
    );
    expect(priced.length).toBeGreaterThan(0);
    for (const detail of priced) expect(detail.trailing?.size).toBeUndefined();
    // The button's own name restates the whole bucket, range and all
    // (`model-usage-chart.tsx:222-243`). Each row reads "count tokens, cost", verbatim:
    // a reader hears no column, so the unit is part of the sentence.
    expect(first.ariaLabel.startsWith("Inspect ")).toBe(true);
    expect(first.ariaLabel).toContain(" to ");
    expect(first.ariaLabel).toContain(`total ${formatExactCount(estimate.total)} tokens`);
    for (const entry of ranked) {
      const at = entry.buckets[0];
      if (at === undefined || !(at.total > 0)) continue;
      expect(first.ariaLabel).toContain(
        `${formatExactCount(at.total)} tokens, ${formatCostText(at)}`,
      );
    }
    expect(first.ariaLabel).not.toContain(" · ");
    expect(first.ariaLabel).toContain(`API-equivalent total ${formatCostText(estimate)}`);
  });

  it("sizes the Unpriced word on the price a row lacks, never on the word", () => {
    // One bucket, three rows: a priced one, one with no price at all, and one whose price
    // is not a number. 1.4.0 keyed the small size on
    // `row.cost === null && row.total > 0` (`model-usage-chart.tsx:661-666`), and `cost`
    // was the bucket's own `apiEquivalentCostUsd ?? null` (`:187`) — so a bucket with no
    // price shrank, and one whose price was `NaN` printed the same word at the row's own
    // 12. Keying this on the word would shrink both, which is not what 1.4.0 drew.
    const only = (tokens: ReturnType<typeof costed>): ReturnType<typeof costed>[] => [
      tokens,
      costed({}, 0),
      costed({}, 0),
      costed({}, 0),
    ];
    const series: AnalyticsSeries[] = [
      entity("claude-opus-4", only(costed({ input: 1_000 }, 0.000002))),
      entity("gpt-5-codex", only(costed({ input: 500 }, null))),
      entity("kimi-k2", only(costed({ input: 400 }, Number.NaN))),
    ];
    const model = modelOf(snapshotOf({ series }));
    const rows = model.readings[0]!.details.filter((detail) => detail.trailing !== undefined);
    const rowOf = (count: number) =>
      rows.find((detail) => detail.value === formatExactCount(count))?.trailing;
    expect(rows).toHaveLength(3);

    const priced = rowOf(1_000);
    expect(priced?.value).not.toBe("Unpriced");
    expect(priced?.size).toBeUndefined();

    // The row has a total and no price: the one case 1.4.0 shrank.
    const missing = rowOf(500);
    expect(missing?.value).toBe("Unpriced");
    expect(missing?.size).toBe(11);

    // A price that is not a number prints the same word, at the row's own 12, as 1.4.0's
    // `cost === null` left it.
    const notANumber = rowOf(400);
    expect(notANumber?.value).toBe("Unpriced");
    expect(notANumber?.size).toBeUndefined();
  });

  it("drops a bucket row whose series has no usage there", () => {
    const series: AnalyticsSeries[] = [
      entity("claude-opus-4", [
        costed({ cacheRead: 1_000 }, 0.000002),
        costed({}, 0),
        costed({}, 0),
        costed({}, 0),
      ]),
      entity("gpt-5-codex", [
        costed({}, 0),
        costed({ cacheRead: 500 }, 0.000002),
        costed({}, 0),
        costed({}, 0),
      ]),
    ];
    const model = modelOf(snapshotOf({ series }));

    // A zero series is absent from the bar and from the reading that describes it.
    expect(model.readings[0]?.details.map((detail) => detail.label)).toEqual([
      "claude-opus-4",
      "API-equivalent total",
    ]);
    expect(model.readings[1]?.details.map((detail) => detail.label)).toEqual([
      "gpt-5-codex",
      "API-equivalent total",
    ]);
  });

  it("captions an axis whose last bucket is unlabelled", () => {
    // Forty-one buckets at this design width take a stride of three, which leaves
    // the final bucket unlabelled: the caption names it instead.
    const boundaries: AnalyticsBucketBoundary[] = Array.from({ length: 41 }, (_, index) => ({
      startMs: FIRST_MS + index * HOUR_MS,
      endMs: FIRST_MS + (index + 1) * HOUR_MS,
    }));
    const series = SERIES.map(
      (entry): AnalyticsSeries => ({
        ...entry,
        buckets: boundaries.map((_boundary, index) =>
          costed({ cacheRead: 1_000 + index, input: 40 }, 0.000002),
        ),
      }),
    );
    const model = modelOf(snapshotOf({ buckets: boundaries, series }));
    const geometry = buildModelChartGeometry(
      rankSeries(series),
      boundaries,
      DEFAULT_MODEL_USAGE_SIZE,
    );
    const last = boundaries.at(-1)!;

    // v1.4.0 captioned the range's *end instant*, one millisecond inside the last
    // half-open bucket (`74e8fcfd:src/ui/format.ts:234-241`), so an hourly range ends
    // at the last minute of its final hour rather than at the next hour's boundary.
    expect(
      axisRangeCaption(
        formatBucketTick(last.endMs - 1, "hour", UTC),
        boundaries.length,
        geometry.labelIndexes,
      ),
    ).toBe(model.caption);
    // The final bucket opens at 01:00 UTC, so its last included instant is 01:59.
    expect(model.caption).toBe("Through 01:59");
    expect(model.caption).not.toBe(`Through ${formatBucketTick(last.endMs, "hour", UTC)}`);
  });

  it("says so when the answer carries no series yet", () => {
    const model = modelsRanking.buildModelsRankingChartModel({
      snapshot: undefined,
      zone: UTC,
      palette: PALETTE,
    });

    expect(model.readings).toEqual([]);
    expect(model.legend).toEqual([]);
    expect(model.figures).toEqual([]);
    expect(model.empty).toBe("No activity in this range.");
    expect(model.title).toBe("Usage by model");
    // A page's own sentence wins, as the range chart's `emptyMessage` did.
    expect(modelOf(snapshotOf({ series: [] }), { empty: "Nothing here." }).empty).toBe(
      "Nothing here.",
    );
  });

  it("carries the Models page's own two figures, or a page's figures in their place", () => {
    const model = modelOf();

    expect(model.figures.map((figure) => figure.label)).toEqual([
      "Processed tokens",
      "API-equivalent estimate",
    ]);
    expect(model.figures[0]?.emphasis).toBe("primary");
    // The estimate's figure carries what v1.4.0's `CostInfo` said as well as what this
    // total is (`74e8fcfd:src/ui/views/models.tsx:78-93`,
    // `components/cost-estimate.tsx:15-31`): a figure has one title.
    expect(model.figures[1]?.title).toContain(API_EQUIVALENT_TOOLTIP);
    expect(model.figures[1]?.title).toContain(costValueTitle(snapshotOf().totals));

    const replaced = modelOf(snapshotOf(), {
      figures: [{ key: "sessions", label: "Sessions", value: "3" }],
    });
    expect(replaced.figures.map((figure) => figure.label)).toEqual(["Sessions"]);
  });

  it("keys a rebuild by the data, the inks, the size and the zone", () => {
    const base = modelOf().version;
    // A payload that is the same answers the same key, or every frame would decode.
    expect(modelOf().version).toBe(base);
    expect(modelOf(snapshotOf(), { palette: { ...PALETTE, other: "#ffffffff" } }).version).not.toBe(
      base,
    );
    expect(
      modelOf(snapshotOf(), { size: { ...DEFAULT_MODEL_USAGE_SIZE, width: 640 } }).version,
    ).not.toBe(base);
    // The zone dates every axis figure, so a payload in another zone is another figure.
    expect(
      modelsRanking.buildModelsRankingChartModel({
        snapshot: snapshotOf(),
        zone: () => 3600,
        palette: PALETTE,
      }).version,
    ).not.toBe(base);
    // A bucket whose total moved draws different bars, so it draws a new figure.
    const moved: AnalyticsSeries[] = SERIES.map((entry, entryIndex) =>
      entryIndex === 0
        ? {
            ...entry,
            buckets: entry.buckets.map((bucket, index) =>
              index === 0 ? { ...bucket, total: bucket.total + 1 } : bucket,
            ),
          }
        : entry,
    );
    expect(modelOf(snapshotOf({ series: moved })).version).not.toBe(base);
    // A subdivided child that moved redraws too: its slices are part of the picture.
    const opus = SERIES[0]!;
    const children = opus.kind === "entity" ? opus.childBuckets : undefined;
    const shrunk: AnalyticsSeries[] = [
      {
        ...opus,
        childBuckets: children?.map((bucket, index) =>
          index === 0
            ? bucket.map((slice) => ({ ...slice, tokens: { ...slice.tokens, total: 1 } }))
            : bucket,
        ),
      } as AnalyticsSeries,
      ...SERIES.slice(1),
    ];
    expect(modelOf(snapshotOf({ series: shrunk })).version).not.toBe(base);
    // The figure's own name is written into the document — `svgDocument`'s `aria-label`
    // is `model.label`, which carries the title — so a page that retitles the chart
    // must not be served the image that spells the old one.
    expect(modelOf(snapshotOf(), { title: "Usage by model, yesterday" }).version).not.toBe(base);
    expect(modelOf(snapshotOf(), { title: "Usage by model, yesterday" }).label).toContain(
      "yesterday",
    );
  });
});

/* The figure ---------------------------------------------------------------- */

/**
 * Two priced models over two hourly buckets: small enough to pin the whole document.
 *
 * This is the fixture a golden buys: one coordinate, one ink or one attribute that
 * moves shows up as one line of the diff instead of passing every count in the file,
 * and the picture is the contract, not the count of the elements in it.
 */
const GOLDEN_BOUNDARIES: AnalyticsBucketBoundary[] = [0, 1].map((index) => ({
  startMs: FIRST_MS + index * HOUR_MS,
  endMs: FIRST_MS + (index + 1) * HOUR_MS,
}));
const GOLDEN_A = [
  costed({ cacheRead: 1_000, input: 200 }, 0.000002),
  costed({ cacheRead: 800, input: 100 }, 0.000002),
];
const GOLDEN_B = [
  costed({ cacheRead: 400, input: 50, output: 250 }, 0.000001),
  costed({ input: 300 }, 0.000001),
];
const GOLDEN_SNAPSHOT = snapshotOf({
  range: "24h",
  window: { sinceMs: FIRST_MS, untilMs: FIRST_MS + 2 * HOUR_MS },
  bucketUnit: "hour",
  buckets: GOLDEN_BOUNDARIES,
  series: [entity("claude-opus-4", GOLDEN_A), entity("gpt-5-codex", GOLDEN_B)],
  sessionCount: 1,
  stepCount: 2,
});

/**
 * The whole document for two priced buckets, element for element.
 *
 * The figure is propped open by hand rather than written on one line: it is one 5 kB
 * string, and a diff of one wrapped piece reads as the change it is.
 */
const GOLDEN =
  '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="260" viewBox="0 0 ' +
  '900 260" role="img" aria-label="Usage by model. Stacked token usage by model, ' +
  'with API-equivalent cost on the right axis."><line data-part="grid" x1="48" x2' +
  '="842" y1="236" y2="236" stroke="#ffffff14" stroke-width="1"/><line data-part=' +
  '"grid" x1="48" x2="842" y1="180" y2="180" stroke="#ffffff14" stroke-width="1"/' +
  '><line data-part="grid" x1="48" x2="842" y1="124" y2="124" stroke="#ffffff14" ' +
  'stroke-width="1"/><line data-part="grid" x1="48" x2="842" y1="68" y2="68" stro' +
  'ke="#ffffff14" stroke-width="1"/><line data-part="grid" x1="48" x2="842" y1="1' +
  '2" y2="12" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" data-ax' +
  'is="tokens" x="40" y="239" text-anchor="end" font-size="10" font-family="ui-sa' +
  'ns-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fi' +
  'll="#969696ff">0</text><text data-part="axis" data-axis="tokens" x="40" y="183' +
  '" text-anchor="end" font-size="10" font-family="ui-sans-serif, system-ui, sans' +
  '-serif" style="font-variant-numeric: tabular-nums" fill="#969696ff">500</text>' +
  '<text data-part="axis" data-axis="tokens" x="40" y="127" text-anchor="end" fon' +
  't-size="10" font-family="ui-sans-serif, system-ui, sans-serif" style="font-var' +
  'iant-numeric: tabular-nums" fill="#969696ff">1.0k</text><text data-part="axis"' +
  ' data-axis="tokens" x="40" y="71" text-anchor="end" font-size="10" font-family' +
  '="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-n' +
  'ums" fill="#969696ff">1.5k</text><text data-part="axis" data-axis="tokens" x="' +
  '40" y="15" text-anchor="end" font-size="10" font-family="ui-sans-serif, system' +
  '-ui, sans-serif" style="font-variant-numeric: tabular-nums" fill="#969696ff">2' +
  '.0k</text><text data-part="axis-title" data-axis="tokens" x="48" y="6" text-an' +
  'chor="start" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif"' +
  ' style="font-variant-numeric: tabular-nums" fill="#969696ff" font-weight="550"' +
  ' letter-spacing="0.06em">TOKEN USAGE</text><text data-part="axis-title" data-a' +
  'xis="cost" x="842" y="6" text-anchor="end" font-size="10" font-family="ui-sans' +
  '-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fill' +
  '="#ffb900ff" font-weight="550" letter-spacing="0.06em">API-EQUIVALENT ($)</tex' +
  't><line data-part="tick-mark" x1="842" x2="846" y1="236" y2="236" stroke="#fff' +
  'fff14" stroke-width="1"/><line data-part="tick-mark" x1="842" x2="846" y1="180' +
  '" y2="180" stroke="#ffffff14" stroke-width="1"/><line data-part="tick-mark" x1' +
  '="842" x2="846" y1="124" y2="124" stroke="#ffffff14" stroke-width="1"/><line d' +
  'ata-part="tick-mark" x1="842" x2="846" y1="68" y2="68" stroke="#ffffff14" stro' +
  'ke-width="1"/><line data-part="tick-mark" x1="842" x2="846" y1="12" y2="12" st' +
  'roke="#ffffff14" stroke-width="1"/><text data-part="axis" data-axis="cost" x="' +
  '850" y="239" text-anchor="start" font-size="10" font-family="ui-sans-serif, sy' +
  'stem-ui, sans-serif" style="font-variant-numeric: tabular-nums" fill="#ffb900f' +
  'f">0</text><text data-part="axis" data-axis="cost" x="850" y="183" text-anchor' +
  '="start" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif" sty' +
  'le="font-variant-numeric: tabular-nums" fill="#ffb900ff">0.001</text><text dat' +
  'a-part="axis" data-axis="cost" x="850" y="127" text-anchor="start" font-size="' +
  '10" font-family="ui-sans-serif, system-ui, sans-serif" style="font-variant-num' +
  'eric: tabular-nums" fill="#ffb900ff">0.002</text><text data-part="axis" data-a' +
  'xis="cost" x="850" y="71" text-anchor="start" font-size="10" font-family="ui-s' +
  'ans-serif, system-ui, sans-serif" style="font-variant-numeric: tabular-nums" f' +
  'ill="#ffb900ff">0.003</text><text data-part="axis" data-axis="cost" x="850" y=' +
  '"15" text-anchor="start" font-size="10" font-family="ui-sans-serif, system-ui,' +
  ' sans-serif" style="font-variant-numeric: tabular-nums" fill="#ffb900ff">0.004' +
  '</text><rect data-part="segment" data-series-key="model:known:claude-opus-4" d' +
  'ata-bucket-index="0" x="103.58" y="101.6" width="285.84" height="134.4" rx="1"' +
  ' ry="1" fill="#51a2ffff"/><rect data-part="segment" data-series-key="model:kno' +
  'wn:gpt-5-codex" data-bucket-index="0" x="103.58" y="22.2" width="285.84" heigh' +
  't="78.4" rx="1" ry="1" fill="#a684ffff"/><rect data-part="segment" data-series' +
  '-key="model:known:claude-opus-4" data-bucket-index="1" x="500.58" y="135.2" wi' +
  'dth="285.84" height="100.8" rx="1" ry="1" fill="#51a2ffff"/><rect data-part="s' +
  'egment" data-series-key="model:known:gpt-5-codex" data-bucket-index="1" x="500' +
  '.58" y="100.6" width="285.84" height="33.6" rx="1" ry="1" fill="#a684ffff"/><p' +
  'ath data-part="cost-line-halo" d="M 246.50 62.40 C 378.83 81.07 511.17 99.73 6' +
  '43.50 118.40" fill="none" stroke="#000000bf" stroke-width="3.25" stroke-lineca' +
  'p="round" stroke-linejoin="round"/><path data-part="cost-line" data-buckets="0' +
  '-1" d="M 246.50 62.40 C 378.83 81.07 511.17 99.73 643.50 118.40" fill="none" s' +
  'troke="#ffb900ff" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="' +
  'round"/><text data-part="axis" data-axis="buckets" x="246.5" y="252" text-anch' +
  'or="middle" font-size="10" font-family="ui-sans-serif, system-ui, sans-serif" ' +
  'style="font-variant-numeric: tabular-nums" fill="#969696ff">09:00</text><text ' +
  'data-part="axis" data-axis="buckets" x="643.5" y="252" text-anchor="middle" fo' +
  'nt-size="10" font-family="ui-sans-serif, system-ui, sans-serif" style="font-va' +
  'riant-numeric: tabular-nums" fill="#969696ff">10:00</text></svg>';

describe("the Models page's chart figure", () => {
  it("is the golden document for two priced buckets", () => {
    const model = modelOf(GOLDEN_SNAPSHOT);

    expect(modelsRanking.renderModelUsageChartSvg(model)).toBe(GOLDEN);
  });

  it("puts both axes, their ticks, the two titles and the bucket labels in the figure", () => {
    const model = modelOf();
    const svg = modelsRanking.renderModelUsageChartSvg(model);
    const geometry = model.geometry;

    // 1.4.0 drew them inside its `<svg>` (`model-usage-chart.tsx:410-500`), so they
    // are inside the document here: axis text beside the image could not line up
    // with a figure the host scales to the panel's width.
    const grid = attributesOf("grid", svg);
    expect(grid).toHaveLength(geometry.ticks.length);
    geometry.ticks.forEach((tick, tickIndex) => {
      expect(Number(grid[tickIndex]?.y1)).toBeCloseTo(tick.y, 2);
      expect(Number(grid[tickIndex]?.x1)).toBeCloseTo(geometry.plot.left, 2);
      expect(Number(grid[tickIndex]?.x2)).toBeCloseTo(geometry.plot.right, 2);
      expect(grid[tickIndex]?.stroke).toBe(PALETTE.grid);
      expect(svg).toContain(`>${formatTokenCount(tick.value)}</text>`);
    });
    expect(svg).toContain(">TOKEN USAGE</text>");
    // The axis titles are 550 with 1.4.0's own tracking.
    for (const attributes of attributesOf("axis-title", svg)) {
      expect(attributes["font-weight"]).toBe("550");
      expect(attributes["letter-spacing"]).toBe("0.06em");
    }
    // The bucket labels are the payload's own zone read back, under each slot's centre.
    const ticks = attributesOf("axis", svg).filter((row) => row["data-axis"] === "buckets");
    expect(ticks).toHaveLength(geometry.labelIndexes.length);
    expect(Number(ticks[0]?.x)).toBeCloseTo(
      geometry.slotX(geometry.labelIndexes[0]!) + geometry.slot / 2,
      2,
    );
    expect(Number(ticks[0]?.y)).toBeCloseTo(model.size.height - 8, 2);
    expect(ticks[0]?.["text-anchor"]).toBe("middle");
  });

  it("draws the cost line as the overlay's own path, and a lone bucket as a short arm", () => {
    const model = modelOf();
    const svg = modelsRanking.renderModelUsageChartSvg(model);
    const lines = attributesOf("cost-line", svg);

    expect(lines).toHaveLength(model.cost.runs.length);
    model.cost.runs.forEach((run, index) => {
      const line = lines[index]!;
      // The path is the shared module's monotone cubic, not a second interpolation.
      expect(line.d).toBe(run.path);
      expect(line.stroke).toBe(PALETTE.cost);
      // `.qg-chart__cost-line`: 1.25 wide, round joins, no fill
      // (`src/ui/styles.css:1393-1401`).
      expect(line["stroke-width"]).toBe("1.25");
      expect(line["stroke-linecap"]).toBe("round");
      expect(line["stroke-linejoin"]).toBe("round");
      expect(line.fill).toBe("none");
      expect(line["data-partial"]).toBe(run.partial ? "true" : undefined);
    });

    // 1.4.0's `drop-shadow(0 0 1px rgb(0 0 0 / .75))` (`styles.css:1400`), drawn as the
    // session chart draws the same halo: a second stroke of the same path, under it, one
    // point wider on each side — 1.25 + 2 — in the shadow's ink at its own alpha, with
    // the marks' own round joins (`0.75 × 255` is `0xbf`, as `#RRGGBBAA`).
    const haloLines = attributesOf("cost-line-halo", svg);
    expect(haloLines).toHaveLength(model.cost.runs.length);
    model.cost.runs.forEach((run, index) => {
      const halo = haloLines[index]!;
      expect(halo.d).toBe(run.path);
      expect(halo.fill).toBe("none");
      expect(halo.stroke).toBe("#000000bf");
      expect(halo["stroke-width"]).toBe("3.25");
      expect(halo["stroke-linecap"]).toBe("round");
      expect(halo["stroke-linejoin"]).toBe("round");
    });
    // Under, not over: each run's halo is the element immediately before its line, so no
    // line is drawn beneath a later run's shadow.
    const parts = orderedParts(svg).filter(
      (part) => part.part === "cost-line" || part.part === "cost-line-halo",
    );
    expect(parts.map((part) => part.part)).toEqual(
      model.cost.runs.flatMap(() => ["cost-line-halo", "cost-line"]),
    );
    // The old halo was a filter, and this document declares none at all.
    expect(svg).not.toContain("<filter");
    expect(svg).not.toContain("<defs>");
    // A lone bucket's arm carried both of 1.4.0's classes — `"qg-chart__cost-line
    // qg-chart__cost-isolated"` (`model-usage-chart.tsx:559`) — so it wears the halo
    // too, and only its 1.5-unit width is its own (`styles.css:1404-1406`).
    expect(attributesOf("cost-isolated-halo", svg)).toHaveLength(0);
    // Four numeric buckets make one run and no isolated mark.
    expect(model.cost.isolated).toHaveLength(0);
    expect(attributesOf("cost-isolated", svg)).toHaveLength(0);

    // A numeric bucket with no numeric neighbour on either side is an arm, never a dot
    // (`model-usage-chart.tsx:520-535`).
    const lone = snapshotOf({
      series: [
        entity("claude-opus-4", [
          costed({ cacheRead: 100 }, null),
          costed({ cacheRead: 200 }, null),
          costed({ cacheRead: 300 }, 0.000002),
          costed({ cacheRead: 400 }, null),
        ]),
      ],
    });
    const isolated = modelOf(lone);
    expect(isolated.cost.isolated).toHaveLength(1);
    expect(isolated.cost.runs).toHaveLength(0);
    const [arm] = attributesOf("cost-isolated", modelsRanking.renderModelUsageChartSvg(isolated));
    const point = isolated.cost.isolated[0]!;
    expect(Number(arm?.x1)).toBeCloseTo(point.x - 3, 2);
    expect(Number(arm?.x2)).toBeCloseTo(point.x + 3, 2);
    expect(Number(arm?.y1)).toBeCloseTo(point.y!, 2);
    expect(Number(arm?.y1)).toBe(Number(arm?.y2));
    expect(arm?.["data-status"]).toBe("priced");
    expect(arm?.["stroke-width"]).toBe("1.5");
    expect(arm?.filter).toBeUndefined();
    // A range whose only price is a lone bucket draws no line, and still draws the
    // shadow under the arm: the arm carried the line's halo class, so it gets the line's
    // halo, widened from 1.5 by the same two points and drawn at the arm's own edges.
    const armOnly = modelsRanking.renderModelUsageChartSvg(isolated);
    expect(attributesOf("cost-isolated", armOnly)).toHaveLength(1);
    expect(attributesOf("cost-line", armOnly)).toHaveLength(0);
    const [armHalo] = attributesOf("cost-isolated-halo", armOnly);
    expect(armHalo?.stroke).toBe("#000000bf");
    expect(armHalo?.["stroke-width"]).toBe("3.5");
    expect(armHalo?.["stroke-linecap"]).toBe("round");
    for (const edge of ["x1", "x2", "y1", "y2"]) expect(armHalo?.[edge]).toBe(arm?.[edge]);
    // Under the arm, which is what keeps the arm's own ink visible on top of it.
    const armParts = orderedParts(armOnly)
      .filter((part) => part.part === "cost-isolated" || part.part === "cost-isolated-halo")
      .map((part) => part.part);
    expect(armParts).toEqual(["cost-isolated-halo", "cost-isolated"]);
  });

  it("keeps a constant cost line visible, and shadows it the same way", () => {
    // Four buckets at one price: the run's path is horizontal, so it carries the
    // payload a stroke can draw and a blur region cannot describe. The halo is a stroke
    // of that same path, so it needs no region of its own and cannot be dropped for one
    // — the line and its shadow are the same element, drawn twice.
    const flat = snapshotOf({
      series: [
        entity("claude-opus-4", [
          costed({ input: 1_000 }, 0.000002),
          costed({ input: 1_000 }, 0.000002),
          costed({ input: 1_000 }, 0.000002),
          costed({ input: 1_000 }, 0.000002),
        ]),
      ],
    });
    const model = modelOf(flat);
    const run = model.cost.runs[0]!;
    const svg = modelsRanking.renderModelUsageChartSvg(model);

    expect(run.pointCount).toBe(4);
    expect(new Set(model.cost.points.map((point) => point.y)).size).toBe(1);
    // The line is drawn, and its halo under it along the same flat path.
    const [line] = attributesOf("cost-line", svg);
    expect(line?.d).toBe(run.path);
    expect(line?.d).toBeDefined();
    const [halo] = attributesOf("cost-line-halo", svg);
    expect(halo?.d).toBe(run.path);
    expect(halo?.stroke).toBe("#000000bf");
    expect(halo?.["stroke-width"]).toBe("3.25");
  });
});

/* Emphasis and subdivision --------------------------------------------------- */

describe("the Models page's chart emphasis", () => {
  it("quietens every other series and the cost line while one badge is emphasised", () => {
    const model = modelOf();
    const first = model.legend[0]!;
    const quiet = segmentsOf(modelsRanking.renderModelUsageChartSvg(model));
    const emphasised = segmentsOf(modelsRanking.renderModelUsageChartSvg(model, first.seriesKey));
    const svg = modelsRanking.renderModelUsageChartSvg(model, first.seriesKey);

    expect(quiet.every((rect) => rect.opacity === undefined)).toBe(true);
    quiet.forEach((rect, index) => {
      // `.qg-chart[data-highlight] .qg-chart__segment:not([data-highlighted="true"])`
      // (`src/ui/styles.css:1370-1372`): the others quiet, the active one does not.
      const expected = rect["data-series-key"] === first.seriesKey ? undefined : "0.42";
      expect(emphasised[index]?.opacity).toBe(expected);
    });
    // The line keeps its true geometry and only its tone moves
    // (`src/ui/styles.css:1994-2001`), and the axis that annotates it with it.
    const [line] = attributesOf("cost-line", svg);
    expect(line?.stroke).toBe(PALETTE.costQuiet);
    const costFigures = attributesOf("axis", svg).filter((row) => row["data-axis"] === "cost");
    expect(costFigures.length).toBeGreaterThan(0);
    for (const figure of costFigures) expect(figure.fill).toBe(PALETTE.costQuiet);
    const costTitle = attributesOf("axis-title", svg).find((row) => row["data-axis"] === "cost");
    expect(costTitle?.fill).toBe(PALETTE.costQuiet);
    // The token axis is not the emphasised thing and keeps its own ink.
    const tokenFigures = attributesOf("axis", svg).filter((row) => row["data-axis"] === "tokens");
    for (const figure of tokenFigures) expect(figure.fill).toBe(PALETTE.axisText);
  });

  it("divides the active series' bars into the payload's children", () => {
    const model = modelOf();
    const opus = model.legend.find((entry) => entry.seriesKey === "model:known:claude-opus-4")!;
    const svg = modelsRanking.renderModelUsageChartSvg(model, opus.seriesKey);
    const slices = slicesOf(svg);

    // Two children in every bucket of the emphasised series, and none anywhere else.
    const buckets = model.geometry.bars.length;
    expect(slices).toHaveLength(buckets * 2);
    for (const slice of slices) {
      expect(slice["data-slice-kind"]).toBe("child");
      expect(slice["data-series-key"]).toBe(opus.seriesKey);
      // A slice's ink is its parent's: the subdivision never borrows another rank.
      expect(slice.fill).toBe(PALETTE.ranks[0]);
      // The neutral shade ladder, top to bottom, from `model-chart-composition.ts`.
      expect(Number(slice["fill-opacity"])).toBeGreaterThan(0.5);
      expect(Number(slice["fill-opacity"])).toBeLessThanOrEqual(0.95);
      expect(slice.stroke).toBeUndefined();
    }
    const firstBucket = slices.filter((slice) => slice["data-bucket-index"] === "0");
    expect(firstBucket.map((slice) => slice["data-child-key"])).toEqual([
      entityKey("provider", { kind: "known", id: "anthropic" }),
      entityKey("provider", { kind: "known", id: "openai" }),
    ]);
    // The envelope keeps its exact geometry and only its own fill quietens.
    const envelope = segmentsOf(svg).find(
      (rect) => rect["data-series-key"] === opus.seriesKey && rect["data-bucket-index"] === "0",
    )!;
    expect(envelope["fill-opacity"]).toBe("0.32");
    // Slices and envelope tile: the first slice starts at the envelope's bottom edge,
    // the second at the first's top, and the two heights are the envelope's own.
    const segment = model.geometry.bars[0]!.segments.find(
      (candidate) => candidate.seriesIndex === 0,
    )!;
    expect(Number(firstBucket[0]?.height) + Number(firstBucket[1]?.height)).toBeCloseTo(
      segment.height,
      6,
    );
    expect(Number(firstBucket[0]?.y) + Number(firstBucket[0]?.height)).toBeCloseTo(
      segment.y + segment.height,
      6,
    );
    expect(Number(firstBucket[1]?.y) + Number(firstBucket[1]?.height)).toBeCloseTo(
      Number(firstBucket[0]?.y),
      6,
    );
  });

  it("marks the slice the breakdown selects, and quiets its siblings", () => {
    const model = modelOf();
    const opus = model.legend.find((entry) => entry.seriesKey === "model:known:claude-opus-4")!;
    const inspected = {
      child: {
        seriesKey: opus.seriesKey,
        childKey: entityKey("provider", { kind: "known", id: "openai" }),
      },
    };
    const svg = modelsRanking.renderModelUsageChartSvg(model, opus.seriesKey, inspected);
    const slices = slicesOf(svg);

    // `data-highlighted` and the volley of opacities are 1.4.0's own three rules:
    // an unselected slice quiets to 0.38 (`styles.css:1354-1362`) and the selected
    // one takes the text ink as a one-unit stroke (`styles.css:1364-1368`).
    for (const slice of slices) {
      const selected = slice["data-child-key"] === inspected.child.childKey;
      expect(slice["data-highlighted"]).toBe(String(selected));
      expect(slice.opacity).toBe(selected ? undefined : "0.38");
      expect(slice.stroke).toBe(selected ? PALETTE.highlight : undefined);
      expect(slice["stroke-width"]).toBe(selected ? "1" : undefined);
      // The one-unit mark is drawn *inside* the slice, not half outside it: 1.4.0 set
      // `paint-order: stroke` on the selected slice (`styles.css:1364-1368`), so the
      // stroke never eats into the neighbouring slice's share.
      expect(slice["paint-order"]).toBe(selected ? "stroke" : undefined);
    }
    // The selection belongs to the emphasised series: a frame without the emphasis
    // draws no slices at all, selected or not.
    expect(slicesOf(modelsRanking.renderModelUsageChartSvg(model))).toHaveLength(0);
  });

  it("subdivides the aggregate by its hidden parents, not by the opposite dimension", () => {
    const model = modelOf();
    const aggregate = model.legend.at(-1)!;
    const svg = modelsRanking.renderModelUsageChartSvg(model, aggregate.seriesKey);
    const slices = slicesOf(svg);

    expect(aggregate.label).toBe("Other");
    expect(slices.length).toBeGreaterThan(0);
    for (const slice of slices) {
      expect(slice["data-slice-kind"]).toBe("parent");
      expect(slice.fill).toBe(PALETTE.other);
      expect(slice["data-parent-key"]).toBeDefined();
      expect(slice["data-child-key"]).toBeUndefined();
    }
    expect(slices[0]?.["data-parent-key"]).toBe(
      entityKey("model", { kind: "known", id: "gemini-3-pro" }),
    );
  });

  it("keeps the parent envelope when a sole hidden parent is selected", () => {
    // One hidden parent cannot divide into slices: 1.4.0 emphasised the aggregate's
    // own bar instead, and quietened it when the selected parent was another row.
    const series: AnalyticsSeries[] = [
      entity("claude-opus-4", OPUS_BUCKETS),
      other(OTHER_BUCKETS, undefined, [
        [{ identity: { kind: "known", id: "gemini-3-pro" }, tokens: OTHER_BUCKETS[0]! }],
        [{ identity: { kind: "known", id: "gemini-3-pro" }, tokens: OTHER_BUCKETS[1]! }],
        [{ identity: { kind: "known", id: "gemini-3-pro" }, tokens: OTHER_BUCKETS[2]! }],
        [{ identity: { kind: "known", id: "gemini-3-pro" }, tokens: OTHER_BUCKETS[3]! }],
      ]),
    ];
    const model = modelOf(snapshotOf({ series }));
    const aggregate = model.legend.at(-1)!;
    const sole = {
      parent: {
        seriesKey: aggregate.seriesKey,
        parentKey: entityKey("model", { kind: "known", id: "gemini-3-pro" }),
      },
    };
    const svg = modelsRanking.renderModelUsageChartSvg(model, aggregate.seriesKey, sole);

    expect(slicesOf(svg)).toHaveLength(0);
    const envelope = segmentsOf(svg).find(
      (rect) => rect["data-series-key"] === aggregate.seriesKey,
    )!;
    // Selected: the aggregate *is* the row under the pointer, so it stays at full ink.
    expect(envelope.opacity).toBeUndefined();

    // A selection that names no parent in this payload selects nothing at all.
    const stray = modelsRanking.renderModelUsageChartSvg(model, aggregate.seriesKey, {
      parent: {
        seriesKey: aggregate.seriesKey,
        parentKey: entityKey("model", { kind: "known", id: "grok-5" }),
      },
    });
    expect(
      segmentsOf(stray).find((rect) => rect["data-series-key"] === aggregate.seriesKey)?.opacity,
    ).toBe(undefined);
  });

  it("keys the variant by the emphasis and the selection, so two figures are two keys", () => {
    expect(modelsRanking.modelChartVariant(undefined, undefined)).toBe("||");
    expect(modelsRanking.modelChartVariant("model:known:claude-opus-4", undefined)).not.toBe(
      modelsRanking.modelChartVariant(undefined, undefined),
    );
    expect(
      modelsRanking.modelChartVariant("model:known:claude-opus-4", {
        child: { seriesKey: "model:known:claude-opus-4", childKey: "provider:known:openai" },
      }),
    ).toContain("provider:known:openai");
  });
});

/* The surface --------------------------------------------------------------- */

/** The box that owns the surface: the figure's own frame. */
function plotBox(node: unknown): RenderedNode {
  const drawn = allOf(node, "box").find((rendered) =>
    childrenOf(rendered).some((child) => (child as RenderedNode | null)?.kind === "surface"),
  );
  expect(drawn).toBeDefined();
  return drawn as RenderedNode;
}

/** A hover handler, as the fake library recorded it. */
function hoverOf(node: RenderedNode): (event: { kind: "hover"; entered: boolean }) => void {
  return propsOf(node).onHover as (event: { kind: "hover"; entered: boolean }) => void;
}

describe("the Models page's chart surface", () => {
  it("draws one focusable transparent column per bucket, named as 1.4.0 named it", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const tree = view.render(model);

    const hits = hitColumns(tree);
    expect(hits).toHaveLength(model.readings.length);
    model.readings.forEach((reading, index) => {
      const props = propsOf(hits[index]!);
      // v1.4.0's `<li class="qg-chart__hit">`: one per bucket, reachable by Tab,
      // labelled with the whole bucket (`model-usage-chart.tsx:609`).
      expect(props.label).toBe(reading.ariaLabel);
      expect(props.focusable).toBe(true);
      expect(props.w).toBe("full");
      expect(props.h).toBe("full");
      // It answers a press, so it says it is a control (`opencode.d.ts:154`, `:698`,
      // `:929-930`): a focusable box with a name and no role was reached by Tab and
      // read as nothing.
      expect(props.role).toBe("button");
    });
    // The buckets live in one named list, as v1.4.0's `<ul class="qg-chart__hits"
    // aria-label="${title} buckets">` did (`model-usage-chart.tsx:591-595`) — and as
    // one focus group, which is the only way a key presses the focused bucket
    // (`opencode.d.ts:1307-1311`): one Tab stop for the row, the arrow keys between
    // the buckets, Space or Return inspecting the focused one.
    const group = descendants(tree).find((node) => propsOf(node).key === `${model.key}-hits`)!;
    expect(group.kind).toBe("frame");
    // `group`, not `list`: the buckets are a row, and `opencode.d.ts:1308` moves a
    // `list` group on Up and Down only, adding Left and Right "otherwise" — so the role
    // that answers the arrows a reader presses on a row is the group, and Return is the
    // key it costs (see `chart-frame.ts`'s note).
    expect(propsOf(group).role).toBe("group");
    expect(propsOf(group).focusGroup).toBe(true);
    expect(propsOf(group).label).toBe(`${model.title} buckets`);
    // The figure is one image, fitted proportionally and named like its `<svg>` was.
    const figure = surfaceProps(tree);
    expect(figure.fit).toBe("contain");
    expect(figure.w).toBe("full");
    expect(figure.h).toBe("full");
    expect(figure.image).toEqual({ id: 1 });
    expect(figure.label).toBe(model.label);
    expect(figure.label).toContain("Stacked token usage by model, with API-equivalent cost");
    view.dispose();
  });

  it("opens a figure's explanation on one press of its stop", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf();
    const cost = model.figures.find((figure) => figure.key === "cost")!;
    expect(cost.title).toBeDefined();
    /** The stop that explains a figure, found by the line key the frame gives it. */
    const stopOf = (tree: unknown) =>
      allOf(tree, "box").find((node) => propsOf(node).key === "explained")!;
    /** The value line inside the stop, which is the line that carries the tooltip. */
    const valueLineOf = (tree: unknown) =>
      allOf(stopOf(tree), "text").find((node) => propsOf(node).key === "value")!;

    // 1.4.0's cost trigger opened its tooltip as it took focus
    // (`74e8fcfd:src/ui/components/estimate.tsx:30-46`); the host reports no focus
    // event (`opencode.d.ts:220`), so the press the strip's `focusGroup` gives the stop
    // opens it (`opencode.d.ts:1307-1311`) and `helpOpen` holds it there (`:705-709`).
    const tree = view.render(model);
    expect(propsOf(stopOf(tree)).focusable).toBe(true);
    // It takes a press, so it says what it is: a role is declared (`opencode.d.ts:154`,
    // `:698`) and focus is opt-in (`:929-930`).
    expect(propsOf(stopOf(tree)).role).toBe("button");
    // And it is named by 1.4.0's own short sentence for the trigger, not by the
    // paragraph the tooltip holds (`74e8fcfd:src/ui/components/cost-estimate.tsx:23`).
    expect(propsOf(stopOf(tree)).label).toBe("About the API-equivalent estimate");
    expect(propsOf(stopOf(tree)).label).not.toBe(cost.title);
    expect(
      descendants(tree).some((node) => {
        const props = propsOf(node);
        return props.key === `${model.key}-figures` && props.focusGroup === true;
      }),
    ).toBe(true);
    expect(propsOf(valueLineOf(tree)).help).toBe(cost.title);
    expect(propsOf(valueLineOf(tree)).helpOpen).toBeUndefined();

    (propsOf(stopOf(tree)).onPress as () => void)();
    expect(fires).toHaveLength(1);
    expect(propsOf(valueLineOf(view.render(model))).helpOpen).toBe(true);
    // The same press closes it, so one key both opens and dismisses the explanation.
    (propsOf(stopOf(view.render(model))).onPress as () => void)();
    expect(propsOf(valueLineOf(view.render(model))).helpOpen).toBeUndefined();

    // A press on the plot closes it too: the plot is where the reader went next, and
    // 1.4.0's tooltip hid on pointer leave and on blur
    // (`node_modules/@opencode/ui/src/overlays/tooltip/tooltip.tsx:136-137`) over the
    // trigger at `74e8fcfd:src/ui/components/estimate.tsx:29-46`. The press keeps its own
    // job, which is inspecting the bucket it landed in.
    (propsOf(stopOf(view.render(model))).onPress as () => void)();
    expect(propsOf(valueLineOf(view.render(model))).helpOpen).toBe(true);
    (propsOf(hitColumns(view.render(model))[0]!).onPress as () => void)();
    expect(view.inspected()).toBe(0);
    expect(propsOf(valueLineOf(view.render(model))).helpOpen).toBeUndefined();
    view.dispose();
  });

  it("draws a badge's swatch and its provider's mark, and keeps Other's empty gutter", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf(
      snapshotOf({
        dimension: "provider",
        series: [
          entity("anthropic", OPUS_BUCKETS),
          entity("openai", CODEX_BUCKETS),
          other(OTHER_BUCKETS),
        ],
      }),
    );
    // The row the frame drew for one entry, found by the key the legend gave it.
    const badgeOf = (tree: unknown, index: number) =>
      allOf(tree, "row").find((node) =>
        node.args.some(
          (arg) => (arg as { key?: unknown } | undefined)?.key === model.legend[index]!.key,
        ),
      )!;
    const tree = view.render(model);

    // The badges are one focus group, and it wears `group`: `opencode.d.ts:1308` moves a
    // `list` group on Up and Down only and adds Left and Right "otherwise", so a row of
    // badges takes the group and pays with Return (see `chart-frame.ts`'s note).
    const legend = descendants(tree).find((node) => propsOf(node).key === `${model.key}-legend`)!;
    expect(legend.kind).toBe("frame");
    expect(propsOf(legend).role).toBe("group");
    expect(propsOf(legend).focusGroup).toBe(true);
    // And it says what it lists, as 1.4.0's `<ul class="qg-legend"
    // aria-label={`${dimension()} series`}>` did
    // (`74e8fcfd:src/ui/components/model-usage-chart.tsx:256-258`). The dimension is the
    // payload's, so a page grouped by provider names provider series.
    expect(propsOf(legend).label).toBe("provider series");

    // 1.4.0 drew both marks, the swatch first (`model-usage-chart.tsx:290-302`): the
    // swatch is the series' own ink and the mark says which provider it is.
    const first = childrenOf(badgeOf(tree, 0));
    expect(propsOf(first[0]!).key).toBe("swatch");
    expect(propsOf(first[0]!).fill).toBe(model.legend[0]!.fill);
    expect(first[1]!.kind).toBe("icon");
    expect(first[1]!.args[0]).toBe(resolveProviderPresentation("anthropic").logoKey);
    // 14 px, in the weak icon ink: 1.4.0's mark was #969696 (`74e8fcfd:src/ui/styles.css:2006`)
    // and the label beside it #c7c7c7 (`:1818`), so the mark was the quieter of the two.
    // `icon-weak` is "a secondary icon" (`opencode.d.ts:31`); `icon-base` is the default
    // one (`:30`), and it sits level with a label's body text rather than below it.
    expect(propsOf(first[1]!).size).toBe(14);
    expect(propsOf(first[1]!).color).toBe("icon-weak");
    expect(propsOf(first[2]!).key).toBe("label");
    // The words are the entry's own ink, #c7c7c7 (`:1818`): `text-base` is the host's
    // body text (`opencode.d.ts:21`), which is where this window draws
    // `--qg-text-secondary` (a row's `LABEL`), so the label outranks its mark and not
    // the other way round (`chart-frame.ts`'s `LEGEND_LABEL`).
    expect(propsOf(first[2]!).color).toBe("text-base");
    // And the entry's own size: `font-size: var(--font-size-small)`
    // (`74e8fcfd:src/ui/styles.css:1820`), 13 px (`74e8fcfd:src/native/native.css:342`),
    // not the 11 a hint draws. 13 is the host's default body size as well
    // (`opencode.d.ts:1401`), so the words stand one point under their own 14-point mark.
    expect(propsOf(first[2]!).size).toBe(13);

    // The aggregate has no provider identity, so it keeps the column and drops the mark
    // (`styles.css:2009-2012`): the labels still start at one edge.
    const aggregate = childrenOf(badgeOf(tree, model.legend.length - 1));
    expect(propsOf(aggregate[1]!).key).toBe("mark-gutter");
    expect(aggregate[1]!.kind).toBe("box");
    expect(propsOf(aggregate[1]!).w).toBe(14);
    expect(propsOf(aggregate[1]!).h).toBe(14);
    expect(propsOf(aggregate[1]!).fill).toBeUndefined();

    // A model grouping has no mark column at all: neither an icon nor a gutter.
    const byModel = modelOf();
    const modelBadge = childrenOf(
      allOf(view.render(byModel), "row").find((node) =>
        node.args.some(
          (arg) => (arg as { key?: unknown } | undefined)?.key === byModel.legend[0]!.key,
        ),
      )!,
    );
    // A model grouping has no mark column at all: the slot stays empty rather than
    // holding a gutter, so the label follows the swatch directly.
    expect(modelBadge[1]).toBeNull();
    expect(propsOf(modelBadge[2]!).key).toBe("label");
    // The figure is the entry's own size too: 1.4.0's `.qg-legend__value` set no
    // size of its own (`74e8fcfd:src/ui/styles.css:1874-1877`), so the count it drew
    // (`model-usage-chart.tsx:303`) inherited the item's 13 (`:1820`,
    // `native.css:342`) rather than the 12 a row's figure beside a label takes.
    expect(propsOf(modelBadge[3]!).key).toBe("value");
    expect(propsOf(modelBadge[3]!).size).toBe(13);
    view.dispose();
  });

  it("shapes the plot box as the figure, and insets the columns in the plot's own units", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const plot = model.geometry.plot;
    const byKey = (key: string) =>
      descendants(view.render(model)).find(
        (rendered) => (rendered.args[0] as { key?: string } | undefined)?.key === key,
      );

    // The insets below are chart units only when the box is the drawing's own shape;
    // `contain` centres what it fits, so any other box letterboxes it.
    expect(propsOf(plotBox(view.render(model))).aspect).toBeCloseTo(
      model.size.width / model.size.height,
      10,
    );
    // 1.4.0 inset its hit container by the plot's margins and placed each hit over its
    // own slot (`74e8fcfd:src/ui/chart-layout.ts:5-27`). The weights are those same
    // units, so the four spacers and the columns add up to the figure exactly.
    expect(propsOf(byKey("above-plot")!).grow).toBe(plot.top);
    expect(propsOf(byKey("plot-band")!).grow).toBe(plot.height);
    expect(propsOf(byKey("left-axis")!).grow).toBe(plot.left);
    expect(propsOf(byKey("right-axis")!).grow).toBe(model.size.width - plot.right);
    expect(propsOf(byKey("below-plot")!).grow).toBe(model.size.height - plot.bottom);
    const columnProps = propsOf(byKey("models-ranking-columns")!);
    expect(columnProps.grow).toBe(plot.width);
    expect(columnProps.gap).toBe(0);
    expect(columnProps.cols).toBe(model.readings.length);
    view.dispose();
  });

  it("opens one tooltip on the inspected bucket, with its rows, swatches and estimate footer", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf();
    const idle = allOf(view.render(model), "tooltip")[0]!;
    const idleProps = propsOf(idle);
    // Nothing is inspected, so nothing shows and a bare hover opens nothing.
    expect(idleProps.open).toBe(false);
    expect(idleProps.disabled).toBe(true);
    expect(idleProps.side).toBe("top");

    hoverOf(hitColumns(view.render(model))[1]!)({ kind: "hover", entered: true });
    expect(view.inspected()).toBe(1);
    expect(fires).toHaveLength(1);

    const shown = allOf(view.render(model), "tooltip")[0]!;
    const props = propsOf(shown);
    expect(props.open).toBe(true);
    expect(props.disabled).toBe(false);
    const body = childrenOf(shown)[1];
    const lines = texts(body);
    const reading = model.readings[1]!;
    expect(lines).toContain(reading.head.label);
    expect(lines).toContain(reading.head.value);
    for (const detail of reading.details) {
      expect(lines).toContain(detail.label);
      expect(lines).toContain(detail.value);
    }
    // The estimate's own qualification is a hover on its figure, as `costValueTitle`
    // was on 1.4.0's footer (`model-usage-chart.tsx:666-676`).
    const footerValue = allOf(body, "text").at(-1)!;
    expect(String(footerValue.args[0])).toBe(reading.details.at(-1)?.value);
    expect(propsOf(footerValue).help).toBe(reading.details.at(-1)?.title);
    // Every row that has a swatch is drawn in the ink its bar was drawn with.
    const swatches = allOf(body, "box").filter((rendered) => propsOf(rendered).key === "swatch");
    expect(swatches).toHaveLength(
      reading.details.filter((detail) => detail.swatch !== undefined).length,
    );
    expect(propsOf(swatches[0]!).fill).toBe(reading.details[0]?.swatch?.fill);
    // A row's two figures are two columns, not one string: the count in the text ink and
    // the estimate in the muted one, each with its own title, as 1.4.0's four-column grid
    // had them (`model-usage-chart.tsx:640-663`, `src/ui/styles.css:2029-2049`).
    const twoColumn = reading.details.filter((detail) => detail.trailing !== undefined);
    expect(twoColumn.length).toBeGreaterThan(0);
    const trailing = allOf(body, "text").filter((node) => propsOf(node).key === "trailing");
    expect(trailing.map((node) => String(node.args[0]))).toEqual(
      twoColumn.map((detail) => detail.trailing!.value),
    );
    // `--qg-text-muted` #969696 is this window's `text-weak`
    // (`src/ui/styles.css:2043`); `text-muted` is the chrome's scale.
    expect(propsOf(trailing[0]!).color).toBe("text-weak");
    expect(propsOf(trailing[0]!).help).toBe(twoColumn[0]!.trailing!.title);
    // Both columns are the row's 12 here, and a row that prints `Unpriced` takes the
    // 11 1.4.0 gave that one word (`src/ui/styles.css:2048-2050`). The third bucket
    // is the one that carries both kinds of row.
    expect(propsOf(trailing[0]!).size).toBe(12);
    hoverOf(hitColumns(view.render(model))[2]!)({ kind: "hover", entered: true });
    const mixed = model.readings[2]!;
    const mixedBody = childrenOf(allOf(view.render(model), "tooltip")[0]!)[1];
    const mixedTrailing = allOf(mixedBody, "text").filter(
      (node) => propsOf(node).key === "trailing",
    );
    const columns = mixed.details.filter((detail) => detail.trailing !== undefined);
    expect(mixedTrailing.map((node) => propsOf(node).size)).toEqual(
      columns.map((detail) => (detail.trailing!.value === "Unpriced" ? 11 : 12)),
    );
    expect(columns.some((detail) => detail.trailing!.value === "Unpriced")).toBe(true);
    expect(columns.some((detail) => detail.trailing!.value !== "Unpriced")).toBe(true);
    // The count is its own column too, at full ink, titled with its own unit. The head
    // row's total comes first and the aggregate's footer last, and neither has a second
    // column.
    const values = allOf(body, "text").filter((node) => propsOf(node).key === "value");
    expect(values).toHaveLength(twoColumn.length + 2);
    expect(propsOf(values[1]!).color).toBe("text-strong");
    expect(String(values[1]!.args[0])).toBe(twoColumn[0]!.value);
    expect(propsOf(values[1]!).help).toBe(twoColumn[0]!.title);
    // The tooltip cost a node, not a decode.
    expect(images.created).toHaveLength(1);
    view.dispose();
  });

  it("clears the reading when the pointer leaves the inspected column", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf();
    const hoverAt = (index: number) => hoverOf(hitColumns(view.render(model))[index]!);

    hoverAt(2)({ kind: "hover", entered: true });
    expect(view.inspected()).toBe(2);
    // Passing over another column reads that one: one reading after another, never a
    // blank frame between them.
    hoverAt(1)({ kind: "hover", entered: true });
    expect(view.inspected()).toBe(1);
    // Leaving a column that is no longer the inspected one changes nothing.
    hoverAt(2)({ kind: "hover", entered: false });
    expect(view.inspected()).toBe(1);
    hoverAt(1)({ kind: "hover", entered: false });
    expect(view.inspected()).toBeUndefined();
    expect(fires).toHaveLength(3);
    view.dispose();
  });

  it("inspects a bucket on a press, which is the keyboard's way in", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const press = propsOf(hitColumns(view.render(model))[1]!).onPress as () => void;

    // A box reports no focus arriving, so a Tab plus Enter or Space is what inspects
    // a column from the keyboard: 1.4.0's `onFocus` had no host event.
    press();
    expect(view.inspected()).toBe(1);
    const body = texts(childrenOf(allOf(view.render(model), "tooltip")[0]!)[1]);
    expect(body).toContain(model.readings[1]!.head.value);
    view.dispose();
  });

  it("emphasises a series while its badge is hovered, and pins it on a press", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf();
    const first = model.legend[0]!;
    const second = model.legend[1]!;
    /** A legend badge: the row the frame drew around the entry's own key. */
    const badge = (index: number) =>
      allOf(view.render(model), "row").find((rendered) =>
        rendered.args.some(
          (arg) => (arg as { key?: string } | undefined)?.key === model.legend[index]!.key,
        ),
      )!;

    // The frame draws 1.4.0's badge border only where the emphasis asks for it
    // (`src/ui/styles.css:1838-1841`).
    expect(propsOf(badge(0)).border).toBeUndefined();
    expect(propsOf(badge(0)).label).toBe(first.ariaLabel);
    // The frame's badge is a control a reader is told about and a Tab reaches, as
    // 1.4.0's `<button aria-pressed>` was (`74e8fcfd:src/ui/styles.css:1838-1851`,
    // `opencode.d.ts:154`, `:929-930`).
    expect(propsOf(badge(0)).role).toBe("button");
    expect(propsOf(badge(0)).focusable).toBe(true);

    hoverOf(badge(0))({ kind: "hover", entered: true });
    expect(view.emphasis()).toBe(first.seriesKey);
    expect(propsOf(badge(0)).border).toBe("border-weak");
    expect(propsOf(badge(1)).border).toBeUndefined();
    // Moving between badges is one emphasis after another, not a quiet frame.
    hoverOf(badge(1))({ kind: "hover", entered: true });
    expect(view.emphasis()).toBe(second.seriesKey);
    hoverOf(badge(0))({ kind: "hover", entered: false });
    expect(view.emphasis()).toBe(second.seriesKey);
    hoverOf(badge(1))({ kind: "hover", entered: false });
    expect(view.emphasis()).toBeUndefined();

    // A press pins it, so it survives the pointer leaving; a second press releases it.
    (propsOf(badge(0)).onPress as () => void)();
    expect(view.emphasis()).toBe(first.seriesKey);
    expect(propsOf(badge(0)).selected).toBe(true);
    hoverOf(badge(1))({ kind: "hover", entered: true });
    // The pointer's emphasis outranks the pin, as 1.4.0's `activeSeries` did.
    expect(view.emphasis()).toBe(second.seriesKey);
    hoverOf(badge(1))({ kind: "hover", entered: false });
    expect(view.emphasis()).toBe(first.seriesKey);

    // A press on the plot clears the pin, as 1.4.0's chart-wide click did.
    (propsOf(hitColumns(view.render(model))[0]!).onPress as () => void)();
    expect(view.emphasis()).toBeUndefined();
    expect(fires.length).toBeGreaterThan(0);
    view.dispose();
  });

  it("never rebuilds the figure on a pointer move", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const hoverAt = (index: number) => hoverOf(hitColumns(view.render(model))[index]!);

    view.render(model);
    hoverAt(0)({ kind: "hover", entered: true });
    view.render(model);
    hoverAt(1)({ kind: "hover", entered: true });
    hoverAt(1)({ kind: "hover", entered: false });
    view.render(model);

    // Moving over the plot changes the tooltip and the inspection, never the picture.
    expect(images.created).toHaveLength(1);
    expect(view.inspected()).toBeUndefined();
    view.dispose();
  });

  it("holds at most two figures: the quiet one and the emphasised one", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const first = model.legend[0]!;
    const second = model.legend[1]!;

    view.render(model);
    view.render(model);
    // The same data is the same version: one decode, however many frames draw it.
    expect(images.created).toHaveLength(1);

    view.hover(first.seriesKey);
    view.render(model);
    expect(images.created).toHaveLength(2);
    // Both are held while the badge is emphasised, because leaving it swaps back.
    expect(images.released).toHaveLength(0);

    view.hover(undefined);
    view.render(model);
    // Back to the quiet figure, which was never freed: no third decode.
    expect(images.created).toHaveLength(2);
    expect(images.released).toHaveLength(0);

    view.hover(second.seriesKey);
    view.render(model);
    // A third figure replaces the first emphasised one, and the release follows the
    // decode — the frame that swaps images still has one to draw: `Images.Release`
    // frees an image once nothing draws it (`opencode.d.ts:10700-10701`).
    expect(images.created).toHaveLength(3);
    expect(images.order.slice(-2)).toEqual(["FromSvg", "Release"]);
    expect(images.released).toHaveLength(1);

    view.dispose();
    expect(images.released).toHaveLength(3);
    // Disposing twice is what a view's `dispose` and its owner's both do.
    view.dispose();
    expect(images.released).toHaveLength(3);
  });

  it("frees both figures when the payload moves, and only after the new ones exist", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const first = model.legend[0]!;

    view.hover(first.seriesKey);
    view.render(model);
    view.render(modelOf(snapshotOf({ buckets: BOUNDARIES.slice(0, 3) })));

    // Two decodes for the new payload, then the two old figures go.
    expect(images.created).toHaveLength(4);
    expect(images.order.slice(-4)).toEqual(["FromSvg", "FromSvg", "Release", "Release"]);
    view.dispose();
  });

  it("retries a figure the image cache refused instead of caching the refusal", () => {
    const images = fakeImages(1);
    const { view } = viewFor(images);
    const model = modelOf();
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

  it("draws the caption under the plot, and the empty sentence instead of one", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const boundaries: AnalyticsBucketBoundary[] = Array.from({ length: 41 }, (_, index) => ({
      startMs: FIRST_MS + index * HOUR_MS,
      endMs: FIRST_MS + (index + 1) * HOUR_MS,
    }));
    const series = SERIES.map(
      (entry): AnalyticsSeries => ({
        ...entry,
        buckets: boundaries.map((_boundary, index) =>
          costed({ cacheRead: 1_000 + index }, 0.000002),
        ),
      }),
    );
    const long = modelOf(snapshotOf({ buckets: boundaries, series }));
    expect(long.caption).toBeDefined();
    expect(texts(view.render(long))).toContain(long.caption);
    expect(images.created).toHaveLength(1);

    const empty = modelsRanking.buildModelsRankingChartModel({
      snapshot: undefined,
      zone: UTC,
      palette: PALETTE,
    });
    const tree = view.render(empty);
    expect(texts(tree)).toContain("No activity in this range.");
    // No plot at all: no surface to decode, no columns to tab through, and the
    // figure the previous payload held is freed.
    expect(allOf(tree, "surface")).toHaveLength(0);
    expect(hitColumns(tree)).toHaveLength(0);
    expect(images.created).toHaveLength(1);
    expect(images.released).toHaveLength(1);
    view.dispose();
  });

  it("places the page's Provider|Model switch beside the heading, through the actions slot", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const control = hostUi.segmented({ items: [] });
    const tree = view.render(model, { actions: [control] });

    // 1.4.0 put the switch in the chart's own actions slot
    // (`74e8fcfd:src/ui/views/models.tsx:139-160`), so the control travels with the
    // frame rather than beside it.
    const head = allOf(tree, "row").find(
      (rendered) =>
        (rendered.args[1] as { key?: string } | undefined)?.key === "models-ranking-head",
    );
    expect(head).toBeDefined();
    expect(allOf(head, "segmented")).toHaveLength(1);
    expect(texts(head)).toContain(model.title);
    view.dispose();
  });
});
