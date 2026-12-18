/**
 * The session chart: the figure, the slots over it and the step's own reading.
 *
 * Four things are pinned here. First, parity: every line, point, tick and mark is
 * drawn from the same pure geometry v1.4.0 drew from (`buildSessionChartGeometry`),
 * so each element is compared against that module's own values, and the whole
 * document is compared against a golden string for a fixture small enough to read.
 * Second, the inks and the shapes: v1.4.0 put both axes, their ticks, the axis
 * titles and the step numbers *inside* its `<svg>`, plus a dashed rule for a
 * compaction, a diamond for a model change, a hollow square for an effort change and
 * a filled one for a prompt — so they are inside the document here too, and the
 * legend names each of those kinds with the same glyph.
 * Third, the surface: the host draws no lines, so the figure is one image with a
 * transparent slot per step, each carrying v1.4.0's own whole-step `aria-valuetext`,
 * and one tooltip whose rows are that step's exact figures, including the model the
 * step ran on once the session used more than one.
 * Fourth, the keyboard: the plot is one tab stop -- not one per step -- and the six
 * keys 1.4.0's slider answered walk the same steps from it, never re-decoding the
 * figure.
 *
 * The zone is the payload's own (`ZoneOffset`, no `Intl`): the timestamps in the
 * reading and the compaction note are dated in it, and no tick in the figure is
 * dated at all, which is why the zone is not part of a rebuild's key.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  ClaudeAgentAliasPricingProvenance,
  SessionNode,
  SessionSnapshot,
  StepPoint,
  TokenStack,
} from "../src/contracts/dashboard.js";
import type {
  SessionChartInput,
  SessionChartModel,
  SessionChartPalette,
} from "../src/psychoscript/ui/charts/session-chart.js";
import type { ZoneOffset } from "../src/shared/date-format.js";
import { formatExactCount } from "../src/shared/number-format.js";
import { buildSessionChartGeometry, DEFAULT_SESSION_SIZE } from "../src/ui/chart-geometry.js";
import { formatPercentExact, formatTokenCount } from "../src/ui/format.js";
import { SESSION_GAP_LABELS } from "../src/ui/session-gaps.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* Fixtures ------------------------------------------------------------------ */

const MINUTE_MS = 60_000;
const T0 = Date.UTC(2026, 11, 3, 9, 0, 0);
const UTC: ZoneOffset = () => 0;
/** +05:30: a zone whose evening is another day, so a timestamp would move. */
const IST: ZoneOffset = () => 19_800;
const ROOT = "ses_root";
const CHILD = "ses_child";

/**
 * The inks the figure draws with, resolved for a theme.
 *
 * 1.4.0 carried them as CSS variables (`src/ui/styles.css:54-57`); an SVG cannot
 * read the window's theme, so the caller resolves the app's tokens and hands the
 * `#RRGGBBAA` answers over.
 */
const PALETTE: SessionChartPalette = {
  context: "#51a2ffff",
  own: "#00d5beff",
  tree: "#ff8904ff",
  rate: "#ffb900ff",
  grid: "#ffffff14",
  axisText: "#969696ff",
  markerText: "#d4d4d4ff",
  surface: "#1e1e1eff",
};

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

/** The chart's own input, as the panel's data builds it. */
function inputOf(
  snapshot: SessionSnapshot = snapshotOf(),
  extra: Partial<SessionChartInput> = {},
): SessionChartInput {
  return { snapshot, zone: UTC, palette: PALETTE, ...extra };
}

function modelOf(
  snapshot: SessionSnapshot = snapshotOf(),
  extra: Partial<SessionChartInput> = {},
): SessionChartModel {
  return chart.buildSessionChartModel(inputOf(snapshot, extra));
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
let chart: typeof import("../src/psychoscript/ui/charts/session-chart.js");
let viewModule: typeof import("../src/psychoscript/ui/charts/session-chart-view.js");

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
  chart = await import("../src/psychoscript/ui/charts/session-chart.js");
  viewModule = await import("../src/psychoscript/ui/charts/session-chart-view.js");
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

/** The hit slots: the transparent boxes over the plot, one per step. */
function hitSlots(node: unknown): RenderedNode[] {
  return allOf(node, "box").filter((rendered) => propsOf(rendered).fill === "#00000000");
}

/**
 * Every element of one part, as the attributes the document spells
 *
 * `<line data-part="grid" x1="52" …/>` reads back as `{ "data-part": "grid", x1: "52" }`,
 * so a test compares a coordinate, an ink or a dash pattern by name.
 */
function attributesOf(part: string, svg: string): Record<string, string>[] {
  const found = new RegExp(`<[a-z]+ data-part="${part}"([^>]*)/?>`, "gu");
  const rows: Record<string, string>[] = [];
  for (const match of svg.matchAll(found)) {
    const attributes: Record<string, string> = { "data-part": part };
    for (const pair of (match[1] ?? "").matchAll(/([a-z0-9-]+)="([^"]*)"/gu)) {
      attributes[pair[1] as string] = pair[2] as string;
    }
    rows.push(attributes);
  }
  return rows;
}

/** The elements of one part that belong to one series or one kind. */
function marked(
  part: string,
  attribute: "data-series" | "data-kind" | "data-axis",
  key: string,
  svg: string,
): Record<string, string>[] {
  return attributesOf(part, svg).filter((row) => row[attribute] === key);
}

interface FakeImages {
  readonly created: string[];
  readonly released: unknown[];
  readonly service: ImagesService;
}

function fakeImages(refusals = 0): FakeImages {
  let left = refusals;
  let next = 0;
  const created: string[] = [];
  const released: unknown[] = [];
  const service = {
    FromSvg(svg: string): unknown {
      created.push(svg);
      if (left > 0) {
        left -= 1;
        return null;
      }
      next += 1;
      return { id: next };
    },
    Release(image: unknown): void {
      released.push(image);
    },
  };
  return { created, released, service: service as unknown as ImagesService };
}

function viewFor(images: FakeImages): {
  view: import("../src/psychoscript/ui/charts/session-chart-view.js").SessionChartView;
  fires: number[];
} {
  const fires: number[] = [];
  const view = viewModule.createSessionChartView({
    images: images.service,
    fire: () => {
      fires.push(fires.length);
    },
  });
  return { view, fires };
}

/** The frame that owns the surface: the figure's own box, and the keys it takes. */
function plotFrame(node: unknown): RenderedNode {
  const drawn = allOf(node, "frame").find((rendered) =>
    childrenOf(rendered).some((child) => (child as RenderedNode | null)?.kind === "surface"),
  );
  expect(drawn).toBeDefined();
  return drawn as RenderedNode;
}

/** One key press on the plot's frame, as the host reports it. */
function press(frame: RenderedNode, keyName: string): void {
  const onKey = propsOf(frame).onKey as ((event: { keyName?: string }) => void) | undefined;
  expect(onKey, "the frame declares no onKey").toBeTypeOf("function");
  onKey?.({ keyName });
}

/** One pointer arrival or departure on a node's handler. */
function hover(node: RenderedNode, entered: boolean): void {
  const onHover = propsOf(node).onHover as ((event: { entered?: boolean }) => void) | undefined;
  expect(onHover, "the node declares no onHover").toBeTypeOf("function");
  onHover?.({ entered });
}

/* Model parity -------------------------------------------------------------- */

