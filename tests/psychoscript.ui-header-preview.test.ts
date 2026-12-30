/**
 * The session header's combined preview, rendered without a DOM.
 *
 * A Psychoscript render is a tree of host nodes, so the popover v1.4.0 opened
 * from the strip is testable as data: the fake `@opencode/ui` records what the
 * render asked the host to draw, and the render is the real module. What is
 * pinned here is the restoration itself.
 *
 * One surface for the whole strip: one `ui.tooltip` whose trigger is the marks
 * row, opened by the host's own hover with no forced state of the plugin's
 * (`plugin_host/ui/tooltip.rs:293-381`). Every eligible card is listed, with
 * the rows the rings have no track for, in the strip's own order; a stale card,
 * a failing card, a card with no meaningful percentage row and a hidden card
 * are not listed, which is v1.4.0's own rule
 * (`74e8fcfd:src/native/session-header-model.ts:495-529`). A mark still opens
 * the panel, once.
 */
import Module from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  ProviderCard,
  QuotaCardRow,
  QuotaSnapshot,
  SettingsSnapshot,
} from "../src/contracts/dashboard.js";
import type { TemporalProviderStatus } from "../src/contracts/temporal.js";
import type { ReadFailure } from "../src/psychoscript/data/rpc.js";
import type { Surface } from "../src/psychoscript/ui/surface.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* The failure the strip has to answer for ----------------------------------- */

/** One failed read, as the RPC seam reports it. */
const TIMED_OUT: ReadFailure = {
  kind: "timeout",
  status: 0,
  message: "The server did not answer in time.",
};

/* The fake view ------------------------------------------------------------- */

/**
 * `View`, minus the drawing: one node per memo key, rebuilt when the version
 * moves. A memo's node is recorded as a `memo` wrapper so a test can tell what
 * was built inside one.
 */
function createFakeView() {
  const memos = new Map<string, { version: unknown; node: unknown }>();
  return {
    dark: false,
    reducedMotion: false,
    Memo(key: string, version: unknown, build: () => unknown) {
      const previous = memos.get(key);
      if (previous !== undefined && previous.version === version) return previous.node;
      const node = { kind: "memo", args: [key, build()] };
      memos.set(key, { version, node });
      return node;
    },
    Handler(callback: unknown) {
      return callback;
    },
  };
}

/* Fixtures ------------------------------------------------------------------ */

const POLLED_AT_MS = 1_700_000_000_000;
const MINUTE_MS = 60_000;

let rowSeq = 0;

/** One percent row, both directions given so either display mode agrees. */
function percentRow(label: string, used: number, extra: Partial<QuotaCardRow> = {}): QuotaCardRow {
  rowSeq += 1;
  return {
    rowId: `row-${rowSeq}`,
    label,
    kind: "percent",
    resultType: "rate_limit",
    percentUsed: used,
    percentRemaining: 100 - used,
    ...extra,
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

const FIVE_HOUR = percentRow("5h", 20, { countdown: "3h 10m" });
const WEEKLY = percentRow("Weekly", 75);
const AUXILIARY = percentRow("Monthly Usage Credits", 10);
const ZERO_RING_QUOTA = percentRow("Quota", 5, { countdown: "12d", resultType: "quota" });
const BALANCE = {
  rowId: "balance",
  label: "Balance",
  kind: "quantity",
  resultType: "balance",
  quantity: { decimal: "12.50", unit: { kind: "currency", code: "USD" } },
} as QuotaCardRow;

const CLAUDE = card({
  cardId: "anthropic",
  providerId: "anthropic",
  providerLabel: "Claude",
  planLabel: "Max",
  accountLabel: "[Claude] (work)",
  rows: [FIVE_HOUR, WEEKLY, AUXILIARY],
  primaryQuotaWindows: [
    { rowId: FIVE_HOUR.rowId, slot: 0 },
    { rowId: WEEKLY.rowId, slot: 1 },
  ],
});
const ZAI = card({
  cardId: "zai",
  providerId: "zai",
  providerLabel: "Z.ai",
  // A login named after its own provider: the preview must not say it twice.
  accountLabel: "[Z.ai] (Z.ai)",
  rows: [ZERO_RING_QUOTA],
});
const BROKEN = card({
  cardId: "openai",
  providerId: "openai",
  providerLabel: "OpenAI",
  rows: [percentRow("Monthly", 30)],
  errors: [{ label: "Quota", message: "The plan read timed out." }],
});
const STALE = card({
  cardId: "google",
  providerId: "google",
  providerLabel: "Google",
  rows: [percentRow("Daily", 30)],
  stale: true,
});
const CREDITS_ONLY = card({
  cardId: "mistral",
  providerId: "mistral",
  providerLabel: "Mistral",
  rows: [BALANCE],
});
const HIDDEN = card({
  cardId: "cursor",
  providerId: "cursor",
  providerLabel: "Cursor",
  rows: [percentRow("Monthly", 12)],
});

const CARDS = [CLAUDE, ZAI, BROKEN, STALE, CREDITS_ONLY, HIDDEN];

const QUOTA: QuotaSnapshot = {
  generatedAtMs: POLLED_AT_MS,
  stale: false,
  timeZone: "UTC",
  providers: {
    polledAtMs: POLLED_AT_MS,
    enabledProviders: "auto",
    cards: CARDS,
  },
  temporal: {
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
            nextChangeAtMs: POLLED_AT_MS + 42 * MINUTE_MS,
            nextState: "peak",
            intervals: [],
          },
        ],
        holidays: [],
      },
    ],
  },
};

