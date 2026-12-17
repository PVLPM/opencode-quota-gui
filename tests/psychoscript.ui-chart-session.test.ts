/**
 * The session chart: model, parity and render, without a DOM.
 *
 * The four series, the ticks, the label stride, the compaction positions and the
 * cache rates all come from `buildSessionChartGeometry`, so the test recomputes
 * every track cell's share from that module and compares. The marker row, the
 * tooltip lines and the two gap figures come from the shared session helpers
 * (`stepTimings`, `sessionGapMetrics`, `modelTransitions`), which the fixture
 * drives through real step times rather than stubbed numbers.
 *
 * The render is checked through the fake `@opencode/ui`: one tooltip per step on
 * the primary track, sized boxes per cell, marker boxes at their own step, and
 * the legend naming each series and each marker kind that occurs.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  SessionNode,
  SessionSnapshot,
  StepPoint,
  TokenStack,
} from "../src/contracts/dashboard.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { formatExactCount } from "../src/shared/number-format.js";
import { buildSessionChartGeometry, DEFAULT_SESSION_SIZE } from "../src/ui/chart-geometry.js";
import { formatTokenCount } from "../src/ui/format.js";
import { SESSION_GAP_LABELS } from "../src/ui/session-gaps.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* Fixtures ------------------------------------------------------------------ */

const MINUTE_MS = 60_000;
const T0 = Date.UTC(2026, 11, 3, 9, 0, 0);
const UTC: ZoneOffset = () => 0;
const ROOT = "ses_root";
const CHILD = "ses_child";

function tokens(fields: Partial<TokenStack>): TokenStack {
  return {
    input: fields.input ?? 0,
    cacheRead: fields.cacheRead ?? 0,
    cacheWrite: fields.cacheWrite ?? 0,
    output: fields.output ?? 0,
    reasoning: fields.reasoning ?? 0,
  };
}

function sumTokens(list: readonly TokenStack[]): { total: number } & TokenStack {
  return list.reduce(
    (sum, entry) => ({
      total:
        sum.total +
        entry.input +
        entry.cacheRead +
        entry.cacheWrite +
        entry.output +
        entry.reasoning,
      input: sum.input + entry.input,
      cacheRead: sum.cacheRead + entry.cacheRead,
      cacheWrite: sum.cacheWrite + entry.cacheWrite,
      output: sum.output + entry.output,
      reasoning: sum.reasoning + entry.reasoning,
    }),
    { total: 0, ...tokens({}) },
  );
}

/** One completed assistant message, ten minutes apart, alternating models. */
function stepOf(sessionId: string, index: number, fields: Partial<StepPoint> = {}): StepPoint {
  const createdAtMs = T0 + index * 10 * MINUTE_MS;
  return {
    sessionId,
    messageId: `${sessionId}-msg-${index}`,
    atMs: createdAtMs + 4 * MINUTE_MS,
    createdAtMs,
    branch: 0,
    stack: tokens({ cacheRead: 3_000 + index * 250, input: 400, output: 900 }),
    contextTokens: 3_400 + index * 250,
    totalTokens: 4_300 + index * 250,
    model:
      index >= 2
        ? { providerId: "anthropic", modelId: "claude-opus-4" }
        : { providerId: "openai", modelId: "gpt-5-codex" },
    ...fields,
  };
}

const ROOT_STEPS: StepPoint[] = [
  stepOf(ROOT, 0, { inputMarker: true }),
  stepOf(ROOT, 1),
  stepOf(ROOT, 2),
  stepOf(ROOT, 3),
  stepOf(ROOT, 4, { cacheReadUnknown: true, stack: tokens({ input: 500, output: 700 }) }),
];
const CHILD_STEPS: StepPoint[] = [stepOf(CHILD, 5), stepOf(CHILD, 6)];
const ALL_STEPS = [...ROOT_STEPS, ...CHILD_STEPS];

const ROOT_OWN = sumTokens(ROOT_STEPS.map((step) => step.stack));
const ALL_TOKENS = sumTokens(ALL_STEPS.map((step) => step.stack));
/** The chart's own accounting: geometry sums each step's `totalTokens`. */
const ROOT_TOTAL = ROOT_STEPS.reduce((sum, step) => sum + step.totalTokens, 0);
const ALL_TOTAL = ALL_STEPS.reduce((sum, step) => sum + step.totalTokens, 0);

function nodeOf(sessionId: string, parentId?: string): SessionNode {
  return {
    sessionId,
    ...(parentId === undefined ? {} : { parentId }),
    title: sessionId === ROOT ? "Plan the atlas" : "Review the atlas",
    depth: parentId === undefined ? 0 : 1,
    childIds: parentId === undefined ? [CHILD] : [],
    ownTokens: { ...ROOT_OWN, apiEquivalentCostUsd: null, unpricedTokens: 0, unknownTokens: 0 },
    subtreeTokens: {
      ...ALL_TOKENS,
      apiEquivalentCostUsd: null,
      unpricedTokens: 0,
      unknownTokens: 0,
    },
    stepCount: sessionId === ROOT ? ROOT_STEPS.length : CHILD_STEPS.length,
    subtreeNodeCount: 1,
    latestActivityAtMs: T0 + 70 * MINUTE_MS,
    models: [],
  };
}