describe("the session chart's model", () => {
  it("uses the shared geometry v1.4.0 placed every point from", () => {
    const snapshot = snapshotOf();
    const model = modelOf(snapshot);
    const geometry = buildSessionChartGeometry(snapshot, DEFAULT_SESSION_SIZE);

    // The geometry is 1.4.0's own module: nothing here recomputes a placement.
    expect(model.geometry.stepCount).toBe(geometry.stepCount);
    expect(model.geometry.hasDescendants).toBe(true);
    expect(model.geometry.context.linePath).toBe(geometry.context.linePath);
    expect(model.geometry.context.areaPath).toBe(geometry.context.areaPath);
    expect(model.geometry.own.linePath).toBe(geometry.own.linePath);
    expect(model.geometry.tree.linePath).toBe(geometry.tree.linePath);
    expect(model.geometry.cache.rates).toEqual(geometry.cache.rates);
    expect(model.geometry.cache.paths).toEqual(geometry.cache.paths);
    expect(model.geometry.cache.singles).toEqual(geometry.cache.singles);
    expect(model.geometry.compaction).toEqual(geometry.compaction);
    expect(model.geometry.labelIndexes).toEqual(geometry.labelIndexes);
    expect(model.readings).toHaveLength(ROOT_STEPS.length);
  });

  it("keeps the axis figures v1.4.0 printed, from zero to the ceiling", () => {
    const model = modelOf();
    const ticks = model.geometry.context.ticks;

    // 1.4.0's axis was `buildTicks(scale.max, 4, …)`, not a single ceiling label:
    // the plot steps in round numbers from 0 (`src/ui/chart-geometry.ts:118-160`).
    expect(ticks.length).toBeGreaterThan(2);
    expect(ticks[0]?.value).toBe(0);
    expect(ticks.at(-1)?.value).toBe(model.geometry.context.scaleMax);
    // Both cumulative series share the tree's own right axis.
    expect(model.geometry.cumulativeTicks).toEqual(model.geometry.tree.ticks);
    expect(model.geometry.tree.scaleMax).toBe(model.geometry.own.scaleMax);
  });

  it("names the series for the chart's own variant", () => {
    const main = modelOf();
    const focus = modelOf(snapshotOf(), { variant: "focus" });

    expect(main.legend.map((entry) => entry.label)).toEqual(
      expect.arrayContaining(["Context · Main session", "Cache Rate · Main session"]),
    );
    expect(main.readings[0]?.series[0]?.label).toBe("Context · Main session");
    // A focus chart is one session, so it never carries the tree series.
    expect(focus.geometry.stepCount).toBe(ROOT_STEPS.length);
    expect(focus.geometry.tree.points).toHaveLength(ROOT_STEPS.length);
    expect(focus.legend.map((entry) => entry.label)).not.toContain("Cumulative · Session tree");
    expect(focus.readings[0]?.series[0]?.label).toBe("Context");
    expect(focus.label).toContain("focus-session");
    expect(main.label).toContain("for this session and its session tree");
  });

  it("carries the summary v1.4.0 printed, gaps included", () => {
    const main = modelOf();
    const focus = modelOf(snapshotOf(), { variant: "focus" });

    expect(main.figures.map((figure) => figure.label)).toEqual([
      "Tree total tokens",
      "This session · own tokens",
      SESSION_GAP_LABELS.longestIdleGap,
      SESSION_GAP_LABELS.longestHighReuseGap,
    ]);
    expect(main.figures[0]?.value).toBe(formatExactCount(ALL_TOTAL));
    expect(main.figures[1]?.value).toBe(formatExactCount(ROOT_TOTAL));
    expect(main.figures[0]?.emphasis).toBe("primary");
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
    const main = modelOf();
    const focus = modelOf(snapshotOf(), { variant: "focus" });

    expect(main.totals).toEqual([
      { key: "steps-own", label: "Steps (own)", value: formatExactCount(ROOT_STEPS.length) },
      { key: "steps-tree", label: "Steps (tree)", value: formatExactCount(ALL_STEPS.length) },
      { key: "compactions", label: "Compactions (focus session)", value: "1" },
    ]);
    expect(focus.totals.map((entry) => entry.label)).toEqual(["Steps", "Compactions"]);
  });

  it("places the compaction, the switch and the prompt mark at their own steps", () => {
    const model = modelOf();

    // The marker opens the first step at or after it: step 3 starts at 09:20.
    expect(model.geometry.compaction.map((marker) => marker.stepIndex)).toEqual([2]);
    expect(model.transitions).toEqual([expect.objectContaining({ stepIndex: 2, kind: "model" })]);
    expect(model.inputs).toEqual([0]);
    // The legend names each kind the chart actually draws, with 1.4.0's glyph.
    expect(model.legend.map((entry) => [entry.label, entry.mark])).toEqual([
      ["Context · Main session", "swatch"],
      ["Cumulative · Main session", "dashed"],
      ["Cumulative · Session tree", "dashed"],
      ["Cache Rate · Main session", "swatch"],
      ["Model change", "diamond"],
      ["User prompt", "filled-square"],
    ]);
    // Nothing changed the effort in this session, so there is no such entry.
    expect(model.legend.map((entry) => entry.label)).not.toContain("Effort change");
  });

  it("names a prompt by its writer, as a child's own chart does", () => {
    // The focus chart of a child session names the parent agent, not the owner.
    const child = modelOf(
      snapshotOf({
        focusSessionId: CHILD,
        steps: CHILD_STEPS.map((step) => ({ ...step, inputMarker: true })),
        compactionMarkers: [],
      }),
      { variant: "focus" },
    );

    expect(child.legend.map((entry) => entry.label)).toContain("Orchestrator message");
    expect(child.readings[0]?.series).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Input", value: "Orchestrator message" }),
      ]),
    );
  });

  it("carries every series and the step's own model into the reading", () => {
    const model = modelOf();
    const first = model.readings[0]!;

    expect(first.head.label).toBe("Step 1");
    // Two models in this session, so the head names the one this step ran on.
    expect(first.head.value).toBe("openai/gpt-5-codex");
    expect(first.series.map((detail) => detail.label)).toEqual([
      "Context · Main session",
      "Cumulative · Main session",
      "Cumulative · Session tree",
      "Cache Rate · Main session",
      "Cache read",
      "Input",
    ]);
    expect(first.series[0]?.value).toBe(formatExactCount(3_400));
    expect(first.series[3]?.value).toBe("88.24%");
    expect(first.timing.map((detail) => detail.label)).toEqual([
      "Created",
      "Completed",
      "Duration",
    ]);
    // The switch is named at the step it happens on, and nowhere else.
    expect(model.readings[2]?.headNote).toBe(
      "Model changed from openai/gpt-5-codex to anthropic/claude-opus-4",
    );
    expect(first.headNote).toBeUndefined();
    // The unknown cache counter is a gap, never a measured 0.
    const last = model.readings.at(-1)!;
    expect(last.series.map((detail) => detail.label)).not.toContain("Cache read");
    expect(last.series.find((detail) => detail.label.startsWith("Cache Rate"))?.value).toBe(
      SESSION_GAP_LABELS.unavailable,
    );
    expect(last.ratePct).toBeNull();
  });

  it("leaves the model out of a reading when the session used only one", () => {
    const single = modelOf(
      snapshotOf({
        steps: ROOT_STEPS.map((step) => ({
          ...step,
          model: { providerId: "openai", modelId: "gpt-5-codex" },
        })),
        compactionMarkers: [],
      }),
    );

    expect(single.readings[0]?.head.value).toBe("");
    expect(single.readings.some((reading) => reading.headNote !== undefined)).toBe(false);
  });

  it("reads each step the way v1.4.0's slider read it out", () => {
    const model = modelOf(snapshotOf(), { variant: "focus" });

    // `stepText` (`74e8fcfd:src/ui/components/session-chart.tsx:242-268`): the step,
    // when it happened, every series, the prompt, the rate and the message's timing.
    expect(model.readings[0]?.ariaLabel).toBe(
      "Step 1, 03/12/2026, 09:04:00, Context 3,400, Cumulative 4,300, Input User prompt, Cache reuse 88.24%, Duration 4m 00s",
    );
    expect(model.readings[1]?.ariaLabel).toContain("Idle before 6m 00s");
    // The main chart names the tree series in the same sentence.
    expect(modelOf().readings[0]?.ariaLabel).toContain("Cumulative · Session tree 4,300");
    // The compaction is a note on the step it opens, dated in the payload's zone.
    expect(modelOf().readings[2]?.seriesNotes).toEqual(["Compaction 09:15:00"]);
    expect(modelOf(snapshotOf(), { zone: IST }).readings[2]?.seriesNotes).toEqual([
      "Compaction 14:45:00",
    ]);
  });

  it("ends the reading with the alias pricing sentence 1.4.0 appended", () => {
    // `stepText` closed with `modelAliasPricingSummary` for a step whose model carried
    // a pricing alias (`74e8fcfd:src/ui/components/session-chart.tsx:265-266`): the
    // same one line the dashboard's tooltip shows, so a reader who needs it hears it.
    const opus: ClaudeAgentAliasPricingProvenance = {
      alias: "opus",
      state: "catalog",
      targetProviderId: "anthropic",
      targetModelId: "claude-opus-5-6",
      targetName: "Opus 5.6",
      priced: true,
    };
    const steps = [
      stepOf(ROOT, 0, {
        model: { providerId: "claude-agent", modelId: "opus", pricingAlias: opus },
      }),
      stepOf(ROOT, 1, {
        model: {
          providerId: "claude-agent",
          modelId: "opus",
          pricingAlias: { alias: "opus", state: "unavailable", unavailableReason: "ambiguous" },
        },
      }),
    ];
    const model = modelOf(snapshotOf({ steps, nodes: [nodeOf(ROOT)], compactionMarkers: [] }), {
      variant: "focus",
    });

    expect(model.readings[0]?.ariaLabel).toMatch(
      /Pricing: Opus 5\.6 \(last observed native target, current catalog match\); historical version unknown$/u,
    );
    // An unresolved alias says so instead of inventing a target or a price.
    expect(model.readings[1]?.ariaLabel).toMatch(/Pricing: not estimated \(unresolved target\)$/u);
    // A step whose model carried no alias says nothing about pricing.
    expect(modelOf().readings[0]?.ariaLabel).not.toContain("Pricing:");
  });

  it("gives every step the band whose points are nearer it than any other", () => {
    const model = modelOf();
    const plot = model.geometry.plot;

    // The bands tile the plot from its left edge to its right, so a hover anywhere
    // in the plot selects exactly the step `chartIndexAt` would have selected.
    let left = 0;
    for (const reading of model.readings) {
      expect(reading.slot.left).toBeCloseTo(left, 9);
      left += reading.slot.width;
      // Every point of a band is nearer its own step than any other.
      expect(reading.slot.left).toBeLessThanOrEqual(reading.xPct + 1e-9);
      expect(reading.xPct).toBeLessThanOrEqual(reading.slot.left + reading.slot.width + 1e-9);
    }
    expect(left).toBeCloseTo(100, 9);
    // Two neighbouring bands meet at the midpoint of their two steps, which is what
    // makes the nearest-step rule hold: the first and last are clamped to the plot.
    const x = model.readings.map((reading) => reading.xPct);
    expect(model.readings[1]!.slot.left).toBeCloseTo((x[0]! + x[1]!) / 2, 9);
    expect(model.readings[2]!.slot.left).toBeCloseTo((x[1]! + x[2]!) / 2, 9);
    expect(model.readings[0]!.slot.left).toBe(0);
    expect(model.readings.at(-1)!.slot.left + model.readings.at(-1)!.slot.width).toBeCloseTo(
      100,
      9,
    );
    // Every interior step sits at the middle of its own band.
    for (const [index, reading] of model.readings.entries()) {
      expect(reading.xPct).toBeCloseTo(
        ((model.geometry.stepX(index) - plot.left) / plot.width) * 100,
        9,
      );
      if (index === 0 || index === model.readings.length - 1) continue;
      expect(reading.slot.left + reading.slot.width / 2).toBeCloseTo(reading.xPct, 9);
    }
    // A single step has no midpoint to share with anything: its band is the plot.
    const lone = modelOf(
      snapshotOf({ steps: [ROOT_STEPS[0]!], nodes: [nodeOf(ROOT)], compactionMarkers: [] }),
    );
    expect(lone.readings[0]?.slot).toEqual({ left: 0, width: 100 });
    expect(lone.readings[0]?.xPct).toBeCloseTo(50, 9);
  });

  it("always labels its final step, so it needs no axis caption", () => {
    // The step stride keeps both real endpoints (`src/ui/chart-geometry.ts:232-260`),
    // which is why v1.4.0's range caption could never fire for a step axis.
    const steps = Array.from({ length: 40 }, (_, index) => stepOf(ROOT, index));
    const snapshot = snapshotOf({ steps, nodes: [nodeOf(ROOT)], compactionMarkers: [] });
    const model = modelOf(snapshot);

    expect(model.geometry.labelIndexes).toContain(steps.length - 1);
    expect(model.readings.at(-1)?.tick).toBe(String(steps.length));
    expect(model.readings.filter((reading) => reading.tick.length > 0).length).toBe(
      model.geometry.labelIndexes.length,
    );
  });

  it("says so when the session has no completed step", () => {
    const main = modelOf(snapshotOf({ steps: [], compactionMarkers: [] }));
    const focus = modelOf(snapshotOf({ steps: [], compactionMarkers: [] }), { variant: "focus" });

    expect(main.readings).toEqual([]);
    expect(main.empty).toBe("No completed steps in the main session yet.");
    expect(focus.empty).toBe("No completed steps in the session yet.");
    // 1.4.0 drew no figure at all without a step, so this one draws no element.
    expect(chart.renderSessionSvg(main)).toMatch(/^<svg [^>]*><\/svg>$/u);
  });

  it("notes descendant traffic that the tree line cannot reach", () => {
    // Descendant steps land after the last root step, so the tree line ends before
    // they are counted; the note names exactly the traffic it misses.
    const trailing = stepOf(CHILD, 9);
    const steps = [...ALL_STEPS, trailing];
    const treeTotal = ALL_TOTAL + trailing.totalTokens;
    const snapshot = snapshotOf({
      steps,
      treeTotals: { ...snapshotOf().treeTotals, total: treeTotal },
    });
    const model = modelOf(snapshot);
    const missed = [...CHILD_STEPS, trailing].reduce((sum, step) => sum + step.totalTokens, 0);

    expect(model.note).toContain(formatExactCount(missed));
    expect(model.note).toContain("Session tree line ends there");
    expect(model.label).toContain("descendants that ran later");
    // Both sentences name the line's ink, as 1.4.0's did: the tree series was a fixed
    // orange (`74e8fcfd:src/ui/styles.css:57`), and the note said so
    // (`src/ui/components/session-chart.tsx:404`, `:823-830`).
    expect(model.note).toContain("the orange Session tree line ends there");
    expect(model.label).toContain("The orange Session tree line ends at the last step shown");
    // The final step's reading reports the final tree total, and says why.
    expect(model.readings.at(-1)?.series).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Session tree total",
          value: formatExactCount(treeTotal),
        }),
      ]),
    );
    expect(model.readings.at(-1)?.seriesNotes).toContain(
      "Descendants ran later; the tree line ends at this step.",
    );
    // A session with no descendants has nothing trailing the tree line.
    expect(
      modelOf(snapshotOf({ steps: ROOT_STEPS, nodes: [nodeOf(ROOT)], compactionMarkers: [] })).note,
    ).toBeUndefined();
  });

  it("keys a rebuild by the drawing, and not by the zone", () => {
    const base = modelOf().version;

    // A payload that is the same answers the same key, or every frame would decode.
    expect(modelOf().version).toBe(base);
    // No tick in this figure is dated, so a zone the tooltip reads differently draws
    // the same picture: the reading is a node, not a decode.
    expect(modelOf(snapshotOf(), { zone: IST }).version).toBe(base);
    expect(modelOf(snapshotOf(), { variant: "focus" }).version).not.toBe(base);
    expect(modelOf(snapshotOf(), { palette: { ...PALETTE, rate: "#ffffffff" } }).version).not.toBe(
      base,
    );
    expect(
      modelOf(snapshotOf(), { size: { ...DEFAULT_SESSION_SIZE, width: 640 } }).version,
    ).not.toBe(base);
    // A measurement that moved draws a different line, even at one step count.
    const moved = ROOT_STEPS.map((step, index) =>
      index === 1 ? { ...step, contextTokens: step.contextTokens + 1 } : step,
    );
    expect(modelOf(snapshotOf({ steps: [...moved, ...CHILD_STEPS] })).version).not.toBe(base);
    // The figure's own `aria-label` names the traffic the tree line misses, and it is
    // inside the decoded string (`Images.FromSvg`, `opencode.d.ts:10687`): a payload
    // whose only move is that total still has to be drawn again, or the name stays
    // as stale as the note beside it.
    const grown = snapshotOf();
    const trailing = modelOf(
      snapshotOf({
        treeTotals: { ...grown.treeTotals, total: grown.treeTotals.total + 500 },
      }),
    );
    expect(trailing.note).not.toBeUndefined();
    expect(trailing.version).not.toBe(base);
  });
});

