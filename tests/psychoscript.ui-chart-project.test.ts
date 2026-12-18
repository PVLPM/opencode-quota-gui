/**
 * The project page's chart: model, parity and render, without a DOM.
 *
 * v1.4.0's Project page was the Analytics chart plus a page head, so the test
 * pins two things: that the chart really is the Analytics builder's answer over
 * that project's own usage (with the session count appended to its figures), and
 * that the head shows the shared worktree only when every root agrees — the
 * 1.4.0 rule at `74e8fcfd:src/ui/views/project.tsx:36-44`.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  Bucket,
  CostedTokens,
  ProjectRootRow,
  ProjectSnapshot,
  TokenStack,
  Usage,
} from "../src/contracts/dashboard.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { formatExactCount } from "../src/shared/number-format.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* Fixtures ------------------------------------------------------------------ */

const HOUR_MS = 3_600_000;
const FIRST_MS = Date.UTC(2026, 11, 3, 9, 0, 0);
const IST: ZoneOffset = () => 19_800;

function stack(fields: Partial<TokenStack>): TokenStack {
  return {
    input: fields.input ?? 0,
    cacheRead: fields.cacheRead ?? 0,
    cacheWrite: fields.cacheWrite ?? 0,
    output: fields.output ?? 0,
    reasoning: fields.reasoning ?? 0,
  };
}

