/**
 * The session header's token strip, rendered without a DOM.
 *
 * A Psychoscript render is a tree of host nodes, so 1.4.0's round tokens are
 * testable as data: the fake `@opencode/ui` records what the render asked the
 * host to draw, and the render is the real module. What is pinned here is the
 * look the plan restored: each ring is one canvas arc whose sweep is its row's
 * percentage from 12 o'clock, the mark sits in the middle of the rings, a peak
 * dot appears only for a Peak the temporal answer proves, and a compact header
 * keeps three tokens and counts the rest.
 *
 * Everything here is input → output: no host, no DOM, no clock.
 */
import Module from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  PrimaryQuotaWindowRef,
  ProviderCard,
  QuotaCardRow,
  SettingsSnapshot,
} from "../src/contracts/dashboard.js";
import type { TemporalStatusSnapshot } from "../src/contracts/temporal.js";
import type { ReadFailure } from "../src/psychoscript/data/rpc.js";
import type { Surface } from "../src/psychoscript/ui/surface.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

const HOST_LIBRARY = "@opencode/ui";
const POLLED_AT_MS = 1_700_000_000_000;
const MINUTE_MS = 60_000;

/** One failed read, as the RPC seam reports it. */
const TIMED_OUT: ReadFailure = {
  kind: "timeout",
  status: 0,
  message: "The server did not answer in time.",
};

/** The host's `@opencode/ui`, with the two members the fixture does not model. */
const hostLibrary = {
  ...hostUi,
  canvas: (...args: unknown[]) => ({ kind: "canvas", args }),
  image: (...args: unknown[]) => ({ kind: "image", args }),
};

let restoreHostLibrary: () => void;
let renderSessionHeader: typeof import("../src/psychoscript/ui/session-header.js").renderSessionHeader;
let ringSweep: typeof import("../src/psychoscript/ui/session-header.js").ringSweep;
let barSegments: typeof import("../src/psychoscript/ui/session-header.js").barSegments;
let PREVIEW_BAR_WIDTH: typeof import("../src/psychoscript/ui/session-header.js").PREVIEW_BAR_WIDTH;
let releasePeakTimer: typeof import("../src/psychoscript/ui/session-header.js").releasePeakTimer;

beforeAll(async () => {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === HOST_LIBRARY) return hostLibrary;
    return load.call(this, request, parent, isMain);
  };
  restoreHostLibrary = () => {
    loader._load = load;
  };
  ({ renderSessionHeader, ringSweep, barSegments, PREVIEW_BAR_WIDTH, releasePeakTimer } =
    await import("../src/psychoscript/ui/session-header.js"));
});

afterAll(() => {
  restoreHostLibrary();
});

afterEach(() => {
  vi.useRealTimers();
});

/* Fixtures ------------------------------------------------------------------ */

let rowSeq = 0;

function percentRow(label: string, used: number): QuotaCardRow {
  rowSeq += 1;
  return {
    rowId: `row-${rowSeq}`,
    label,
    kind: "percent",
    resultType: "rate_limit",
    percentUsed: used,
    percentRemaining: 100 - used,
  };
}

function card(
  fields: Partial<ProviderCard> & { cardId: string; rows: QuotaCardRow[] },
): ProviderCard {
  return {
    providerId: fields.cardId,
    providerLabel: fields.cardId,
    labelSource: "provider",
    errors: [],
    ...fields,
  } as ProviderCard;
}

function ref(rowId: string, slot: PrimaryQuotaWindowRef["slot"]): PrimaryQuotaWindowRef {
  return { rowId, slot };
}

/** One card with one ring at `used` percent, so its remaining share is known. */
function ringCard(id: string, used: number): ProviderCard {
  const row = percentRow("5h", used);
  return card({
    cardId: id,
    providerLabel: id,
    rows: [row],
    primaryQuotaWindows: [ref(row.rowId, 0)],
  });
}

/* The harness --------------------------------------------------------------- */

/** `View`, minus the drawing: one node per memo key, rebuilt when the version moves. */
function createFakeView() {
  const memos = new Map<string, { version: unknown; node: unknown }>();
  return {
    dark: false,
    reducedMotion: false,
    Memo(key: string, version: unknown, build: () => unknown) {
      const previous = memos.get(key);
      if (previous !== undefined && previous.version === version) return previous.node;
      const node = build();
      memos.set(key, { version, node });
      return node;
    },
    Handler(callback: unknown) {
      return callback;
    },
  };
}