/* The figure ---------------------------------------------------------------- */

describe("the session chart's figure", () => {
  it("draws every series exactly where the shared geometry puts it", () => {
    const model = modelOf();
    const svg = chart.renderSessionSvg(model);

    for (const series of ["context", "own", "tree"] as const) {
      const line = marked("line", "data-series", series, svg);
      expect(line).toHaveLength(1);
      expect(line[0]?.d).toBe(model.geometry[series].linePath);
      expect(line[0]?.fill).toBe("none");
      expect(line[0]?.["stroke-width"]).toBe("1");
      expect(line[0]?.stroke).toBe(PALETTE[series]);
      // Both cumulative curves are dashed; the context is solid.
      expect(line[0]?.["stroke-dasharray"]).toBe(series === "context" ? undefined : "6 3");

      const area = marked("area", "data-series", series, svg);
      expect(area).toHaveLength(1);
      expect(area[0]?.d).toBe(model.geometry[series].areaPath);
      expect(area[0]?.["fill-opacity"]).toBe(
        series === "context" ? "0.14" : series === "own" ? "0.07" : "0.1",
      );
    }

    // A series that measured more than one step has a line and no point.
    expect(attributesOf("point", svg)).toHaveLength(0);
  });

  it("marks a lone measurement with a point, at each series' own radius", () => {
    // The tree point is the main variant's, and only over a session that has a
    // descendant: 1.4.0 gated it on `showsTree() && tree.points.length === 1`
    // (`74e8fcfd:src/ui/components/session-chart.tsx:509-511`).
    const model = modelOf(snapshotOf({ steps: [ROOT_STEPS[0]!], compactionMarkers: [] }));
    const svg = chart.renderSessionSvg(model);
    const points = attributesOf("point", svg);

    expect(points.map((point) => [point["data-series"], point.r])).toEqual([
      ["tree", "4.5"],
      ["context", "3.5"],
      ["own", "2.5"],
    ]);
    const only = model.geometry.context.points[0]!;
    expect(Number(points[1]?.cx)).toBeCloseTo(only.x, 2);
    expect(Number(points[1]?.cy)).toBeCloseTo(only.y, 2);
    expect(points[1]?.fill).toBe(PALETTE.context);
    // A session with no descendant has no tree series, so its lone measurement
    // carries two points, not three.
    const alone = modelOf(
      snapshotOf({ steps: [ROOT_STEPS[0]!], nodes: [nodeOf(ROOT)], compactionMarkers: [] }),
    );
    expect(
      attributesOf("point", chart.renderSessionSvg(alone)).map((point) => point["data-series"]),
    ).toEqual(["context", "own"]);
  });

  it("draws no tree series on the focus chart, which has no session tree", () => {
    // 1.4.0 gated the tree area, its line and its lone point on `showsTree()`
    // (`74e8fcfd:src/ui/components/session-chart.tsx:105`, `:481`, `:494`,
    // `:509-511`). In the focus variant the tree cumulative equals the own one, so an
    // ungated mark is the tree's orange painted under the own area.
    const focus = modelOf(snapshotOf(), { variant: "focus" });
    const svg = chart.renderSessionSvg(focus);

    expect(focus.showsTree).toBe(false);
    expect(modelOf().showsTree).toBe(true);
    expect(marked("area", "data-series", "tree", svg)).toHaveLength(0);
    expect(marked("line", "data-series", "tree", svg)).toHaveLength(0);
    // The own series is still drawn: the gate falls on the tree alone.
    expect(marked("area", "data-series", "own", svg)).toHaveLength(1);
    // One step, and still no orange point in the focus variant.
    const lone = modelOf(
      snapshotOf({ steps: [ROOT_STEPS[0]!], nodes: [nodeOf(ROOT)], compactionMarkers: [] }),
      { variant: "focus" },
    );
    expect(
      attributesOf("point", chart.renderSessionSvg(lone)).map((point) => point["data-series"]),
    ).toEqual(["context", "own"]);
  });

  it("puts both axes, their ticks and the titles in the figure", () => {
    const model = modelOf();
    const svg = chart.renderSessionSvg(model);
    const plot = model.geometry.plot;

    // One grid line and one figure per left-axis tick, the zero included.
    const grid = attributesOf("grid", svg);
    expect(grid).toHaveLength(model.geometry.context.ticks.length);
    expect(Number(grid[0]?.y1)).toBeCloseTo(model.geometry.context.ticks[0]!.y, 2);
    expect(Number(grid[0]?.x1)).toBe(plot.left);
    expect(Number(grid[0]?.x2)).toBe(plot.right);

    const contextFigures = marked("axis", "data-axis", "context", svg);
    expect(contextFigures).toHaveLength(model.geometry.context.ticks.length);
    expect(contextFigures.map((figure) => Number(figure.x))).toEqual(
      model.geometry.context.ticks.map(() => plot.left - 8),
    );

    // The right axis prints 1.4.0's own figures beside a 4-unit tick mark.
    const marks = attributesOf("tick-mark", svg);
    expect(marks).toHaveLength(model.geometry.cumulativeTicks.length);
    expect(Number(marks[0]?.x1)).toBe(plot.right);
    expect(Number(marks[0]?.x2)).toBe(plot.right + 4);
    const cumulativeFigures = marked("axis", "data-axis", "cumulative", svg);
    expect(cumulativeFigures).toHaveLength(model.geometry.cumulativeTicks.length);

    const titles = attributesOf("axis-title", svg);
    expect(titles.map((title) => title["data-axis"])).toEqual(["context", "cumulative", "steps"]);
    expect(svg).toContain(">Context tokens<");
    expect(svg).toContain(">Cumulative tokens<");
    expect(svg).toContain(">Steps<");
    // The left axis' title and figures carry the context ink; the right axis' do not.
    expect(titles[0]?.fill).toBe(PALETTE.context);
    expect(titles[1]?.fill).toBe(PALETTE.axisText);
    expect(contextFigures[1]?.fill).toBe(PALETTE.context);
    expect(cumulativeFigures[1]?.fill).toBe(PALETTE.axisText);
    // The Steps title is 1.4.0's 9 px, not the 10 px every other axis figure takes.
    expect(titles[2]?.["font-size"]).toBe("9");
    expect(titles[2]?.["letter-spacing"]).toBe("0.02em");
  });

  it("prints the step numbers the stride labels, at their own positions", () => {
    const model = modelOf();
    const svg = chart.renderSessionSvg(model);
    const figures = marked("axis", "data-axis", "steps", svg);

    expect(figures).toHaveLength(model.geometry.labelIndexes.length);
    model.geometry.labelIndexes.forEach((index, position) => {
      const figure = figures[position]!;
      expect(figure.x).toBe(String(Number(model.geometry.stepX(index).toFixed(2))));
      expect(figure.y).toBe(String(model.geometry.axisLabelY));
      expect(figure["text-anchor"]).toBe("middle");
    });
    expect(svg).toContain(`>${model.readings.at(-1)!.tick}<`);
  });

  it("draws the compaction rule, the switches and the prompt marks", () => {
    const model = modelOf();
    const svg = chart.renderSessionSvg(model);
    const marker = model.geometry.compaction[0]!;

    const rules = attributesOf("marker", svg);
    expect(rules).toHaveLength(1);
    expect(Number(rules[0]?.x1)).toBeCloseTo(marker.x, 2);
    expect(rules[0]?.["stroke-dasharray"]).toBe("3 3");
    expect(Number(rules[0]?.y1)).toBe(model.geometry.plot.top);
    expect(Number(rules[0]?.y2)).toBe(model.geometry.plot.bottom);

    // A model change is a filled diamond at the plot's top, an effort change would be
    // a hollow square, and a prompt is a filled square one row lower.
    const models = marked("transition", "data-kind", "model", svg);
    expect(models).toHaveLength(1);
    expect(models[0]?.d).toBe(
      `M ${Number(model.geometry.stepX(2).toFixed(2))} 35 l 4 4 l -4 4 l -4 -4 Z`,
    );
    expect(models[0]?.fill).toBe(PALETTE.markerText);
    const inputs = marked("transition", "data-kind", "input", svg);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.d).toBe(
      `M ${Number((model.geometry.stepX(0) - 3.5).toFixed(2))} 44 h 7 v 7 h -7 Z`,
    );
    expect(marked("transition", "data-kind", "effort", svg)).toHaveLength(0);
  });

  it("draws an effort change as the hollow square 1.4.0 drew", () => {
    const steps = ROOT_STEPS.map((step, index) => ({
      ...step,
      model: {
        providerId: "openai",
        modelId: "gpt-5-codex",
        ...(index >= 2 ? { effort: "high" } : {}),
      },
    }));
    const model = modelOf(snapshotOf({ steps, nodes: [nodeOf(ROOT)], compactionMarkers: [] }));
    const svg = chart.renderSessionSvg(model);
    const efforts = marked("transition", "data-kind", "effort", svg);

    expect(efforts).toHaveLength(1);
    expect(efforts[0]?.fill).toBe(PALETTE.surface);
    expect(efforts[0]?.stroke).toBe(PALETTE.markerText);
    expect(efforts[0]?.["stroke-width"]).toBe("1.25");
    expect(model.legend.map((entry) => entry.label)).toContain("Effort change");
  });

  it("draws the cache rate as the line 1.4.0 drew, points for lone readings", () => {
    const model = modelOf();
    const svg = chart.renderSessionSvg(model);
    const lines = attributesOf("rate-line", svg);

    expect(lines.map((line) => line.d)).toEqual(model.geometry.cache.paths);
    expect(lines[0]?.stroke).toBe(PALETTE.rate);
    expect(lines[0]?.["stroke-width"]).toBe("1.5");
    // 1.4.0 put a dark halo under this line -- `drop-shadow(0 0 1px rgb(0 0 0 / 0.6))`
    // -- because the gold crosses filled series (`74e8fcfd:src/ui/styles.css:1413-1418`).
    // The host's SVG decoder promises nothing about `<filter>`
    // (`opencode.d.ts:10687`), so the halo is a second, wider stroke under the line,
    // in the shadow's own ink and alpha.
    const halos = attributesOf("rate-line-halo", svg);
    expect(halos.map((halo) => halo.d)).toEqual(model.geometry.cache.paths);
    expect(halos[0]?.stroke).toBe("#00000099");
    expect(halos[0]?.["stroke-width"]).toBe("3.5");
    expect(svg.indexOf('data-part="rate-line-halo"')).toBeLessThan(
      svg.indexOf('data-part="rate-line"'),
    );
    // The last step's rate is unknown, which ends the line there: one run, no
    // fabricated 0% (`src/ui/session-gaps.ts:29-35`).
    expect(model.geometry.cache.paths).toHaveLength(1);
    expect(model.readings.at(-1)?.ratePct).toBeNull();
    expect(attributesOf("rate-point", svg)).toHaveLength(0);
    // A run of one is a point, never a line of zero length.
    const one = modelOf(
      snapshotOf({ steps: [ROOT_STEPS[0]!], nodes: [nodeOf(ROOT)], compactionMarkers: [] }),
    );
    const lone = attributesOf("rate-point", chart.renderSessionSvg(one));
    expect(lone).toHaveLength(1);
    const point = one.geometry.cache.singles[0]!;
    expect(Number(lone[0]?.cx)).toBeCloseTo(point.x, 2);
    expect(Number(lone[0]?.cy)).toBeCloseTo(point.y, 2);
    expect(lone[0]?.fill).toBe(PALETTE.rate);
    expect(attributesOf("rate-line", chart.renderSessionSvg(one))).toHaveLength(0);
  });

  it("is the golden figure for two steps", () => {
    expect(chart.renderSessionSvg(GOLDEN_MODEL())).toBe(GOLDEN);
  });
});