function snapshotOf(fields: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    focusSessionId: ROOT,
    timeZone: "UTC",
    projectId: "prj_atlas",
    projectName: "atlas",
    breadcrumbs: [{ sessionId: ROOT, title: "Plan the atlas", isFocus: true }],
    nodes: [nodeOf(ROOT), nodeOf(CHILD, ROOT)],
    steps: ALL_STEPS,
    compactionMarkers: [
      // After the first message completes, before the third one starts.
      { sessionId: ROOT, atMs: T0 + 15 * MINUTE_MS, messageId: "ses_root-msg-2" },
    ],
    ownSummary: {
      ...ROOT_OWN,
      total: ROOT_TOTAL,
      apiEquivalentCostUsd: null,
      unpricedTokens: 0,
      unknownTokens: 0,
      stepCount: ROOT_STEPS.length,
    },
    treeTotals: {
      ...ALL_TOKENS,
      total: ALL_TOTAL,
      apiEquivalentCostUsd: null,
      unpricedTokens: 0,
      unknownTokens: 0,
    },
    stepSemantics: "One step per completed assistant message.",
    ...fields,
  };
}

/* The harness --------------------------------------------------------------- */

const HOST_LIBRARY = "@opencode/ui";

let restoreHostLibrary: () => void;
let buildSessionChartModel: typeof import("../src/psychoscript/ui/charts/session-chart.js").buildSessionChartModel;
let renderSessionChart: typeof import("../src/psychoscript/ui/charts/session-chart.js").renderSessionChart;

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
  ({ buildSessionChartModel, renderSessionChart } = await import(
    "../src/psychoscript/ui/charts/session-chart.js"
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

describe("the session chart's model", () => {
  it("draws each series from the shared geometry, on its own axis", () => {
    const snapshot = snapshotOf();
    const model = buildSessionChartModel({ snapshot, zone: UTC });
    const geometry = buildSessionChartGeometry(snapshot, DEFAULT_SESSION_SIZE);

    expect(model.tracks.map((track) => track.key)).toEqual(["context", "own", "tree", "rate"]);
    expect(model.steps).toHaveLength(ROOT_STEPS.length);

    const context = model.tracks[0]!;
    expect(context.scaleText).toBe(formatTokenCount(geometry.context.scaleMax));
    for (const [index, cell] of context.cells.entries()) {
      const share = (geometry.contextValues[index]! / geometry.context.scaleMax) * 100;
      expect(cell.heightPct ?? 0).toBe(Math.round(share * 10) / 10);
    }

    // Both cumulative series share one right axis: the tree's scale.
    const own = model.tracks[1]!;
    const tree = model.tracks[2]!;
    expect(own.scaleText).toBe(formatTokenCount(geometry.tree.scaleMax));
    expect(tree.scaleText).toBe(own.scaleText);
    for (const [index, cell] of own.cells.entries()) {
      const share = (geometry.ownCumulativeValues[index]! / geometry.tree.scaleMax) * 100;
      expect(cell.heightPct ?? 0).toBe(Math.round(share * 10) / 10);
    }
    for (const [index, cell] of tree.cells.entries()) {
      const share = (geometry.treeCumulativeValues[index]! / geometry.tree.scaleMax) * 100;
      expect(cell.heightPct ?? 0).toBe(Math.round(share * 10) / 10);
    }

    // The rate keeps its fixed 0–100% scale, and an unknown rate is a gap.
    const rate = model.tracks[3]!;
    expect(rate.scaleText).toBe("100%");
    expect(rate.cells.map((cell) => cell.heightPct ?? null)).toEqual(
      geometry.cache.rates.map((value) =>
        value === null ? null : Math.round(Math.min(100, Math.max(0, value)) * 10) / 10,
      ),
    );
    expect(rate.cells.at(-1)?.heightPct).toBeUndefined();
  });

  it("names the series for the chart's own variant", () => {
    const main = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const focus = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC, variant: "focus" });

    expect(main.tracks[0]?.label).toBe("Context · Main session");
    expect(main.tracks[3]?.label).toBe("Cache Rate · Main session");
    // A focus chart is one session, so it never carries the tree series.
    expect(focus.tracks.map((track) => track.key)).toEqual(["context", "own", "rate"]);
    expect(focus.tracks[0]?.label).toBe("Context");
    expect(focus.steps).toHaveLength(ROOT_STEPS.length);
  });

  it("carries the summary v1.4.0 printed, gaps included", () => {
    const main = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const focus = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC, variant: "focus" });

    expect(main.figures.map((figure) => figure.label)).toEqual([
      "Tree total tokens",
      "This session · own tokens",
      SESSION_GAP_LABELS.longestIdleGap,
      SESSION_GAP_LABELS.longestHighReuseGap,
    ]);
    expect(main.figures[0]?.value).toBe(formatExactCount(ALL_TOTAL));
    expect(main.figures[1]?.value).toBe(formatExactCount(ROOT_TOTAL));
    expect(focus.figures.map((figure) => figure.label)).toEqual([
      "Total tokens · this session",
      SESSION_GAP_LABELS.longestIdleGap,
      SESSION_GAP_LABELS.longestHighReuseGap,
    ]);
    // Six minutes of idle between two messages: created after the previous one
    // completed (four minutes in).
    expect(main.figures[2]?.value).toBe("6m 00s");
    expect(main.figures[2]?.title).toContain(SESSION_GAP_LABELS.gapBasis);
    // A cache reuse note rides under the figure when the gap has a next message.
    expect(main.figures[2]?.note).toContain("Cache reuse");
  });

  it("reports the aside's counts, own and tree steps apart", () => {
    const main = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const focus = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC, variant: "focus" });

    expect(main.totals).toEqual([
      { key: "steps-own", label: "Steps (own)", value: formatExactCount(ROOT_STEPS.length) },
      { key: "steps-tree", label: "Steps (tree)", value: formatExactCount(ALL_STEPS.length) },
      { key: "compactions", label: "Compactions (focus session)", value: "1" },
    ]);
    expect(focus.totals.map((entry) => entry.label)).toEqual(["Steps", "Compactions"]);
  });

  it("places the compaction, the model change and the prompt marker at their steps", () => {
    const model = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });

    const marks = model.markers.map((cell) => cell.marks.map((mark) => mark.key));
    expect(marks[0]).toEqual(["mark-0-input"]);
    // The marker opens the first step at or after it: step 2 starts at 09:20.
    expect(marks[2]).toContain("mark-2-compaction");
    expect(marks[2]).toContain("mark-2-model");
    // The model switches from openai to anthropic at that step.
    const modelMark = model.markers[2]!.marks.find((mark) => mark.key === "mark-2-model")!;
    expect(modelMark.label).toBe(
      "Model changed from openai/gpt-5-codex to anthropic/claude-opus-4",
    );
    expect(model.legend.map((entry) => entry.label)).toEqual(
      expect.arrayContaining(["Compaction", "Model change", "User prompt"]),
    );
  });

  it("carries every series into the step's tooltip", () => {
    const model = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const first = model.steps[0]!;
    const last = model.steps.at(-1)!;

    expect(first.head.label).toBe("Step 1");
    expect(first.head.value).toBe("03/12/2026, 09:04:00");
    expect(first.details.map((detail) => detail.label)).toEqual([
      "Context · Main session",
      "Cumulative · Main session",
      "Cumulative · Session tree",
      "Cache Rate · Main session",
      "Cache read",
      "Input",
      "Created",
      "Completed",
      "Duration",
    ]);
    // The switch is named at the step it happens on, not at every step.
    expect(model.steps[2]!.details.map((detail) => detail.label)).toContain("Model changed");
    // The unknown cache counter is a gap, never a measured 0.
    expect(last.details.map((detail) => detail.label)).not.toContain("Cache read");
    expect(last.details.find((detail) => detail.label === "Cache Rate · Main session")?.value).toBe(
      SESSION_GAP_LABELS.unavailable,
    );
    expect(first.ariaLabel).toContain("Step 1");
    expect(first.ariaLabel).toContain("Cumulative · Main session");
  });

  it("always labels its final step, so it needs no axis caption", () => {
    // The step stride keeps both real endpoints (`src/ui/chart-geometry.ts:214`),
    // which is why v1.4.0's range caption could never fire for a step axis.
    const steps = Array.from({ length: 40 }, (_, index) => stepOf(ROOT, index));
    const snapshot = snapshotOf({ steps, nodes: [nodeOf(ROOT)], compactionMarkers: [] });
    const geometry = buildSessionChartGeometry(snapshot, DEFAULT_SESSION_SIZE);
    const model = buildSessionChartModel({ snapshot, zone: UTC });

    expect(geometry.labelIndexes).toContain(steps.length - 1);
    expect(model.steps.at(-1)?.label).toBe(String(steps.length));
    // Every tenth step (and the first) carries a tick; the rest are blank cells.
    expect(model.steps.filter((step) => step.label.length > 0).length).toBe(
      geometry.labelIndexes.length,
    );
  });

  it("says so when the session has no completed step", () => {
    const model = buildSessionChartModel({
      snapshot: snapshotOf({ steps: [], compactionMarkers: [] }),
      zone: UTC,
    });

    expect(model.steps).toEqual([]);
    expect(model.tracks.every((track) => track.cells.length === 0)).toBe(true);
    expect(model.empty).toBe("No completed steps in the main session yet.");
    expect(
      buildSessionChartModel({
        snapshot: snapshotOf({ steps: [], compactionMarkers: [] }),
        zone: UTC,
        variant: "focus",
      }).empty,
    ).toBe("No completed steps in the session yet.");
  });

  it("notes descendant traffic that the tree track cannot reach", () => {
    // Descendant steps land after the last root step, so the tree track ends
    // before they are counted; the note names exactly the traffic it misses.
    const trailing = stepOf(CHILD, 9);
    const steps = [...ALL_STEPS, trailing];
    const treeTotal = ALL_TOTAL + trailing.totalTokens;
    const snapshot = snapshotOf({
      steps,
      treeTotals: { ...snapshotOf().treeTotals, total: treeTotal },
    });
    const model = buildSessionChartModel({ snapshot, zone: UTC });
    const missed = [...CHILD_STEPS, trailing].reduce((sum, step) => sum + step.totalTokens, 0);

    expect(model.note).toContain(formatExactCount(missed));
    expect(model.note).toContain("Session tree track ends there");
    // A session with no descendants has nothing trailing the tree track, so
    // there is nothing to explain.
    expect(
      buildSessionChartModel({
        snapshot: snapshotOf({ steps: ROOT_STEPS, nodes: [nodeOf(ROOT)], compactionMarkers: [] }),
        zone: UTC,
      }).note,
    ).toBeUndefined();
  });
});