function createHarness(
  cards: ProviderCard[],
  fields: {
    temporal?: TemporalStatusSnapshot;
    /** False makes the settings read answer nothing, as a failed first read does. */
    settings?: boolean;
    /** Settings values override the defaults (for example greySessionHeaderUsage). */
    values?: SettingsSnapshot["values"];
    /** The quota read's last attempt failed while the answer it had is kept. */
    failure?: ReadFailure;
  } = {},
) {
  const snapshot = {
    providers: { cards },
    ...(fields.temporal ? { temporal: fields.temporal } : {}),
  };
  let redraws = 0;
  const reads = {
    quota: {
      ensure: () => undefined,
      data: () => snapshot,
      failure: () => fields.failure,
      version: () => "quota-1",
    },
    settings: {
      ensure: () => undefined,
      data: () =>
        fields.settings === false
          ? undefined
          : ({
              revision: "rev-1",
              pathLabel: "/workspace/settings.json",
              values: fields.values ?? {},
              sources: {},
              writable: [],
              dashboard: { port: 0, url: "http://127.0.0.1:0/" },
              visibility: { hiddenCards: [], hiddenRows: [] },
              import: { available: false, issues: [] },
              issues: [],
            } as never),
      failure: () => undefined,
      version: () => "settings-1",
    },
  };
  const surface = {
    reads,
    sessions: { Routed: () => ({ id: "ses_1" }), Open: () => [{ id: "ses_1" }] },
    zoneOf: () => () => 0,
    fire: () => {
      redraws += 1;
    },
    revealPanel: () => undefined,
  } as unknown as Surface;
  const view = createFakeView();
  return {
    surface,
    redraws: () => redraws,
    draw(props: { compact?: boolean; active?: boolean } = {}) {
      return renderSessionHeader(surface, view, { sessionId: "ses_1", ...props } as never);
    },
  };
}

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

/** Every node of one kind, in draw order. */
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

/** The props a node was built with, merged from its object arguments. */
function propsOf(node: FakeNode): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const arg of node.args) {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg) || isNode(arg)) continue;
    Object.assign(merged, arg);
  }
  return merged;
}

/** Every `ui.text` string in a tree, in draw order. */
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

/** The shapes one token's canvas was given. */
function shapesOf(tree: unknown): Record<string, unknown>[] {
  const canvas = nodesOf(tree, "canvas")[0];
  if (canvas === undefined) throw new Error("the strip drew no canvas");
  const props = propsOf(canvas);
  return (props.shapes ?? []) as Record<string, unknown>[];
}

/* The token ----------------------------------------------------------------- */