const SETTINGS: SettingsSnapshot = {
  revision: "rev-1",
  pathLabel: "/workspace/settings.json",
  values: {},
  sources: {},
  writable: [],
  dashboard: { port: 0, url: "http://127.0.0.1:0/" },
  visibility: { hiddenCards: ["cursor"], hiddenRows: [] },
  import: { available: false, issues: [] },
  issues: [],
};

/* The harness --------------------------------------------------------------- */

const HOST_LIBRARY = "@opencode/ui";

/**
 * The fixture's `@opencode/ui`, plus the members only the header draws with:
 * the canvas that carries the rings and the image that carries a mark.
 */
const hostLibrary = {
  ...hostUi,
  canvas: (...args: unknown[]) => ({ kind: "canvas", args }),
  image: (...args: unknown[]) => ({ kind: "image", args }),
};

let restoreHostLibrary: () => void;
let renderSessionHeader: typeof import("../src/psychoscript/ui/session-header.js").renderSessionHeader;
let barSegments: typeof import("../src/psychoscript/ui/session-header.js").barSegments;
let PREVIEW_BAR_WIDTH: typeof import("../src/psychoscript/ui/session-header.js").PREVIEW_BAR_WIDTH;
let headerTokens: typeof import("../src/psychoscript/ui/model.js").headerTokens;
let peakText: typeof import("../src/psychoscript/ui/model.js").peakText;
let previewCards: typeof import("../src/psychoscript/ui/model.js").previewCards;
let previewPeakText: typeof import("../src/psychoscript/ui/model.js").previewPeakText;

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
  ({ renderSessionHeader, barSegments, PREVIEW_BAR_WIDTH } = await import(
    "../src/psychoscript/ui/session-header.js"
  ));
  ({ headerTokens, peakText, previewCards, previewPeakText } = await import(
    "../src/psychoscript/ui/model.js"
  ));
});

afterAll(() => {
  restoreHostLibrary();
});

afterEach(() => {
  vi.useRealTimers();
});

