/**
 * The session header's combined preview, rendered without a DOM.
 *
 * A Psychoscript render is a tree of host nodes, so the popover v1.4.0 opened
 * from the strip is testable as data: the fake `@opencode/ui` records what the
 * render asked the host to draw, and the render is the real module. What is
 * pinned here is the restoration itself.
 *
 * One surface for the whole strip: one `ui.tooltip` whose trigger is the marks
 * row, `disabled` so the host's own hover opening stays off, and `open` the
 * plugin owns — the two fields that make a 120 ms close delay possible at all
 * (`api.md:2683-2684`). Every eligible card is listed, with the rows the rings
 * have no track for, in the strip's own order; a stale card, a failing card, a
 * card with no meaningful percentage row and a hidden card are not listed, which
 * is v1.4.0's own rule (`74e8fcfd:src/native/session-header-model.ts:495-529`).
 * The close waits exactly the delay and re-entry cancels it, so the pointer can
 * cross from a mark into the content. A mark still opens the panel, once, and
 * Escape closes the surface it opened.
 *
 * Time is the test's: `vi.useFakeTimers` runs the disclosure's one timer, and
 * nothing here sleeps or counts ticks.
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
import { PREVIEW_CLOSE_DELAY_MS } from "../src/psychoscript/ui/header-preview.js";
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
let headerTokens: typeof import("../src/psychoscript/ui/model.js").headerTokens;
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
  ({ renderSessionHeader } = await import("../src/psychoscript/ui/session-header.js"));
  ({ headerTokens, previewCards, previewPeakText } = await import(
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
      data: () => SETTINGS,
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

/**
 * The marks themselves: the strip's own focusable controls, one per card.
 *
 * They are the only rows that carry the button role and `focusable`, so nothing
 * here depends on the row's accessible name.
 */
function marksOf(tree: unknown): FakeNode[] {
  return nodesOf(tree, "row").filter(
    (node) => propsOf(node).role === "button" && propsOf(node).focusable === true,
  );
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

/** The hover handler as the pointer entering or leaving. */
function hover(node: FakeNode, entered: boolean): void {
  fire(node, "onHover", { kind: "hover", key: propsOf(node).key, entered });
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
    const harness = createHarness();
    const texts = textsOf(previewBodyOf(harness.draw()));

    expect(texts).toContain("Max");
    // One stored login is named after its provider: the preview says it once.
    expect(texts).toContain("work");
    expect(texts.filter((text) => text === "Z.ai")).toHaveLength(1);
    // The temporal half of the same answer: the evaluated phase, and the
    // transition the payload names, counted from the instant it evaluated.
    expect(texts).toContain("Peak now");
    expect(texts).toContain("Peak in 42m");
  });

  it("bars each row at its own share of the track, in its severity's ink", () => {
    const harness = createHarness();
    const bars = nodesOf(previewBodyOf(harness.draw()), "box");

    // The fill is the track's child: one width, one band tone per row.
    const widths = bars
      .map((node) => propsOf(node).w)
      .filter((w): w is string => typeof w === "string" && w.endsWith("%"));
    expect(widths).toEqual(["80%", "25%", "90%", "95%"]);
    // The tone is 1.4.0's own bar ink: one row of 75% used is the warning band
    // and the rest are healthy.
    const fills = bars.map((node) => propsOf(node).fill);
    expect(fills).toContain("#f4d585");
    expect(fills).toContain("#72d78c");
  });

  it("honours the visibility override the settings file carries", () => {
    const cards = previewCards(
      {
        providers: {
          cards: [CLAUDE, ZAI],
        },
      },
      {
        percentMode: "used",
        detailed: true,
        temporalProviderOverrides: { anthropic: false },
      },
      [],
      [],
      QUOTA.temporal,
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
    expect(previewCards({ providers }, preferences, [], [], QUOTA.temporal)).toHaveLength(2);
    expect(previewCards({ stale: true, providers }, preferences, [], [], QUOTA.temporal)).toEqual(
      [],
    );
  });

  it("draws nothing at all when a failed refresh keeps the answer", () => {
    const harness = createHarness({ failure: TIMED_OUT });

    // A failed read keeps the answer it had and sets the failure beside it
    // (`src/psychoscript/ui/state.ts`), so nothing in the payload is marked
    // stale on its own. v1.4.0 built no header card for it at all — no mark and
    // no preview row — because its `input.stale` was the read's own error
    // (`74e8fcfd:src/native/session-header-model.ts:534-539`,
    // `74e8fcfd:src/ui/view-model.ts:186-191`). With no token left the strip has
    // nothing to draw, so the whole slot is empty rather than a placeholder.
    expect(harness.draw()).toBeNull();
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
    const cards = previewCards(snapshot, preferences, [], ["window:primary"]);
    expect(cards[0]?.rows.map((row) => row.rowId)).toEqual(["window:weekly"]);
    const tokens = headerTokens(snapshot, preferences, [], ["window:primary"]);
    expect(tokens.flatMap((token) => token.details.map((detail) => detail.rowId))).toEqual([
      "window:weekly",
    ]);

    // The same alias moves the row a saved order names.
    const ordered = previewCards(
      snapshot,
      { ...preferences, rowOrder: { aliased: ["window:seven-day"] } },
      [],
      [],
    );
    expect(ordered[0]?.rows.map((row) => row.rowId)).toEqual(["window:weekly", "window:main"]);
  });

  it("reads the peak text off the payload's evaluation, not off a clock", () => {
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
          state: "offpeak",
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
    // A soon target the answer has already passed is a Peak that began inside
    // the poll it was measured at: v1.4.0 called that Peak now rather than
    // counting down to a moment in the past
    // (`74e8fcfd:src/native/session-header-model.ts:573-588`).
    expect(previewPeakText(provider("offpeak", at), at, undefined)).toBe("Peak now");
    expect(previewPeakText(provider("offpeak", at - MINUTE_MS), at, undefined)).toBe("Peak now");
    expect(previewPeakText(provider("mixed", at - MINUTE_MS), at, undefined)).toBe("Peak now");
    expect(previewPeakText(provider("mixed"), at, undefined)).toBeUndefined();
    // An unresolved phase says nothing rather than guessing a price band, and a
    // provider the settings file switches off says nothing at all.
    expect(previewPeakText(provider("unknown"), at, undefined)).toBeUndefined();
    expect(previewPeakText(provider("peak"), at, { zai: false })).toBeUndefined();
    expect(previewPeakText(undefined, at, undefined)).toBeUndefined();
  });
});