/* Render -------------------------------------------------------------------- */

describe("the session chart's render", () => {
  it("draws one track per series, each cell a sized box", () => {
    const model = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const tree = renderSessionChart(model);

    expect(textsOf(tree)).toContain(model.title);
    for (const track of model.tracks) {
      expect(textsOf(tree)).toContain(track.label);
      expect(textsOf(tree)).toContain(track.scaleText);
      for (const cell of track.cells) {
        if (cell.heightPct === undefined) continue;
        const bar = nodesOf(tree, "box").find((node) => propsOf(node).key === `${cell.key}-bar`);
        expect(bar, cell.key).toBeDefined();
        expect(propsOf(bar!).h).toBe(`${cell.heightPct}%`);
        expect(propsOf(bar!).fill).toBe(cell.fill);
      }
    }
  });

  it("opens one tooltip per step on the primary series", () => {
    const model = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const tree = renderSessionChart(model);
    const tooltips = nodesOf(tree, "tooltip");

    expect(tooltips).toHaveLength(model.steps.length);
    expect(propsOf(tooltips[0]!).key).toBe(`tip-step-0-own`);
    const children = tooltips[0]!.args[1] as unknown[];
    const trigger = children[0] as FakeNode;
    expect(propsOf(trigger).role).toBe("img");
    expect(propsOf(trigger).label).toBe(model.tracks[1]!.cells[0]!.label);
    const bodyTexts = textsOf(children[1]);
    expect(bodyTexts).toContain("Step 1");
    expect(bodyTexts).toContain("Cache read");
  });

  it("marks the steps that carry a compaction, a switch or a prompt", () => {
    const model = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const tree = renderSessionChart(model);
    const marks = nodesOf(tree, "box").filter((node) =>
      String(propsOf(node).key ?? "").startsWith("mark-"),
    );

    expect(marks).toHaveLength(model.markers.reduce((count, cell) => count + cell.marks.length, 0));
    const labels = marks.map((node) => propsOf(node).label);
    expect(labels).toContain("User prompt");
    expect(labels.some((label) => String(label).startsWith("Compaction at"))).toBe(true);
  });

  it("prints the step axis, the aside's counts and the gap figures", () => {
    const model = buildSessionChartModel({ snapshot: snapshotOf(), zone: UTC });
    const tree = renderSessionChart(model);
    const texts = textsOf(tree);

    for (const step of model.steps) if (step.label.length > 0) expect(texts).toContain(step.label);
    for (const entry of model.totals) {
      expect(texts).toContain(entry.label);
      expect(texts).toContain(entry.value);
    }
    for (const figure of model.figures) expect(texts).toContain(figure.label);
    expect(texts).toContain(SESSION_GAP_LABELS.longestIdleGap);
  });

  it("draws the empty sentence instead of tracks when there is no step", () => {
    const tree = renderSessionChart(
      buildSessionChartModel({
        snapshot: snapshotOf({ steps: [], compactionMarkers: [] }),
        zone: UTC,
      }),
    );

    expect(textsOf(tree)).toContain("No completed steps in the main session yet.");
    expect(nodesOf(tree, "tooltip")).toHaveLength(0);
  });
});