/** One surface whose reads answer at once, and whose writes are recorded. */
function createHarness(
  fields: {
    quota?: Partial<QuotaSnapshot>;
    /** Settings values override the defaults (for example percentDisplayMode). */
    values?: SettingsSnapshot["values"];
    /** The quota read's last attempt failed, keeping the answer it had. */
    failure?: ReadFailure;
    active?: boolean;
    sessions?: string[];
  } = {},
) {
  const quota: QuotaSnapshot = { ...QUOTA, ...(fields.quota ?? {}) };
  let redraws = 0;
  const panels: { panelId: string; sessionId?: string }[] = [];
  // The sessions the fake host draws a header for: the routed one, then the tabs
  // it keeps mounted (`Sessions.Routed()`, `Sessions.Open()`).
  let drawn = fields.sessions ?? ["ses_1"];
  const reads = {
    quota: {
      ensure: () => undefined,
      data: () => quota,
      failure: () => fields.failure,
      version: () => "quota-1",
    },
    settings: {
      ensure: () => undefined,
      data: () => ({ ...SETTINGS, values: fields.values ?? {} }),
      failure: () => undefined,
      version: () => "settings-1",
    },
  };
  const surface = {
    reads,
    sessions: {
      Routed: () => (drawn[0] === undefined ? null : { id: drawn[0] }),
      Open: () => drawn.map((id) => ({ id })),
    },
    // `ZoneOffset` is a lookup, not a value: UTC everywhere here.
    zoneOf: () => () => 0,
    fire: () => {
      redraws += 1;
    },
    revealPanel: (sessionId?: string) => {
      panels.push({ panelId: "dashboard", sessionId });
    },
  } as unknown as Surface;
  const view = createFakeView();
  return {
    surface,
    view,
    redraws: () => redraws,
    panels: () => [...panels],
    draw(props: { sessionId?: string; compact?: boolean; active?: boolean } = {}) {
      return renderSessionHeader(surface, view, { sessionId: "ses_1", ...props } as never);
    },
    /** The host routes another session, or reopens this one. */
    draws(next: string[]) {
      drawn = next;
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

/**
 * The props a node was built with.
 *
 * `ui.*` takes either `(props, children)` or `(style, props, children)`, and the
 * fixture records both the way the host receives them: every object argument
 * that is not itself a node is one of the two prop slots.
 */
function propsOf(node: FakeNode): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const arg of node.args) {
    if (typeof arg !== "object" || arg === null || Array.isArray(arg) || isNode(arg)) continue;
    Object.assign(merged, arg);
  }
  return merged;
}

/** The node whose props carry `key`. */
function keyed(tree: unknown, kind: string, key: string): FakeNode {
  const match = nodesOf(tree, kind).find((node) => propsOf(node).key === key);
  if (match === undefined) throw new Error(`no ${kind} keyed "${key}" in the rendered tree`);
  return match;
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

/** The strip's one combined preview: the tooltip around the marks. */
function previewTooltip(tree: unknown): FakeNode {
  return keyed(tree, "tooltip", "tip-quota-preview");
}

/** The preview's content: the tooltip's second child. */
function previewBodyOf(tree: unknown): unknown {
  const children = previewTooltip(tree).args[1];
  return Array.isArray(children) ? children[1] : undefined;
}

/** The marks row: the tooltip's trigger, inside its Escape frame. */
function marksRow(tree: unknown): FakeNode {
  return keyed(tree, "row", "quota-marks");
}

/** Every row whose accessible name mentions `needle`, in draw order. */
function rowsNamed(tree: unknown, needle: string): FakeNode[] {
  return nodesOf(tree, "row").filter((node) => String(propsOf(node).label ?? "").includes(needle));
}

/** Fire one handler the render attached, as the host would. */
function fire(node: FakeNode, name: string, event: Record<string, unknown>): void {
  const handler = propsOf(node)[name];
  if (typeof handler !== "function") throw new Error(`${node.kind} has no ${name}`);
  (handler as (value: Record<string, unknown>) => void)(event);
}

/* The combined preview's content -------------------------------------------- */

describe("the session header's combined preview", () => {
  it("lists every eligible card, with the rows the rings have no track for", () => {
    const harness = createHarness();
    const tree = harness.draw();

    const texts = textsOf(previewBodyOf(tree));
    // v1.4.0's eligibility, ported: the hidden card, the failing card, the stale
    // card and the card with no percentage row are not listed.
    expect(texts).toContain("Claude");
    expect(texts).toContain("Z.ai");
    expect(texts).not.toContain("Cursor");
    expect(texts).not.toContain("OpenAI");
    expect(texts).not.toContain("Google");
    expect(texts).not.toContain("Mistral");

    // Every percentage row, in card order: the two the rings draw and the
    // auxiliary credit they deliberately do not.
    expect(texts).toContain("5h");
    expect(texts).toContain("Weekly");
    expect(texts).toContain("Monthly Usage Credits");
    // The zero-ring card keeps its section: no ring is not an empty quota.
    expect(texts).toContain("Quota");
    // The reset context and the figures come from the shared row projection.
    expect(texts).toContain("Resets in 3h 10m");
    expect(texts).toContain("Resets in 12d");
    // Percent columns carry both directions; the reader's mode picks one.
    expect(texts).toContain("80% remaining");
    expect(texts).toContain("25% remaining");
  });

  it("draws the plan, the disambiguating account and the payload's own phase", () => {
    // The strip measures Peak against the current time; pin it to the poll.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(POLLED_AT_MS));
    const harness = createHarness();
    const texts = textsOf(previewBodyOf(harness.draw()));

    expect(texts).toContain("Max");
    // One stored login is named after its provider: the preview says it once.
    expect(texts).toContain("work");
    expect(texts.filter((text) => text === "Z.ai")).toHaveLength(1);
    // The temporal half of the same answer: the evaluated phase, and the
    // transition the payload names, counted from now.
    expect(texts).toContain("Peak now");
    expect(texts).toContain("Peak in 42m");
  });

  it("bars each row at its own share of the track, in its severity's ink", () => {
    const harness = createHarness();
    const tree = previewBodyOf(harness.draw());
    const bars = nodesOf(tree, "row").filter((node) =>
      String(propsOf(node).key ?? "").startsWith("bar-"),
    );

    // One two-segment bar per row, in card order: the fill's width and the gap
    // are 1.4.0's geometry for that row's percentage.
    expect(bars).toHaveLength(4);
    const drawn = bars.map((node) => {
      const elements = nodesOf(node, "box");
      return { gap: propsOf(node).gap, fill: propsOf(elements[0] as FakeNode).w };
    });
    expect(drawn).toEqual([80, 25, 90, 95].map((percent) => barSegments(percent)));

    // The tone is 1.4.0's own bar ink: one row of 75% used is the warning band
    // and the rest are healthy; the remainder is the neutral track.
    const fills = nodesOf(tree, "box").map((node) => propsOf(node).fill);
    expect(fills).toContain("#f4d585");
    expect(fills).toContain("#72d78c");
    expect(fills.filter((fill) => fill === "#494949")).toHaveLength(4);
  });

  it("greys preview values and bars only when greySessionHeaderUsage is on", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(POLLED_AT_MS));
    const critical = percentRow("Critical", 95);
    const paced = percentRow("Paced", 20, { pacePercent: 25 });
    const quota = {
      providers: {
        ...QUOTA.providers,
        cards: [
          CLAUDE,
          ZAI,
          card({
            cardId: "critical",
            providerId: "critical",
            providerLabel: "Critical",
            rows: [critical, paced],
          }),
        ],
      },
      temporal: QUOTA.temporal,
    };
    const fillsOf = (tree: unknown) =>
      nodesOf(tree, "box")
        .map((node) => propsOf(node).fill)
        .filter((fill): fill is string => typeof fill === "string");
    const textColorsOf = (tree: unknown) =>
      nodesOf(tree, "text")
        .map((node) => propsOf(node).color)
        .filter((color): color is string => typeof color === "string");

    const body = previewBodyOf(
      createHarness({ quota, values: { greySessionHeaderUsage: true } }).draw(),
    );
    expect(textColorsOf(body)).toEqual(expect.arrayContaining(["#a3a3a3", "#cfcfcf", "#fafafa"]));
    // The Peak text keeps its temporal ink in grey mode.
    expect(textColorsOf(body)).toContain("#f17471");
    expect(textColorsOf(body)).toContain("#f4cf74");
    const fills = fillsOf(body);
    expect(fills).toEqual(expect.arrayContaining(["#8c8c8c", "#bdbdbd", "#fafafa"]));
    // Tracks and the pace mark stay as they are.
    expect(fills).toContain("#494949");
    expect(fills).toContain("#232323");
    expect(fills).toContain("#c7c7c7");
    expect(fills).not.toContain("#72d78c");
    expect(fills).not.toContain("#f4d585");
    expect(fills).not.toContain("#f2827f");

    // The dashboard switch alone leaves the header preview identical to default.
    const defaultBody = previewBodyOf(createHarness({ quota }).draw());
    const colorfulBody = previewBodyOf(
      createHarness({ quota, values: { greyDashboardUsage: true } }).draw(),
    );
    expect(JSON.stringify(colorfulBody)).toBe(JSON.stringify(defaultBody));
    expect(fillsOf(colorfulBody)).toEqual(
      expect.arrayContaining(["#72d78c", "#f4d585", "#f2827f"]),
    );
    expect(fillsOf(colorfulBody)).not.toContain("#8c8c8c");
    expect(textColorsOf(colorfulBody)).toEqual(
      expect.arrayContaining(["#6bd586", "#f4cf74", "#f17471"]),
    );
    expect(textColorsOf(colorfulBody)).not.toContain("#a3a3a3");
  });

  it("draws the even-use pace mark on preview bars at the displayed-bar offset and omits it when absent", () => {
    const paced = percentRow("5h", 20, { pacePercent: 25 });
    const unpaced = percentRow("Weekly", 40);
    const pacedCard = card({
      cardId: "paced",
      providerId: "paced",
      providerLabel: "Paced",
      rows: [paced, unpaced],
    });
    const quota = { providers: { ...QUOTA.providers, cards: [pacedCard] } };
    const paceBox = (tree: unknown, rowId: string) =>
      nodesOf(tree, "box").find((node) => propsOf(node).key === `pace-${rowId}`);

    const paceMark = (tree: unknown, rowId: string) =>
      nodesOf(tree, "box").find((node) => propsOf(node).key === `pace-mark-${rowId}`);

    // Remaining mode (default): 100 - 25 = 75% of 358 px = round(268.5) = 269
    // centered; the 4 px outer box starts at 269 - 2 = 267.
    const remainingTree = previewBodyOf(createHarness({ quota }).draw());
    const remaining = paceBox(remainingTree, paced.rowId);
    expect(remaining).toBeDefined();
    expect(propsOf(remaining as FakeNode)).toMatchObject({
      w: 4,
      h: "full",
      radius: 1,
      fill: "#232323",
      pin: { left: 267, top: 0 },
    });
    expect(propsOf(remaining as FakeNode).role).toBeUndefined();
    expect(propsOf(remaining as FakeNode).label).toBeUndefined();
    // The white core spans the bar's full height: no top or bottom border to
    // round off-center, only the 1 px side gaps.
    expect(propsOf(paceMark(remainingTree, paced.rowId) as FakeNode)).toMatchObject({
      w: 2,
      h: 4,
      radius: 1,
      fill: "#c7c7c7",
      pin: { left: 1, top: 0 },
    });
    expect(paceBox(remainingTree, unpaced.rowId)).toBeUndefined();
    expect(paceMark(remainingTree, unpaced.rowId)).toBeUndefined();

    // Used mode: the elapsed share itself, 25% of 358 px = round(89.5) = 90
    // centered; the 4 px outer box starts at 90 - 2 = 88.
    const usedTree = previewBodyOf(
      createHarness({ quota, values: { percentDisplayMode: "used" } }).draw(),
    );
    expect(propsOf(paceBox(usedTree, paced.rowId) as FakeNode).pin).toEqual({ left: 88, top: 0 });

    // Carried unchanged on the preview row view; absent rows carry no field.
    const view = previewCards(
      { providers: { cards: [pacedCard] } },
      { percentMode: "used", detailed: true },
      [],
      [],
      POLLED_AT_MS,
    );
    expect(view[0]?.rows[0]?.pacePercent).toBe(25);
    expect(view[0]?.rows[1]).not.toHaveProperty("pacePercent");
  });

  it("clamps the native pace mark inside the preview bar at the edges", () => {
    const atStart = percentRow("Start", 10, { pacePercent: 100 });
    const atEnd = percentRow("End", 10, { pacePercent: 0 });
    const edgeCard = card({
      cardId: "edges",
      providerId: "edges",
      providerLabel: "Edges",
      rows: [atStart, atEnd],
    });
    const tree = previewBodyOf(
      createHarness({ quota: { providers: { ...QUOTA.providers, cards: [edgeCard] } } }).draw(),
    );
    const leftOf = (rowId: string) => {
      const node = nodesOf(tree, "box").find(
        (candidate) => propsOf(candidate).key === `pace-${rowId}`,
      );
      return (propsOf(node as FakeNode).pin as { left: number }).left;
    };
    // Remaining mode: pace 100 sits at 0%; pace 0 would sit at 358 px, clamped
    // to 358 - 4 so the 4 px outer box stays inside the bar.
    expect(leftOf(atStart.rowId)).toBe(0);
    expect(leftOf(atEnd.rowId)).toBe(PREVIEW_BAR_WIDTH - 4);
  });

  it("leaves ring shapes unchanged when a ring row carries a pace mark", () => {
    const paced = percentRow("5h", 20, { pacePercent: 25 });
    const ringed = card({
      cardId: "anthropic",
      providerId: "anthropic",
      providerLabel: "Anthropic",
      rows: [paced],
      primaryQuotaWindows: [{ rowId: paced.rowId, slot: 0 }],
    });
    const tree = createHarness({
      quota: { providers: { ...QUOTA.providers, cards: [ringed] } },
    }).draw();
    const canvases = nodesOf(tree, "canvas");
    const shapes = (propsOf(canvases[0] as FakeNode).shapes ?? []) as Record<string, unknown>[];
    expect(shapes.map((shape) => shape.kind)).toEqual(["circle", "arc"]);
    expect(
      nodesOf(previewBodyOf(tree), "box").some(
        (node) => propsOf(node).key === `pace-${paced.rowId}`,
      ),
    ).toBe(true);
  });

  it("honours the visibility override the settings file carries", () => {
    const cards = previewCards(
      {
        providers: {
          cards: [CLAUDE, ZAI],
        },
        temporal: QUOTA.temporal,
      },
      {
        percentMode: "used",
        detailed: true,
        temporalProviderOverrides: { anthropic: false },
      },
      [],
      [],
      POLLED_AT_MS,
    );

    // Anthropic is overridden off, so its card keeps no peak text; Z.ai keeps
    // the transition the payload names.
    expect(cards[0]?.peakText).toBeUndefined();
    expect(cards[1]?.peakText).toBe("Peak in 42m");
  });

  it("opens no preview over a stale quota answer", () => {
    const preferences = { percentMode: "used" as const, detailed: true };
    const providers = { cards: [CLAUDE, ZAI] };

    // The same cards, one answer fresh and one last-known: v1.4.0 built no
    // preview card over a stale answer at all, so nothing here is dressed as
    // this poll's figures (`74e8fcfd:src/native/session-header-model.ts:539`).
    expect(
      previewCards({ providers, temporal: QUOTA.temporal }, preferences, [], [], POLLED_AT_MS),
    ).toHaveLength(2);
    expect(
      previewCards(
        { stale: true, providers, temporal: QUOTA.temporal },
        preferences,
        [],
        [],
        POLLED_AT_MS,
      ),
    ).toEqual([]);
  });

  it("keeps the preview when a failed refresh keeps the answer", () => {
    const harness = createHarness({ failure: TIMED_OUT });
    const tree = harness.draw();

    // "A read error alone does not invalidate an otherwise fresh snapshot"
    // (`74e8fcfd:src/native/session-header-source.ts:104-112`): the cards the
    // held answer lists are still previewed, and no alert mark replaces them.
    expect(textsOf(previewBodyOf(tree))).toContain("Claude");
    expect(textsOf(previewBodyOf(tree))).toContain("5h");
    expect(JSON.stringify(tree)).not.toContain("quota-failed");
  });

  it("hides and orders a row saved under one of its other shapes", () => {
    // One field, emitted under another id: the saved hide and the saved order
    // name the shape they were saved under, and the card's own control owns
    // both (`row-visibility`, `row-order`).
    const aliased = card({
      cardId: "aliased",
      providerId: "aliased",
      providerLabel: "Aliased",
      visibilityRows: [
        { rowId: "window:main", label: "5h", aliases: ["window:primary"] },
        { rowId: "window:weekly", label: "Weekly", aliases: ["window:seven-day"] },
      ],
      rows: [
        percentRow("5h", 40, { rowId: "window:main" }),
        percentRow("Weekly", 10, { rowId: "window:weekly" }),
      ],
    });
    const snapshot = { providers: { cards: [aliased] } };
    const preferences = { percentMode: "used" as const, detailed: true };

    // The hide was saved as "window:primary", which this card no longer emits
    // under that id: it still hides the row it owns.
    const cards = previewCards(snapshot, preferences, [], ["window:primary"], POLLED_AT_MS);
    expect(cards[0]?.rows.map((row) => row.rowId)).toEqual(["window:weekly"]);
    const tokens = headerTokens(snapshot, preferences, [], ["window:primary"], POLLED_AT_MS);
    expect(tokens.flatMap((token) => token.details.map((detail) => detail.rowId))).toEqual([
      "window:weekly",
    ]);

    // The same alias moves the row a saved order names.
    const ordered = previewCards(
      snapshot,
      { ...preferences, rowOrder: { aliased: ["window:seven-day"] } },
      [],
      [],
      POLLED_AT_MS,
    );
    expect(ordered[0]?.rows.map((row) => row.rowId)).toEqual(["window:weekly", "window:main"]);
  });

  it("reads the peak text at the given instant, never off a poll stamp", () => {
    const at = POLLED_AT_MS;
    const provider = (
      phase: TemporalProviderStatus["phase"],
      nextChangeAtMs?: number,
    ): TemporalProviderStatus => ({
      providerId: "zai",
      providerLabel: "Z.ai",
      discovered: true,
      phase,
      models: [
        {
          modelId: "glm-4.6",
          state: phase === "peak" ? "peak" : "offpeak",
          intervals: [],
          ...(nextChangeAtMs === undefined ? {} : { nextChangeAtMs, nextState: "peak" as const }),
        },
      ],
      holidays: [],
    });

    expect(previewPeakText(provider("peak"), at, undefined)).toBe("Peak now");
    expect(previewPeakText(provider("offpeak", at + 42 * MINUTE_MS), at, undefined)).toBe(
      "Peak in 42m",
    );
    // Exactly the hour is still worth naming; a minute past it is not, and an
    // hour past it is no Peak at all: v1.4.0 said nothing about off-peak here.
    expect(previewPeakText(provider("offpeak", at + 60 * MINUTE_MS), at, undefined)).toBe(
      "Peak in 1h",
    );
    expect(
      previewPeakText(provider("offpeak", at + 61 * MINUTE_MS), at, undefined),
    ).toBeUndefined();
    expect(previewPeakText(provider("offpeak"), at, undefined)).toBeUndefined();
    // A transition the payload has already passed is not re-derived as a Peak:
    // only the exact interval could cover it, and this fixture carries none.
    expect(previewPeakText(provider("offpeak", at), at, undefined)).toBeUndefined();
    expect(previewPeakText(provider("mixed", at - MINUTE_MS), at, undefined)).toBeUndefined();
    // The text, though, reads a soon state whose target has passed as Peak now:
    // the answer can predate the transition by up to one poll interval
    // (`74e8fcfd:src/native/session-header-model.ts:573-588`).
    expect(peakText({ peak: "soon", atMs: at - 1 }, at)).toBe("Peak now");
    expect(previewPeakText(provider("mixed"), at, undefined)).toBeUndefined();
    // An unresolved phase says nothing rather than guessing a price band, and a
    // provider the settings file switches off says nothing at all.
    expect(previewPeakText(provider("unknown"), at, undefined)).toBeUndefined();
    expect(previewPeakText(provider("peak"), at, { zai: false })).toBeUndefined();
    expect(previewPeakText(undefined, at, undefined)).toBeUndefined();
  });
});