describe("the session header's tokens", () => {
  it("sweeps each arc by its row's percentage, from 12 o'clock", () => {
    // The geometry is v1.4.0's `pathLength="100"` dasharray on a circle rotated
    // -90°: a share of the whole turn, clockwise from the top.
    expect(ringSweep(0)).toBe(0);
    expect(ringSweep(50)).toBeCloseTo(Math.PI);
    expect(ringSweep(100)).toBeCloseTo(Math.PI * 2);
    // A provider can report outside the range; the arc still stays a ring.
    expect(ringSweep(-10)).toBe(0);
    expect(ringSweep(140)).toBeCloseTo(Math.PI * 2);

    // Remaining mode with 40% used draws a 60% arc, after the track circle.
    const shapes = shapesOf(createHarness([ringCard("anthropic", 40)]).draw());
    expect(shapes.map((shape) => shape.kind)).toEqual(["circle", "arc"]);
    const [track, arc] = shapes;
    expect(track?.stroke).toBe("#49494999");
    expect(track?.strokeWidth).toBe(2);
    expect(arc?.startAngle).toBeCloseTo(-Math.PI / 2);
    const sweep = (arc?.endAngle as number) - (arc?.startAngle as number);
    expect(sweep).toBeCloseTo(ringSweep(60));
    expect(arc?.cap).toBe("butt");
  });

  it("greys ring arcs only when greySessionHeaderUsage is on", () => {
    const cards = [ringCard("healthy", 40), ringCard("warning", 75), ringCard("critical", 95)];
    const arcStrokes = (tree: unknown) =>
      nodesOf(tree, "canvas").flatMap((canvas) =>
        ((propsOf(canvas).shapes ?? []) as Record<string, unknown>[])
          .filter((shape) => shape.kind === "arc")
          .map((shape) => shape.stroke),
      );

    expect(arcStrokes(createHarness(cards).draw())).toEqual(["#72d78c", "#f4d585", "#f2827f"]);
    // The dashboard switch is independent: only the header switch greys the rings.
    expect(
      arcStrokes(createHarness(cards, { values: { greyDashboardUsage: true } }).draw()),
    ).toEqual(["#72d78c", "#f4d585", "#f2827f"]);
    expect(
      arcStrokes(createHarness(cards, { values: { greySessionHeaderUsage: true } }).draw()),
    ).toEqual(["#8c8c8c", "#bdbdbd", "#fafafa"]);
  });

  it("draws the mark at the centre, smaller inside rings", () => {
    const ringed = nodesOf(createHarness([ringCard("anthropic", 40)]).draw(), "image");
    expect(propsOf(ringed[0] as FakeNode).w).toBe(10);
    expect(propsOf(ringed[0] as FakeNode).h).toBe(10);

    const bare = nodesOf(
      createHarness([
        card({ cardId: "mistral", providerLabel: "Mistral", rows: [percentRow("Quota", 5)] }),
      ]).draw(),
      "image",
    );
    expect(propsOf(bare[0] as FakeNode).w).toBe(13);
  });

  it("dots a token only for a Peak now or within the hour", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(POLLED_AT_MS));
    const temporal: TemporalStatusSnapshot = {
      generatedAtMs: POLLED_AT_MS,
      snapshot: { revision: "pinned-1", generatedAtMs: POLLED_AT_MS },
      providers: [
        {
          providerId: "anthropic",
          providerLabel: "Anthropic",
          discovered: true,
          phase: "peak",
          models: [{ modelId: "claude-opus", state: "peak", intervals: [] }],
          holidays: [],
        },
        {
          providerId: "zai",
          providerLabel: "Z.ai",
          discovered: true,
          phase: "offpeak",
          models: [
            {
              modelId: "glm-4.6",
              state: "offpeak",
              intervals: [],
              nextChangeAtMs: POLLED_AT_MS + 42 * 60_000,
              nextState: "peak",
            },
          ],
          holidays: [],
        },
      ],
    };
    const cards = [ringCard("anthropic", 20), ringCard("zai", 20), ringCard("openai", 20)];
    const tree = createHarness(cards, { temporal }).draw();
    const fills = nodesOf(tree, "box")
      .map((node) => propsOf(node).fill)
      .filter((fill): fill is string => typeof fill === "string");

    // Red inside a Peak, amber when one starts within the hour, and no dot at
    // all for a provider the answer does not classify.
    expect(fills).toContain("#f17471");
    expect(fills).toContain("#f4cf74");
    expect(fills.filter((fill) => fill === "#f17471" || fill === "#f4cf74")).toHaveLength(2);
    expect(nodesOf(tree, "box").filter((node) => propsOf(node).radius === 3)).toHaveLength(2);

    // Grey header usage changes only the rings; the Peak dot keeps its own ink.
    const greyTree = createHarness(cards, {
      temporal,
      values: { greySessionHeaderUsage: true },
    }).draw();
    const greyRings = nodesOf(greyTree, "canvas").flatMap((canvas) =>
      ((propsOf(canvas).shapes ?? []) as Record<string, unknown>[])
        .filter((shape) => shape.kind === "arc")
        .map((shape) => shape.stroke),
    );
    expect(greyRings).toEqual(["#8c8c8c", "#8c8c8c", "#8c8c8c"]);
    const greyFills = nodesOf(greyTree, "box")
      .map((node) => propsOf(node).fill)
      .filter((fill): fill is string => typeof fill === "string");
    expect(greyFills).toContain("#f17471");
    expect(greyFills).toContain("#f4cf74");
    expect(greyFills.filter((fill) => fill === "#f17471" || fill === "#f4cf74")).toHaveLength(2);
  });

  it("keeps three tokens and counts the rest only when compact", () => {
    const cards = [
      ringCard("a", 10),
      ringCard("b", 20),
      ringCard("c", 30),
      ringCard("d", 40),
      ringCard("e", 50),
    ];

    const full = createHarness(cards).draw();
    expect(nodesOf(full, "canvas")).toHaveLength(5);
    expect(textsOf(full)).not.toContain("+2");

    const compact = createHarness(cards).draw({ compact: true });
    expect(nodesOf(compact, "canvas")).toHaveLength(3);
    expect(textsOf(compact)).toContain("+2");

    // The count turns light on hover: the chip is a hover group and the text
    // reads its colour, which is the only per-child hover the host offers.
    const chip = nodesOf(compact, "box").find((node) => propsOf(node).key === "quota-overflow");
    expect(propsOf(chip as FakeNode).hoverGroup).toBe(true);
    const count = nodesOf(compact, "text").find((node) => node.args[0] === "+2");
    expect(count?.args[1]).toMatchObject({ hoverGroupColor: "#f0f0f0" });
  });

  it("draws no token for a stale or failing card", () => {
    const fresh = ringCard("anthropic", 20);
    const stale = { ...ringCard("google", 30), stale: true as const };
    const failing = {
      ...ringCard("openai", 40),
      errors: [{ label: "Quota", message: "The plan read timed out." }],
    };
    expect(nodesOf(createHarness([fresh, stale, failing]).draw(), "canvas")).toHaveLength(1);
  });

  it("draws 1.4.0's two bar segments, with its gap shrinking at the ends", () => {
    // At rest the gap is the full 3 px and the two halves are equal.
    expect(barSegments(0)).toEqual({ gap: 0, fill: 0 });
    const half = barSegments(50);
    expect(half.gap).toBe(3);
    expect(half.fill).toBeCloseTo(PREVIEW_BAR_WIDTH / 2 - 1.5);
    expect(barSegments(100)).toEqual({ gap: 0, fill: PREVIEW_BAR_WIDTH });

    // Near 0% the gap is half the fill, so a sliver stays visible rather than
    // collapsing into the track...
    const position = PREVIEW_BAR_WIDTH * 0.01;
    const sliver = barSegments(1);
    expect(sliver.gap).toBeCloseTo(position / 2);
    expect(sliver.fill).toBeCloseTo(position - position / 4);
    // ...and near 100% it is half of what is left, so the last percent still
    // shows a track.
    const almost = barSegments(99);
    expect(almost.gap).toBeCloseTo(position / 2);
    expect(almost.fill).toBeCloseTo(PREVIEW_BAR_WIDTH - position - position / 4);
  });

  it("draws nothing until the settings answer arrives", () => {
    // 1.4.0's view was empty until settings and preferences were read
    // (`74e8fcfd:src/native/session-header-source.ts:92-96`): with the defaults
    // the wrong percent mode and cards the reader hid would flash.
    expect(createHarness([ringCard("anthropic", 20)], { settings: false }).draw()).toBeNull();
  });

  it("keeps a held answer's tokens when a re-read fails", () => {
    const harness = createHarness([ringCard("anthropic", 20), ringCard("zai", 30)], {
      failure: TIMED_OUT,
    });
    const tree = harness.draw();

    // "A read error alone does not invalidate an otherwise fresh snapshot"
    // (`74e8fcfd:src/native/session-header-source.ts:104-112`): both tokens
    // stay, and no alert mark replaces them.
    expect(nodesOf(tree, "canvas")).toHaveLength(2);
    expect(tree).not.toBeNull();
    expect(JSON.stringify(tree)).not.toContain("quota-failed");
  });

  it("waits for the next Peak boundary, redraws once, and re-arms", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(POLLED_AT_MS));
    const temporal: TemporalStatusSnapshot = {
      generatedAtMs: POLLED_AT_MS,
      snapshot: { revision: "pinned-1", generatedAtMs: POLLED_AT_MS },
      providers: [
        {
          providerId: "zai",
          providerLabel: "Z.ai",
          discovered: true,
          phase: "offpeak",
          models: [
            {
              modelId: "glm-4.6",
              state: "offpeak",
              intervals: [
                {
                  startMs: POLLED_AT_MS + 42 * MINUTE_MS,
                  endMs: POLLED_AT_MS + 102 * MINUTE_MS,
                  phase: "peak",
                },
                {
                  startMs: POLLED_AT_MS + 102 * MINUTE_MS,
                  endMs: POLLED_AT_MS + 200 * MINUTE_MS,
                  phase: "offpeak",
                },
              ],
              nextChangeAtMs: POLLED_AT_MS + 42 * MINUTE_MS,
              nextState: "peak",
            },
          ],
          holidays: [],
        },
      ],
    };
    const harness = createHarness([ringCard("zai", 20)], { temporal });
    const ink = (tree: unknown) => {
      const dot = nodesOf(tree, "box").find((node) => propsOf(node).radius === 3);
      return dot === undefined ? undefined : propsOf(dot).fill;
    };

    // Within the hour: amber, and one timer for the start.
    expect(ink(harness.draw())).toBe("#f4cf74");
    expect(vi.getTimerCount()).toBe(1);

    // An inactive session view shares the timer and does not take it away.
    harness.draw({ active: false });
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(42 * MINUTE_MS);
    expect(harness.redraws()).toBe(1);
    expect(Date.now()).toBe(POLLED_AT_MS + 42 * MINUTE_MS);

    // No new data, but the clock passed the boundary: the redraw reads
    // `Date.now()` again and the interval now covers it, so the dot is red.
    expect(ink(harness.draw())).toBe("#f17471");
    // And the one timer now waits for the Peak's end.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("releases its timer with the window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(POLLED_AT_MS));
    const harness = createHarness([ringCard("zai", 20)], {
      temporal: {
        generatedAtMs: POLLED_AT_MS,
        snapshot: { revision: "pinned-1", generatedAtMs: POLLED_AT_MS },
        providers: [
          {
            providerId: "zai",
            providerLabel: "Z.ai",
            discovered: true,
            phase: "offpeak",
            models: [
              {
                modelId: "glm-4.6",
                state: "offpeak",
                intervals: [],
                nextChangeAtMs: POLLED_AT_MS + 42 * MINUTE_MS,
                nextState: "peak",
              },
            ],
            holidays: [],
          },
        ],
      },
    });
    harness.draw();
    expect(vi.getTimerCount()).toBe(1);

    releasePeakTimer(harness.surface);
    expect(vi.getTimerCount()).toBe(0);
  });
});