function costed(fields: Partial<TokenStack>): CostedTokens {
  const tokens = stack(fields);
  const total =
    tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output + tokens.reasoning;
  return {
    ...tokens,
    total,
    apiEquivalentCostUsd: total * 0.0000025,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

const BUCKETS: Bucket[] = Array.from({ length: 4 }, (_, index) => ({
  startMs: FIRST_MS + index * HOUR_MS,
  endMs: FIRST_MS + (index + 1) * HOUR_MS,
  tokens: costed({ cacheRead: 20_000 + index * 2_000, input: 2_000, output: 6_000 }),
}));

const USAGE: Usage = {
  range: "7d",
  window: { sinceMs: FIRST_MS, untilMs: FIRST_MS + 4 * HOUR_MS },
  bucketUnit: "hour",
  timeZone: "Asia/Kolkata",
  buckets: BUCKETS,
  totals: costed({ cacheRead: 92_000, input: 8_000, output: 24_000 }),
  stepCount: 18,
  sessionCount: 3,
  stale: false,
};

/** The inks the figure is drawn with, resolved for a theme. */
const PALETTE: Parameters<typeof buildUsageStackedChartModel>[0]["palette"] = {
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

function root(sessionId: string, title: string, worktreeLabel?: string): ProjectRootRow {
  return {
    sessionId,
    title,
    ...(worktreeLabel === undefined ? {} : { worktreeLabel }),
    tokens: costed({ cacheRead: 30_000, input: 3_000, output: 9_000 }),
    latestActivityAtMs: FIRST_MS + HOUR_MS,
  };
}

function snapshotOf(roots: ProjectRootRow[]): ProjectSnapshot {
  return {
    projectId: "prj_atlas",
    name: "atlas",
    range: "7d",
    window: { sinceMs: FIRST_MS, untilMs: FIRST_MS + 4 * HOUR_MS },
    roots,
    totals: { ...costed({ cacheRead: 92_000, input: 8_000, output: 24_000 }), sessionCount: 3 },
    usage: USAGE,
    stale: false,
  };
}

/* The harness --------------------------------------------------------------- */

/** `ui.surface`: the props whole, so the figure can be read back. */
function surface(props: Record<string, unknown>): { kind: string; args: unknown[] } {
  return { kind: "surface", args: [props] };
}

const HOST_LIBRARY = { ...hostUi, surface };

let restoreHostLibrary: () => void;
let buildProjectChartModel: typeof import("../src/psychoscript/ui/charts/project-chart.js").buildProjectChartModel;
let renderProjectChart: typeof import("../src/psychoscript/ui/charts/project-chart.js").renderProjectChart;
let buildUsageStackedChartModel: typeof import("../src/psychoscript/ui/charts/usage-stacked-chart.js").buildUsageStackedChartModel;
/**
 * The view factory, typed the way its caller sees it.
 *
 * A `typeof import(...)` of the view module itself would be a type import of a
 * module that requires `@opencode/ui` when it loads, and the host library is only
 * replaced inside `beforeAll` — so the type comes from the one function that takes
 * a view instead.
 */
let createUsageStackedChartView: (options: {
  images: ImagesService;
  fire: () => void;
}) => Parameters<typeof renderProjectChart>[1];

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
  ({ buildProjectChartModel, renderProjectChart } = await import(
    "../src/psychoscript/ui/charts/project-chart.js"
  ));
  ({ buildUsageStackedChartModel } = await import(
    "../src/psychoscript/ui/charts/usage-stacked-chart.js"
  ));
  ({ createUsageStackedChartView } = await import(
    "../src/psychoscript/ui/charts/usage-stacked-chart-view.js"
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

/* Model --------------------------------------------------------------------- */

describe("the project chart's model", () => {
  it("draws the Analytics chart over the project's own usage", () => {
    const snapshot = snapshotOf([root("ses_1", "Plan the atlas", "atlas")]);
    const model = buildProjectChartModel({ snapshot, zone: IST, palette: PALETTE });
    const analytics = buildUsageStackedChartModel({
      usage: snapshot.usage,
      zone: IST,
      palette: PALETTE,
    });

    // The same figure, bar for bar: the page adds a head and one figure, not a plot.
    expect(model.chart.geometry.bars).toEqual(analytics.geometry.bars);
    expect(model.chart.geometry.ticks).toEqual(analytics.geometry.ticks);
    expect(model.chart.geometry.labelIndexes).toEqual(analytics.geometry.labelIndexes);
    expect(model.chart.geometry.slot).toBe(analytics.geometry.slot);
    expect(model.chart.geometry.barWidth).toBe(analytics.geometry.barWidth);
    expect(model.chart.readings).toEqual(analytics.readings);
    expect(model.chart.legend).toEqual(analytics.legend);
    expect(model.chart.title).toBe(analytics.title);
    expect(model.chart.key).toBe("project-chart-usage");
  });

  it("adds the project's session count after the two shared figures", () => {
    const snapshot = snapshotOf([root("ses_1", "Plan the atlas")]);
    const model = buildProjectChartModel({ snapshot, zone: IST, palette: PALETTE });

    expect(model.chart.figures.map((figure) => figure.label)).toEqual([
      "Total tokens",
      "API-equivalent estimate",
      "Sessions",
    ]);
    expect(model.chart.figures[2]?.value).toBe(formatExactCount(snapshot.totals.sessionCount));
    expect(model.chart.figures[0]?.emphasis).toBe("primary");
    // The project's own sentence for a range with nothing in it.
    expect(
      buildProjectChartModel({
        snapshot: { ...snapshot, usage: { ...USAGE, buckets: [] } },
        zone: IST,
        palette: PALETTE,
      }).chart.empty,
    ).toBe("No activity in this range.");
  });

  it("shows the worktree only when every root agrees on it", () => {
    const shared = buildProjectChartModel({
      snapshot: snapshotOf([root("ses_1", "One", "atlas"), root("ses_2", "Two", "atlas")]),
      zone: IST,
      palette: PALETTE,
    });
    expect(shared.worktree).toBe("atlas");

    const split = buildProjectChartModel({
      snapshot: snapshotOf([root("ses_1", "One", "atlas"), root("ses_2", "Two", "atlas-old")]),
      zone: IST,
      palette: PALETTE,
    });
    expect(split.worktree).toBeUndefined();

    // A root with no worktree label does not claim one either.
    const absent = buildProjectChartModel({
      snapshot: snapshotOf([root("ses_1", "One"), root("ses_2", "Two")]),
      zone: IST,
      palette: PALETTE,
    });
    expect(absent.worktree).toBeUndefined();

    // One labelled root among unlabelled ones: the labelled one is shared.
    const partial = buildProjectChartModel({
      snapshot: snapshotOf([root("ses_1", "One", "atlas"), root("ses_2", "Two")]),
      zone: IST,
      palette: PALETTE,
    });
    expect(partial.worktree).toBe("atlas");
  });

  it("keeps the project's identity for the panel's own navigation", () => {
    const model = buildProjectChartModel({
      snapshot: snapshotOf([root("ses_1", "One")]),
      zone: IST,
      palette: PALETTE,
    });

    expect(model.projectId).toBe("prj_atlas");
    expect(model.name).toBe("atlas");
    expect(model.key).toBe("project-chart");
  });
});

/* Render -------------------------------------------------------------------- */

/** A view over a fake image cache: the render's only way to draw a figure. */
function viewFor(): Parameters<typeof renderProjectChart>[1] {
  let next = 0;
  return createUsageStackedChartView({
    images: {
      FromSvg: () => {
        next += 1;
        return { id: next };
      },
      Release: () => undefined,
    } as unknown as ImagesService,
    fire: () => undefined,
  });
}

describe("the project chart's render", () => {
  it("draws the project's head above the Analytics plot", () => {
    const snapshot = snapshotOf([root("ses_1", "One", "atlas")]);
    const model = buildProjectChartModel({ snapshot, zone: IST, palette: PALETTE });
    const tree = renderProjectChart(model, viewFor());
    const texts = textsOf(tree);

    expect(texts).toContain("atlas");
    expect(texts).toContain("Worktree");
    expect(texts).toContain("Total tokens");
    expect(texts).toContain(formatExactCount(snapshot.totals.sessionCount));
    expect(texts).toContain(model.chart.title);
    // The plot, its legend and one tooltip over the figure are the Analytics
    // chart's: one image, and one focusable column per bucket.
    expect(nodesOf(tree, "surface")).toHaveLength(1);
    expect(nodesOf(tree, "tooltip")).toHaveLength(1);
    for (const entry of model.chart.legend) expect(texts).toContain(entry.label);
  });

  it("draws no worktree word when the roots disagree", () => {
    const model = buildProjectChartModel({
      snapshot: snapshotOf([root("ses_1", "One", "atlas"), root("ses_2", "Two", "old")]),
      zone: IST,
      palette: PALETTE,
    });
    const texts = textsOf(renderProjectChart(model, viewFor()));

    expect(texts).toContain("atlas");
    expect(texts).not.toContain("Worktree");
    expect(texts).not.toContain("old");
  });
});