/* The golden figure ---------------------------------------------------------- */

/**
 * The whole document for two steps of one session, element for element.
 *
 * A golden rather than an assertion per element, because what the picture looks like
 * is the contract: a coordinate, an ink or an attribute that moves shows up as one
 * line of the diff instead of passing every count in the file. The fixture is the
 * smallest that still draws both axes with their titles, the two areas and two lines
 * of a focus chart, which has no tree series to draw, the rate line, a prompt mark,
 * two step numbers and the Steps title.
 */
function GOLDEN_MODEL(): SessionChartModel {
  const steps = [stepOf(ROOT, 0, { inputMarker: true }), stepOf(ROOT, 1)];
  const own = sumTokens(steps.map((step) => step.stack));
  return modelOf(
    snapshotOf({
      steps,
      nodes: [nodeOf(ROOT)],
      compactionMarkers: [],
      ownSummary: {
        ...own,
        total: steps.reduce((sum, step) => sum + step.totalTokens, 0),
        apiEquivalentCostUsd: null,
        unpricedTokens: 0,
        unknownTokens: 0,
        stepCount: steps.length,
      },
    }),
    { variant: "focus" },
  );
}

const GOLDEN =
  '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="240" viewBox' +
  '="0 0 900 240" role="img" aria-label="Step series for ses_root: focus-se' +
  "ssion context on the left axis and cumulative consumption for this sessi" +
  "on on the right axis, plus Cache rate from 0 to 100 percent of the plot " +
  'height, over 2 completed steps."><text data-part="axis-title" data-axis=' +
  '"context" x="52" y="22" text-anchor="start" font-size="10" font-family="' +
  'ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: tabul' +
  'ar-nums" fill="#51a2ffff" font-weight="550" letter-spacing="0.06em">Cont' +
  'ext tokens</text><text data-part="axis-title" data-axis="cumulative" x="' +
  '844" y="22" text-anchor="end" font-size="10" font-family="ui-sans-serif,' +
  ' system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fill=' +
  '"#969696ff" font-weight="550" letter-spacing="0.06em">Cumulative tokens<' +
  '/text><line data-part="grid" x1="52" x2="844" y1="206" y2="206" stroke="' +
  '#ffffff14" stroke-width="1"/><text data-part="axis" data-axis="context" ' +
  'x="44" y="209" text-anchor="end" font-size="10" font-family="ui-sans-ser' +
  'if, system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fi' +
  'll="#51a2ffff">0</text><line data-part="grid" x1="52" x2="844" y1="163" ' +
  'y2="163" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" dat' +
  'a-axis="context" x="44" y="166" text-anchor="end" font-size="10" font-fa' +
  'mily="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric:' +
  ' tabular-nums" fill="#51a2ffff">1.0k</text><line data-part="grid" x1="52' +
  '" x2="844" y1="120" y2="120" stroke="#ffffff14" stroke-width="1"/><text ' +
  'data-part="axis" data-axis="context" x="44" y="123" text-anchor="end" fo' +
  'nt-size="10" font-family="ui-sans-serif, system-ui, sans-serif" style="f' +
  'ont-variant-numeric: tabular-nums" fill="#51a2ffff">2.0k</text><line dat' +
  'a-part="grid" x1="52" x2="844" y1="77" y2="77" stroke="#ffffff14" stroke' +
  '-width="1"/><text data-part="axis" data-axis="context" x="44" y="80" tex' +
  't-anchor="end" font-size="10" font-family="ui-sans-serif, system-ui, san' +
  's-serif" style="font-variant-numeric: tabular-nums" fill="#51a2ffff">3.0' +
  'k</text><line data-part="grid" x1="52" x2="844" y1="34" y2="34" stroke="' +
  '#ffffff14" stroke-width="1"/><text data-part="axis" data-axis="context" ' +
  'x="44" y="37" text-anchor="end" font-size="10" font-family="ui-sans-seri' +
  'f, system-ui, sans-serif" style="font-variant-numeric: tabular-nums" fil' +
  'l="#51a2ffff">4.0k</text><line data-part="tick-mark" x1="844" x2="848" y' +
  '1="206" y2="206" stroke="#ffffff14" stroke-width="1"/><text data-part="a' +
  'xis" data-axis="cumulative" x="852" y="209" text-anchor="start" font-siz' +
  'e="10" font-family="ui-sans-serif, system-ui, sans-serif" style="font-va' +
  'riant-numeric: tabular-nums" fill="#969696ff">0</text><line data-part="t' +
  'ick-mark" x1="844" x2="848" y1="120" y2="120" stroke="#ffffff14" stroke-' +
  'width="1"/><text data-part="axis" data-axis="cumulative" x="852" y="123"' +
  ' text-anchor="start" font-size="10" font-family="ui-sans-serif, system-u' +
  'i, sans-serif" style="font-variant-numeric: tabular-nums" fill="#969696f' +
  'f">5.0k</text><line data-part="tick-mark" x1="844" x2="848" y1="34" y2="' +
  '34" stroke="#ffffff14" stroke-width="1"/><text data-part="axis" data-axi' +
  's="cumulative" x="852" y="37" text-anchor="start" font-size="10" font-fa' +
  'mily="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric:' +
  ' tabular-nums" fill="#969696ff">10.0k</text><path data-part="area" data-' +
  'series="own" d="M 52.00 132.04 C 316.00 105.95 580.00 79.87 844.00 53.78' +
  ' L 844.00 206.00 L 52.00 206.00 Z" fill="#00d5beff" fill-opacity="0.07" ' +
  'stroke="none"/><path data-part="area" data-series="context" d="M 52.00 5' +
  "9.80 C 316.00 56.22 580.00 52.63 844.00 49.05 L 844.00 206.00 L 52.00 20" +
  '6.00 Z" fill="#51a2ffff" fill-opacity="0.14" stroke="none"/><path data-p' +
  'art="line" data-series="own" d="M 52.00 132.04 C 316.00 105.95 580.00 79' +
  '.87 844.00 53.78" fill="none" stroke="#00d5beff" stroke-width="1" stroke' +
  '-linecap="round" stroke-linejoin="round" stroke-dasharray="6 3"/><path d' +
  'ata-part="line" data-series="context" d="M 52.00 59.80 C 316.00 56.22 58' +
  '0.00 52.63 844.00 49.05" fill="none" stroke="#51a2ffff" stroke-width="1"' +
  ' stroke-linecap="round" stroke-linejoin="round"/><path data-part="rate-l' +
  'ine-halo" d="M 52.00 54.24 L 844.00 52.85" fill="none" stroke="#00000099' +
  '" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/><pa' +
  'th data-part="rate-line" d="M 52.00 54.24 L 844.00 52.85" fill="none" st' +
  'roke="#ffb900ff" stroke-width="1.5" stroke-linecap="round" stroke-linejo' +
  'in="round"/><path data-part="transition" data-kind="input" d="M 48.5 44 ' +
  'h 7 v 7 h -7 Z" fill="#d4d4d4ff" stroke="none"/><text data-part="axis" d' +
  'ata-axis="steps" x="52" y="222" text-anchor="middle" font-size="10" font' +
  '-family="ui-sans-serif, system-ui, sans-serif" style="font-variant-numer' +
  'ic: tabular-nums" fill="#969696ff">1</text><text data-part="axis" data-a' +
  'xis="steps" x="844" y="222" text-anchor="middle" font-size="10" font-fam' +
  'ily="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: ' +
  'tabular-nums" fill="#969696ff">2</text><text data-part="axis-title" data' +
  '-axis="steps" x="52" y="236" text-anchor="start" font-size="9" font-fami' +
  'ly="ui-sans-serif, system-ui, sans-serif" style="font-variant-numeric: t' +
  'abular-nums" fill="#969696ff" font-weight="550" letter-spacing="0.02em">' +
  "Steps</text></svg>";