/* The disclosure ------------------------------------------------------------ */

describe("the session header preview's disclosure", () => {
  it("is one plugin-owned tooltip around the marks, closed until the pointer arrives", () => {
    const harness = createHarness();
    const tooltip = propsOf(previewTooltip(harness.draw()));

    // `disabled` turns the host's own hover opening off (`api.md:2684`) so the
    // plugin's `open` (`api.md:2683`) is the only thing that opens it.
    expect(tooltip.disabled).toBe(true);
    expect(tooltip.open).toBe(false);
    expect(tooltip.side).toBe("bottom");
    expect(tooltip.align).toBe("start");
    // The trigger is the marks: one surface for the whole strip.
    expect(marksRow(harness.draw())).toBeDefined();
  });

  it("opens on hover and closes exactly 120 ms after the pointer leaves", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    hover(marksRow(harness.draw()), true);

    expect(propsOf(previewTooltip(harness.draw())).open).toBe(true);

    hover(marksRow(harness.draw()), false);
    vi.advanceTimersByTime(119);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(true);
    vi.advanceTimersByTime(1);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(false);
  });

  it("cancels the close when the pointer comes back, or crosses into the content", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    hover(marksRow(harness.draw()), true);
    hover(marksRow(harness.draw()), false);
    vi.advanceTimersByTime(100);
    hover(marksRow(harness.draw()), true);
    vi.advanceTimersByTime(500);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(true);

    // Out of the marks and into the preview inside the delay: still open.
    hover(marksRow(harness.draw()), false);
    vi.advanceTimersByTime(50);
    hover(keyed(harness.draw(), "col", "quota-preview"), true);
    vi.advanceTimersByTime(500);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(true);

    // Leaving the preview closes it, on the same delay.
    hover(keyed(harness.draw(), "col", "quota-preview"), false);
    vi.advanceTimersByTime(120);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(false);
  });

  it("opens the panel from a mark once, and takes no second press on the way", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const tree = harness.draw();
    const mark = keyed(tree, "row", CLAUDE.cardId);

    fire(mark, "onPress", { kind: "press", key: CLAUDE.cardId });

    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_1" }]);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(false);

    // The press has to open the preview: with no focus event in the contract
    // (`api.md:1470-1490`) this is the keyboard's only path to the surface.
    fire(marksRow(harness.draw()), "onPress", { kind: "press", key: "quota-marks" });
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(true);

    // And a press the host reports as having come from a mark is that mark's
    // own: it must not open the preview on the way through the strip.
    const bubbling = createHarness();
    fire(marksRow(bubbling.draw()), "onPress", { kind: "press", key: CLAUDE.cardId });
    expect(propsOf(previewTooltip(bubbling.draw())).open).toBe(false);
  });

  it("makes each mark its own keyboard stop, in the frame's one focus group", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const tree = harness.draw();
    const marks = marksRow(tree);
    const frame = keyed(tree, "frame", "quota-marks-frame");

    // One Tab stop for the whole strip: the frame's `focusGroup` is the stop and
    // the arrow keys move between the controls inside it, Space pressing the
    // focused one (`opencode.d.ts:1308-1311`). Tab reaching an unnamed role-less
    // row — the old stop — never reached the panel action at all.
    expect(propsOf(frame).focusGroup).toBe(true);
    expect(propsOf(frame).keys).toEqual(["Escape"]);
    expect(nodesOf(frame, "row")).toContain(marks);
    expect(propsOf(marks).focusable).toBeUndefined();

    // The controls are the marks, as v1.4.0's were its mark buttons
    // (`74e8fcfd:src/native/session-header-strip.tsx:70-92`): focus is opt-in
    // (`focusable`, `opencode.d.ts:929`), and each mark keeps the button role
    // and the accessible name it already had — the rings, in the default
    // remaining mode the empty settings values select.
    const mark = keyed(tree, "row", CLAUDE.cardId);
    expect(propsOf(mark).focusable).toBe(true);
    expect(propsOf(mark).role).toBe("button");
    // The rings, then the one Peak fact the dot stands for: it has no words of
    // its own, so the mark's name is where a reader hears it.
    expect(propsOf(mark).label).toBe("Claude: 5h 80%, Weekly 25%. Peak now");

    // The row the controls live in is no stop and no name of its own: the
    // strip's own name is above it, so the set is announced once.
    expect(propsOf(marks).role).toBeUndefined();
    expect(propsOf(marks).label).toBeUndefined();

    // Pressing a focused mark is the panel action: the host's Space on a focused
    // control is that control's own press, and it still opens the panel once.
    fire(mark, "onPress", { kind: "press", key: CLAUDE.cardId });
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_1" }]);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(false);
  });

  it("names the strip once, as 1.4.0's one group did", () => {
    const harness = createHarness();
    const tree = harness.draw();

    // v1.4.0's strip was one labelled group around its mark buttons
    // (`74e8fcfd:src/native/session-header-strip.tsx:44-46`), so a screen reader
    // said the set once. A group inside a row that already carried the same
    // words said "quota usage, N providers" a second time, on the way in.
    expect(rowsNamed(tree, "quota usage").map((node) => propsOf(node).label)).toEqual([
      "quota usage, 3 providers",
    ]);

    // The one name belongs to the row that holds the strip, and the marks keep
    // their own names under it — the set is announced before the controls
    // inside it, never instead of them.
    const marks = marksOf(tree);
    expect(marks).toHaveLength(3);
    expect(marks.map((node) => propsOf(node).label)).toContain(
      "Claude: 5h 80%, Weekly 25%. Peak now",
    );

    // Still the stops inside the frame that carries Escape, so one Tab reaches
    // them and the keyboard can close what it opened.
    const frame = keyed(tree, "frame", "quota-marks-frame");
    expect(propsOf(frame).focusGroup).toBe(true);
    expect(nodesOf(frame, "row")).toContain(marksRow(tree));
  });

  it("keeps Escape working for a keyboard that is inside the frame", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    const tree = harness.draw();
    const frame = keyed(tree, "frame", "quota-marks-frame");

    // A frame's `keys` reach `onKey` while focus is on the frame or inside it
    // (`opencode.d.ts:1313-1316`), and the marks row still opens the preview, so
    // the keyboard's other trip is unchanged: press the row, then Escape.
    fire(marksRow(harness.draw()), "onPress", { kind: "press", key: "quota-marks" });
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(true);
    fire(frame, "onKey", { kind: "press", keyName: "Escape" });
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(false);
  });

  it("closes on Escape from the frame that carries the key", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    hover(marksRow(harness.draw()), true);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(true);

    const frame = keyed(harness.draw(), "frame", "quota-marks-frame");
    expect(propsOf(frame).keys).toEqual(["Escape"]);
    fire(frame, "onKey", { kind: "press", keyName: "Escape" });

    expect(propsOf(previewTooltip(harness.draw())).open).toBe(false);
  });

  it("drops a strip's preview state when the host stops drawing that session", () => {
    vi.useFakeTimers();
    const harness = createHarness();
    // The pointer opens the preview, and leaving the strip arms the close.
    hover(marksRow(harness.draw()), true);
    hover(marksRow(harness.draw()), false);
    const redraws = harness.redraws();

    // The window routes another session, so this strip is drawn no more: a slot's
    // render has no unmount (`opencode.d.ts:7905-7913`) and nothing else would
    // ever release it. The strip that is drawn now releases it instead.
    harness.draws(["ses_2"]);
    expect(propsOf(previewTooltip(harness.draw({ sessionId: "ses_2" }))).open).toBe(false);

    // The released entry took its close timer with it: no redraw arrives for a
    // strip no frame draws any more.
    vi.advanceTimersByTime(PREVIEW_CLOSE_DELAY_MS);
    expect(harness.redraws()).toBe(redraws);

    // Drawn again, it starts from nothing rather than from the state it left.
    harness.draws(["ses_1"]);
    expect(propsOf(previewTooltip(harness.draw())).open).toBe(false);
  });

  it("draws nothing at all for a strip with no eligible card", () => {
    const harness = createHarness({
      quota: { providers: { ...QUOTA.providers, cards: [BROKEN] } },
    });

    // The failing card is neither a token nor a preview card, so the strip has
    // nothing left to draw: an empty slot, not a surface waiting to open.
    expect(harness.draw()).toBeNull();
  });
});