/* The disclosure ------------------------------------------------------------ */

describe("the session header preview's surface", () => {
  it("lets the host open it on hover, with no forced state of its own", () => {
    const harness = createHarness();
    const tooltip = propsOf(previewTooltip(harness.draw()));

    // The host opens a rich tooltip on hover and dismisses it on Escape or
    // pointer leave (`plugin_host/ui/tooltip.rs:353-381`, `:398-416`). The
    // plugin sets neither `open` (the forced path, `:303-325`) nor `disabled`
    // (which returns before both, `:293-301`).
    expect(tooltip.disabled).toBeUndefined();
    expect(tooltip.open).toBeUndefined();
    expect(tooltip.side).toBe("bottom");
    expect(tooltip.align).toBe("start");
    // The trigger is the marks: one surface for the whole strip.
    expect(marksRow(harness.draw())).toBeDefined();
  });

  it("builds no tooltip inside a view.Memo", () => {
    const tree = createHarness().draw();

    // The host opens a tooltip by rebuilding it: a memo replays its cached node
    // for the same version, so a tooltip built inside one can never open. That
    // was live in the rig (the preview never opened), which is why the strip
    // renders without a memo at all.
    const under = nodesOf(tree, "memo").flatMap((memo) => nodesOf(memo, "tooltip"));
    expect(under).toEqual([]);
    // The strip does build one; it is just not under a memo.
    expect(nodesOf(tree, "tooltip").length).toBeGreaterThan(0);
  });

  it("draws no tooltip when there is no card to preview", () => {
    const harness = createHarness({
      quota: { providers: { ...QUOTA.providers, cards: [BROKEN] } },
    });

    // The failing card is neither a token nor a preview card, so the strip has
    // nothing left to draw: an empty slot, not a surface waiting to open.
    expect(harness.draw()).toBeNull();
  });

  it("makes each mark its own keyboard stop, in the frame's one focus group", () => {
    const harness = createHarness();
    const tree = harness.draw();
    const marks = marksRow(tree);
    const frame = keyed(tree, "frame", "quota-marks-frame");

    // One Tab stop for the whole strip: the frame's `focusGroup` is the stop and
    // the arrow keys move between the controls inside it, Space pressing the
    // focused one (`opencode.d.ts:1308-1311`). Tab reaching an unnamed role-less
    // row - the old stop - never reached the panel action at all.
    expect(propsOf(frame).focusGroup).toBe(true);
    // No `keys`/`onKey`: Escape belongs to the host's tooltip runtime
    // (`plugin_host/ui/tooltip.rs:398-416`), not to the frame.
    expect(propsOf(frame).keys).toBeUndefined();
    expect(nodesOf(frame, "row")).toContain(marks);
    expect(propsOf(marks).focusable).toBeUndefined();

    // The controls are the marks, as v1.4.0's were its mark buttons
    // (`74e8fcfd:src/native/session-header-strip.tsx:70-92`): focus is opt-in
    // (`focusable`, `opencode.d.ts:929`), and each mark keeps the button role
    // and the accessible name it already had.
    const mark = keyed(tree, "row", CLAUDE.cardId);
    expect(propsOf(mark).focusable).toBe(true);
    expect(propsOf(mark).role).toBe("button");
    expect(propsOf(mark).label).toBe(
      "Claude, Max, [Claude] (work). 5h 80% remaining; Weekly 25% remaining, warning. Peak now",
    );

    // The row the controls live in is no stop and no name of its own: the
    // strip's own name is above it, so the set is announced once.
    expect(propsOf(marks).role).toBeUndefined();
    expect(propsOf(marks).label).toBeUndefined();

    // Pressing a focused mark is the panel action: the host's Space on a focused
    // control is that control's own press, and it opens the panel once.
    fire(mark, "onPress", { kind: "press", key: CLAUDE.cardId });
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_1" }]);
  });

  it("names the strip once, as 1.4.0's one group did", () => {
    const tree = createHarness().draw();

    // v1.4.0's strip was one labelled group around its mark buttons
    // (`74e8fcfd:src/native/session-header-strip.tsx:44-46`), so a screen reader
    // said the set once.
    expect(rowsNamed(tree, "quota usage").map((node) => propsOf(node).label)).toEqual([
      "quota usage, 2 providers",
    ]);
  });
});