/* The surface --------------------------------------------------------------- */

describe("the session chart's surface", () => {
  it("draws one transparent slot per step, named as 1.4.0 named it, and no tab stop", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const tree = view.render(inputOf());

    const slots = hitSlots(tree);
    expect(slots).toHaveLength(model.readings.length);
    model.readings.forEach((reading, index) => {
      const props = propsOf(slots[index]!);
      // 1.4.0's slider `aria-valuetext`: the whole reading of one step.
      expect(props.label).toBe(reading.ariaLabel);
      // A band is not a control: the plot's frame is the one tab stop, so a
      // two-hundred-step session is one stop and not two hundred.
      expect(props.focusable).toBeUndefined();
      expect(props.onPress).toBeUndefined();
      // The slots tile the plot, so no pointer position is a step of its own.
      expect(props.w).toBe(`${reading.slot.width}%`);
    });
    // The figure is one image, fitted proportionally, named like its `<svg>` was.
    const figure = surfaceProps(tree);
    expect(figure.fit).toBe("contain");
    expect(figure.image).toEqual({ id: 1 });
    expect(figure.label).toBe(model.label);
    view.dispose();
  });

  it("shapes the plot box as the figure, so a slot sits over its own step", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const frame = plotFrame(view.render(inputOf()));
    const style = propsOf(frame);
    const plot = model.geometry.plot;

    // The shares below are shares of the drawing only when the box is the drawing's
    // own shape; `contain` centres what it fits, so any other box letterboxes it.
    expect(style.aspect).toBeCloseTo(model.size.width / model.size.height, 10);
    expect(style.focusable).toBe(true);
    expect(style.keys).toEqual(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);
    // 1.4.0's own name and orientation for the surface it inspected through.
    expect(style.label).toBe("Inspect session steps");
    // The slots are the plot's inset, in the plot's own shares: the axis strips stay
    // out of the hit area, as 1.4.0's absolutely placed surface did.
    const band = descendants(view.render(inputOf())).find(
      (rendered) =>
        (rendered.args[0] as { key?: string } | undefined)?.key === "session-chart-slots-band",
    );
    expect(band).toBeDefined();
    expect(propsOf(band!).h).toBe(`${(plot.height / model.size.height) * 100}%`);
    const inner = descendants(view.render(inputOf())).find(
      (rendered) =>
        (rendered.args[0] as { key?: string } | undefined)?.key === "session-chart-slots-plot",
    );
    expect(inner).toBeDefined();
    expect(propsOf(inner!).w).toBe(`${(plot.width / model.size.width) * 100}%`);
    view.dispose();
  });

  it("opens the tooltip on the inspected step, with that step's own reading", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const tree = view.render(inputOf());
    const tooltips = allOf(tree, "tooltip");

    expect(tooltips).toHaveLength(1);
    expect(propsOf(tooltips[0]!).open).toBe(false);
    expect(propsOf(tooltips[0]!).disabled).toBe(true);

    hover(hitSlots(tree)[1]!, true);
    const open = view.render(inputOf());
    const tip = allOf(open, "tooltip")[0]!;
    expect(propsOf(tip).open).toBe(true);
    expect(propsOf(tip).disabled).toBe(false);
    const body = texts(childrenOf(tip)[1]);
    const reading = model.readings[1]!;
    expect(body).toContain("Step 2");
    // The model this step ran on, since the session used more than one.
    expect(body).toContain(reading.head.value);
    for (const detail of [...reading.series, ...reading.timing]) {
      expect(body).toContain(detail.label);
      expect(body).toContain(detail.value);
    }
    // One head row, one row per series and timing detail, no note on this step.
    expect(allOf(childrenOf(tip)[1], "row")).toHaveLength(
      1 + reading.series.length + reading.timing.length,
    );
    view.dispose();
  });

  it("names the switch and the compaction in the reading they belong to", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const tree = view.render(inputOf());

    hover(hitSlots(tree)[2]!, true);
    const body = texts(childrenOf(allOf(view.render(inputOf()), "tooltip")[0]!)[1]);
    expect(body).toContain("Model changed from openai/gpt-5-codex to anthropic/claude-opus-4");
    expect(body).toContain("Compaction 09:15:00");
    view.dispose();
  });

  it("clears the reading when the pointer leaves the inspected step", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const tree = view.render(inputOf());
    const slots = hitSlots(tree);

    hover(slots[0]!, true);
    expect(view.inspected()).toBe(0);
    // Entering another slot is one reading after another, never a blank frame.
    hover(slots[0]!, true);
    expect(fires).toHaveLength(1);
    hover(slots[2]!, true);
    expect(view.inspected()).toBe(2);
    // Only the departure of the inspected slot clears.
    hover(slots[0]!, false);
    expect(view.inspected()).toBe(2);
    hover(slots[2]!, false);
    expect(view.inspected()).toBeUndefined();
  });

  it("keeps the pointer's step and the keyboard's step apart", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const count = modelOf().readings.length;
    const frame = plotFrame(view.render(inputOf()));

    // The pointer selects a step under it; a key walks from where the reading was
    // and takes over from a pointer that is still standing on the plot
    // (`74e8fcfd:src/ui/components/session-chart.tsx:283-290`).
    hover(hitSlots(view.render(inputOf()))[0]!, true);
    expect(view.inspected()).toBe(0);
    press(frame, "End");
    expect(view.inspected()).toBe(count - 1);

    // Under the pointer again, the pointer wins.
    hover(hitSlots(view.render(inputOf()))[1]!, true);
    expect(view.inspected()).toBe(1);

    // The pointer leaves: it clears only its own index, so the keyboard's step is
    // still the reading -- 1.4.0's `active = pointerIndex ?? focusIndex`
    // (`src/ui/chart-inspection.ts:4-8`, `:23-27`).
    hover(hitSlots(view.render(inputOf()))[1]!, false);
    expect(view.inspected()).toBe(count - 1);
    const tooltip = allOf(view.render(inputOf()), "tooltip")[0]!;
    expect(propsOf(tooltip).open).toBe(true);
    expect(texts(childrenOf(tooltip)[1])).toContain(`Step ${count}`);
    // The frame keeps the keyboard's step as its name, too.
    expect(propsOf(plotFrame(view.render(inputOf()))).label).toBe(
      modelOf().readings[count - 1]!.ariaLabel,
    );
    view.dispose();
  });

  it("walks the steps with the keys 1.4.0's slider answered", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const frame = plotFrame(view.render(inputOf()));
    const count = modelOf().readings.length;

    // Right and Down forward, Left and Up back, clamped at both ends; Home and End
    // take the ends (`src/ui/chart-inspection.ts:56-71`).
    press(frame, "ArrowRight");
    expect(view.inspected()).toBe(1);
    press(frame, "ArrowDown");
    expect(view.inspected()).toBe(2);
    press(frame, "ArrowLeft");
    expect(view.inspected()).toBe(1);
    press(frame, "ArrowUp");
    expect(view.inspected()).toBe(0);
    press(frame, "ArrowLeft");
    expect(view.inspected()).toBe(0);
    press(frame, "End");
    expect(view.inspected()).toBe(count - 1);
    press(frame, "ArrowRight");
    expect(view.inspected()).toBe(count - 1);
    press(frame, "Home");
    expect(view.inspected()).toBe(0);
    // A key 1.4.0 did not answer changes nothing.
    press(frame, "PageDown");
    expect(view.inspected()).toBe(0);
    // Walking never rebuilds the figure: one decode for the whole payload.
    expect(images.created).toHaveLength(1);
  });

  it("keeps the plot one tab stop, named for the step it is inspecting", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();

    // 1.4.0's plot was one focusable slider (`74e8fcfd:src/ui/components/session-chart.tsx:625-646`),
    // so the plot is one tab stop however many steps it draws into it.
    const inside = (node: unknown): RenderedNode[] =>
      descendants(node).filter((rendered) => propsOf(rendered).focusable === true);
    const frame = plotFrame(view.render(inputOf()));
    expect(inside(frame)).toEqual([frame]);
    // Nothing is inspected yet, so the frame wears the surface's own name.
    expect(propsOf(frame).label).toBe("Inspect session steps");

    // Once a key walks to a step, the frame's name is that step's whole reading --
    // what the slider's `aria-valuetext` said, since a host has no value text.
    press(frame, "ArrowRight");
    const named = plotFrame(view.render(inputOf()));
    expect(inside(named)).toEqual([named]);
    expect(propsOf(named).label).toBe(model.readings[1]!.ariaLabel);

    // The pointer still reaches every step from that one tab stop.
    hover(hitSlots(view.render(inputOf()))[3]!, true);
    expect(view.inspected()).toBe(3);
    view.dispose();
  });

  it("draws the crosshair and the rate point on the inspected step only", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    // Nothing inspected, nothing drawn over the figure.
    expect(
      allOf(view.render(inputOf()), "box").some(
        (rendered) => propsOf(rendered).key === "session-chart-cursor",
      ),
    ).toBe(false);

    hover(hitSlots(view.render(inputOf()))[1]!, true);
    const tree = view.render(inputOf());
    const cursor = allOf(tree, "box").find(
      (rendered) => propsOf(rendered).key === "session-chart-cursor",
    );
    expect(cursor).toBeDefined();
    // 1.4.0's `.qg-chart__cursor`: one point wide, white, 0.9 of it.
    expect(propsOf(cursor!).fill).toBe("#ffffffff");
    expect(propsOf(cursor!).opacity).toBe(0.9);
    const gap = allOf(tree, "box").find(
      (rendered) => propsOf(rendered).key === "session-chart-cursor-gap",
    );
    expect(propsOf(gap!).w).toBe(`${model.readings[1]!.xPct}%`);
    // The rule is a point wide and centred on the step, as 1.4.0's was: its `<line>`
    // ran from `stepX(active)` to `stepX(active)`
    // (`74e8fcfd:src/ui/components/session-chart.tsx:577-583`) with a one-point
    // stroke (`src/ui/styles.css:1591-1595`), so one half of it fell before that x and
    // one after. A point-wide box can only start on the share, so it moves back by its
    // own half -- which is the x the ring's own offset already centres it on.
    expect(propsOf(cursor!).w).toBe(1);
    expect(propsOf(cursor!).offset).toEqual({ x: -0.5 });

    // The point sits where the step's rate puts it: a ring in the figure's own paper
    // around a dot in its rate's ink.
    const point = allOf(tree, "box").find(
      (rendered) => propsOf(rendered).key === "session-chart-point",
    );
    // 1.4.0 drew an `r="3"` circle with a 1.25 stroke centred on its edge
    // (`74e8fcfd:src/ui/components/session-chart.tsx:593`,
    // `src/ui/styles.css:1420-1423`), which reaches 7.25 across and leaves a 4.75 hole;
    // the stroke was `--qg-surface-raised` and the fill the rate's gold. A host box has
    // one border, drawn at one place, so the two are two border-free boxes: the ring's
    // 7.25 in the ring's ink, and the gold 4.75 centred inside it.
    expect(propsOf(point!).w).toBe(7.25);
    expect(propsOf(point!).h).toBe(7.25);
    expect(propsOf(point!).radius).toBe(3.625);
    expect(propsOf(point!).fill).toBe(PALETTE.surface);
    expect(propsOf(point!).border).toBeUndefined();
    expect(propsOf(point!).borderWidth).toBeUndefined();
    // Both edges move, not just the left one: a share of the box can only place an
    // edge, so the point is centred on the rule and on its rate's height, and the
    // offset is the ring's own half.
    expect(propsOf(point!).offset).toEqual({ x: -3.625, y: -3.625 });
    // The gold is the ring's one child, centred: 4.75 across is a 2.375 radius, and
    // 3.625 - 2.375 is the 1.25 of ring left on each side.
    expect(propsOf(point!).center).toBe(true);
    const dot = childrenOf(point!)[0] as RenderedNode;
    expect(propsOf(dot).w).toBe(4.75);
    expect(propsOf(dot).h).toBe(4.75);
    expect(propsOf(dot).radius).toBe(2.375);
    expect(propsOf(dot).fill).toBe(PALETTE.rate);
    expect(propsOf(dot).border).toBeUndefined();
    expect(childrenOf(point!)).toHaveLength(1);
    const pointGap = allOf(tree, "box").find(
      (rendered) => propsOf(rendered).key === "session-chart-point-gap",
    );
    expect(propsOf(pointGap!).h).toBe(`${100 - model.readings[1]!.ratePct!}%`);
    // The point's column starts on the inspected step, not on the plot's edge.
    const pointLeft = allOf(tree, "box").find(
      (rendered) => propsOf(rendered).key === "session-chart-point-left",
    );
    expect(propsOf(pointLeft!).w).toBe(`${model.readings[1]!.xPct}%`);
    expect(model.readings[1]!.xPct).toBeGreaterThan(0);

    // A step whose rate is unknown has a crosshair and no point.
    hover(hitSlots(tree).at(-1)!, true);
    const last = view.render(inputOf());
    expect(
      allOf(last, "box").some((rendered) => propsOf(rendered).key === "session-chart-cursor"),
    ).toBe(true);
    expect(
      allOf(last, "box").some((rendered) => propsOf(rendered).key === "session-chart-point"),
    ).toBe(false);
  });

  it("decodes one image per figure and frees it only after the next one", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const snapshot = snapshotOf();

    view.render(inputOf(snapshot));
    view.render(inputOf(snapshot));
    expect(images.created).toHaveLength(1);
    expect(images.released).toHaveLength(0);

    // A measurement that moved is a new figure: the new image exists before the old
    // one is freed, because the frame that swaps them still has to draw one.
    const moved = ROOT_STEPS.map((step, index) =>
      index === 1 ? { ...step, totalTokens: step.totalTokens + 400 } : step,
    );
    view.render(inputOf(snapshotOf({ steps: [...moved, ...CHILD_STEPS] })));
    expect(images.created).toHaveLength(2);
    expect(images.released).toEqual([{ id: 1 }]);

    view.dispose();
    expect(images.released).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("reads the step in the zone this frame is drawn in, without decoding again", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const snapshot = snapshotOf();

    // The compaction note and the step's own name are dated in the payload's zone,
    // while no tick in the figure is dated at all — which is why the zone is not part
    // of the drawing's key. Step 3 opens the compaction marked at 09:15 UTC.
    view.inspect(2);
    const utc = view.render(inputOf(snapshot, { zone: UTC }));
    expect(texts(utc)).toContain("Compaction 09:15:00");

    // The same measurements in a zone five and a half hours on are the same picture,
    // so the image is not decoded a second time...
    const ist = view.render(inputOf(snapshot, { zone: IST }));
    expect(images.created).toHaveLength(1);
    // ...and every word the reader sees follows the zone this frame was built in.
    expect(texts(ist)).toContain("Compaction 14:45:00");
    expect(texts(ist)).not.toContain("Compaction 09:15:00");
    expect(propsOf(plotFrame(ist)).label).toBe(
      modelOf(snapshot, { zone: IST }).readings[2]?.ariaLabel,
    );
    view.dispose();
  });

  it("retries a figure the image cache refused instead of caching the refusal", () => {
    const images = fakeImages(1);
    const { view } = viewFor(images);
    const snapshot = snapshotOf();

    // A refused decode leaves nothing to draw, and nothing to remember.
    expect(surfaceProps(view.render(inputOf(snapshot))).image).toBeUndefined();
    expect(images.created).toHaveLength(1);
    // The next frame asks again, and keeps what it gets.
    expect(surfaceProps(view.render(inputOf(snapshot))).image).toEqual({ id: 1 });
    expect(images.created).toHaveLength(2);
    view.dispose();
  });

  it("draws the empty sentence instead of a figure when there is no step", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const tree = view.render(inputOf(snapshotOf({ steps: [], compactionMarkers: [] })));

    expect(texts(tree)).toContain("No completed steps in the main session yet.");
    // No step means no figure: nothing is decoded, and nothing is held.
    expect(images.created).toHaveLength(0);
    expect(allOf(tree, "surface")).toHaveLength(0);
    expect(hitSlots(tree)).toHaveLength(0);
    view.dispose();
  });

  it("draws the legend at 1.4.0's own marks, and the aside's counts above it", () => {
    const images = fakeImages();
    const { view } = viewFor(images);
    const model = modelOf();
    const tree = view.render(inputOf());
    const legendRow = allOf(tree, "row").find(
      (rendered) => propsOf(rendered).key === `${model.key}-legend`,
    )!;
    expect(legendRow).toBeDefined();

    const entries = allOf(tree, "row").filter((rendered) =>
      String(propsOf(rendered).key ?? "").startsWith("legend-"),
    );
    expect(entries).toHaveLength(model.legend.length);
    // 1.4.0's legend was a `<div>` of `<div class="qg-legend__item">`s
    // (`74e8fcfd:src/ui/components/session-chart.tsx:339-376`): plain boxes, no list and
    // no name. A `list`/`listitem` pair here would announce a structure 1.4.0's divs did
    // not have, and no entry takes a press, so nothing is focusable either.
    expect(propsOf(legendRow).role).toBeUndefined();
    expect(propsOf(legendRow).label).toBeUndefined();
    expect(propsOf(legendRow).focusGroup).toBeUndefined();
    for (const entry of entries) {
      expect(propsOf(entry).role).toBeUndefined();
      expect(propsOf(entry).focusable).toBeUndefined();
    }
    // The words draw in the entry's own ink, `--qg-text-secondary` #c7c7c7
    // (`74e8fcfd:src/ui/styles.css:1818`), and not the muted hint the aside's counts
    // above use — those were `--qg-text-muted` (`:1893-1895`). `text-base` is the host's
    // body text (`opencode.d.ts:21`), the rank a row's label draws in.
    for (const entry of entries) {
      const label = childrenOf(entry).find(
        (child) => propsOf(child as RenderedNode).key === "label",
      ) as RenderedNode;
      expect(propsOf(label).color).toBe("text-base");
      // And at the entry's own size, `font-size: var(--font-size-small)`
      // (`74e8fcfd:src/ui/styles.css:1820`) at 13 px
      // (`74e8fcfd:src/native/native.css:342`) — one class, so this legend drew beside
      // the two the frame builds at the same 13, not the 11 a hint draws.
      expect(propsOf(label).size).toBe(13);
    }
    // A dashed entry is two dashes at the series' ink; a diamond is one rotated box.
    const own = entries.find((entry) => propsOf(entry).key === "legend-own")!;
    // A dashed entry draws two dashes at the series' ink, then its label.
    const dashes = childrenOf(childrenOf(own)[0] as RenderedNode) as RenderedNode[];
    expect(dashes).toHaveLength(2);
    expect(propsOf(dashes[0]!).fill).toBe(PALETTE.own);
    // 1.4.0's own sizes: a series swatch is a 10-point square
    // (`74e8fcfd:src/ui/styles.css:1853-1859`), a marker glyph an 8-point one
    // (`:1444-1450`), and the dashed swatch a 16-point rule 2 points thick (`:1861-1867`).
    expect(propsOf(dashes[0]!).w).toBe(7);
    expect(propsOf(dashes[0]!).h).toBe(2);
    expect(dashes.reduce((width, dash) => width + Number(propsOf(dash).w), 0) + 2).toBe(16);
    const context = entries.find((entry) => propsOf(entry).key === "legend-context")!;
    const contextSwatch = propsOf(childrenOf(context)[0] as RenderedNode);
    expect([contextSwatch.w, contextSwatch.h, contextSwatch.radius]).toEqual([10, 10, 2]);
    const diamond = entries.find((entry) => propsOf(entry).key === "legend-model")!;
    const swatch = childrenOf(diamond)[0] as RenderedNode;
    // `.qg-legend__mark--model` was `rotate(45deg) scale(0.85)`
    // (`74e8fcfd:src/ui/styles.css:1452-1456`): an 8-point square cut down to 6.8.
    expect(propsOf(swatch).rotate).toBe(45);
    expect(propsOf(swatch).scale).toBe(0.85);
    expect([propsOf(swatch).w, propsOf(swatch).h]).toEqual([8, 8]);
    expect(propsOf(swatch).fill).toBe(PALETTE.markerText);
    // A prompt's mark is the filled square: `.qg-legend__mark--input` painted the 8-point
    // glyph's background and its border the same `--qg-text-secondary`
    // (`74e8fcfd:src/ui/styles.css:1444-1450`, `:1461-1464`), so the ring and the fill
    // were one ink and there is no ring to draw — a border here would add nothing where
    // the host paints it inside the box and 2.5 points where it paints it outside.
    const prompt = entries.find((entry) => propsOf(entry).key === "legend-input")!;
    const promptMark = propsOf(childrenOf(prompt)[0] as RenderedNode);
    expect(promptMark.fill).toBe(PALETTE.markerText);
    expect(promptMark.border).toBeUndefined();
    expect(promptMark.borderWidth).toBeUndefined();
    expect([promptMark.w, promptMark.h]).toEqual([8, 8]);
    expect(promptMark.radius).toBe(1);
    const effort = allOf(tree, "box").find((rendered) => propsOf(rendered).key === "legend-effort");
    expect(effort).toBeUndefined();
    // The aside's counts keep 1.4.0's labels under the plot.
    for (const entry of model.totals) {
      expect(texts(tree)).toContain(entry.label);
      expect(texts(tree)).toContain(entry.value);
    }
    view.dispose();
  });

  it("explains the gap figures on hover only, as 1.4.0 did, and gives no key a stop", () => {
    const images = fakeImages();
    const { view, fires } = viewFor(images);
    const model = modelOf();
    const gap = model.figures[2]!;
    const tokens = model.figures[0]!;
    expect(gap.title).toBeDefined();
    expect(tokens.title).toBeUndefined();

    /** One figure cell, by the key the model gave it. */
    const cellOf = (tree: unknown, key: string) =>
      allOf(tree, "col").find((rendered) => propsOf(rendered).key === key)!;
    /** The cell's value line, which is the line that carries the tooltip. */
    const valueLineOf = (cell: RenderedNode) =>
      allOf(cell, "text").find((line) => propsOf(line).key === "value")!;

    const tree = view.render(inputOf());
    // No stop at all. 1.4.0 hung the gap's basis on its value as a hover `title` and
    // gave no key a way to it (`74e8fcfd:src/ui/components/session-chart.tsx:164-178`);
    // the one figure whose explanation a key could reach was the estimate's
    // `EstimateInfo` trigger (`74e8fcfd:src/ui/components/estimate.tsx:30-46`), and this
    // chart draws no estimate.
    expect(
      allOf(tree, "box").filter((rendered) => propsOf(rendered).key === "explained"),
    ).toHaveLength(0);
    // So the strip is a plain row of cells: nothing to press, nothing to tab through.
    const strip = descendants(tree).find((node) => propsOf(node).key === `${model.key}-figures`)!;
    expect(strip.kind).toBe("row");
    expect(propsOf(strip).focusGroup).toBeUndefined();
    // And no role either: 1.4.0's summary was a role-less `<div class="qg-summary">` of
    // `<div class="qg-chart-shell__stat">` cells
    // (`74e8fcfd:src/ui/components/chart-shell.tsx:38-71`), so a `group` here would
    // announce a set 1.4.0 never drew, with nothing in it to move between.
    expect(propsOf(strip).role).toBeUndefined();

    // The explanation is a title on the figure's own value line, where 1.4.0 put it, and
    // no state holds it open.
    expect(propsOf(valueLineOf(cellOf(tree, gap.key))).help).toBe(gap.title);
    expect(propsOf(valueLineOf(cellOf(tree, tokens.key))).help).toBeUndefined();
    expect(propsOf(valueLineOf(cellOf(tree, gap.key))).helpOpen).toBeUndefined();
    // Nothing a frame was handed can report a press, so a render neither fires a redraw
    // nor leaves anything open behind it.
    expect(fires).toHaveLength(0);
    view.render(inputOf());
    expect(propsOf(valueLineOf(cellOf(view.render(inputOf()), gap.key))).helpOpen).toBeUndefined();
    view.dispose();
  });
});
