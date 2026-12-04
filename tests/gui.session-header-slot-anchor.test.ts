import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findLayoutBrowser, renderLayoutDom } from "./helpers/resident-layout-browser.js";

/**
 * Slot placement contract.
 *
 * The host sorts every `session.header` contribution by the Slot's `order`
 * (`order ?? 0`, ascending, stable) and renders them as direct children of
 * `.session-header-actions`. The host's own context indicator is one of those
 * contributions, not a node after the slot: it is the builtin `context` GUI
 * plugin's item, registered at `order: 10`. So our position among the plugins is
 * decided by one number, and the number has to sit between the plugins that
 * should stay on our left and that context item on our right.
 *
 * The rendered check builds the row the way the host does — a content-sized
 * action row pinned to the layout's inline end by the title's `flex: 1` — with a
 * live-width sibling plugin growing and shrinking beside us. It measures the
 * shipped order beside the order this branch used to declare (which sorted the
 * rings onto the wrong side of the context indicator) and beside a copy of the
 * shipped strip carrying the auto margin the previous commit added (which the
 * real row never had slack for).
 *
 * CI may have no browser, so the rendered group skips there;
 * `tests/gui.native-session-header.test.ts` pins the same declaration without one.
 */

/** The row gap the host's `.session-header-actions` sets, and the space the rings keep to it. */
const ROW_GAP = 8;

/** One ring token's box, as `.qg-slot-token { width }` sets it in the shipped sheet. */
const TOKEN_BOX = 28;

/**
 * The two orders the host's own contributions use on this slot, as shipped by
 * Desktop 2.4.4: the builtin `context` plugin's indicator and the third-party
 * `run-meter` plugin's live meter. They are the neighbours our value has to sit
 * between, so the test states them instead of deriving them.
 */
const CONTEXT_SLOT_ORDER = 10;
const SIBLING_SLOT_ORDER = 4;

/** The order this branch shipped before the correction: last, past the context item. */
const PREVIOUS_SLOT_ORDER = 100;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_STYLES = readFileSync(path.join(repoRoot, "src/native/native.css"), "utf8");
const HEADER_STYLES = readFileSync(path.join(repoRoot, "src/native/session-header.css"), "utf8");
const GUI_SOURCE = readFileSync(path.join(repoRoot, "src/native/gui.tsx"), "utf8");

/** The order the Slot registers with, read from the shipped entry point. */
function declaredSlotOrder(): number {
  const match = /const SESSION_HEADER_SLOT_ORDER = (\d+);/u.exec(GUI_SOURCE)?.[1];
  if (match === undefined) throw new Error("the Slot's order is not declared in gui.tsx");
  return Number(match);
}

/** One `session.header` contribution, as the host's plugin host reports it. */
interface Contribution {
  id: string;
  order: number;
}

/**
 * The host's own sort: `PluginSlot` filters by `at` and sorts with
 * `(a, b) => (a.value.order ?? 0) - (b.value.order ?? 0)`. `toSorted` is stable,
 * so equal orders keep the host's registration order.
 */
function hostOrder(items: readonly Contribution[]): Contribution[] {
  return items.toSorted((a, b) => a.order - b.order);
}

/** One ring-bearing token, as `SlotTokenRings` renders it; the box is the sheet's. */
function token(percent: number): string {
  return `<button type="button" class="qg-slot-token" data-ring-count="1" data-provider-id="probe"
    ><span class="qg-slot-token__rings" aria-hidden="true"
      ><svg viewBox="0 0 28 28" class="qg-slot-token__svg" aria-hidden="true"
        ><circle class="qg-slot-token__track" cx="14" cy="14" r="12" data-ring-slot="0" /><circle
          class="qg-slot-token__ring"
          cx="14"
          cy="14"
          r="12"
          pathLength="100"
          stroke-dasharray="${percent} ${100 - percent}"
          transform="rotate(-90 14 14)"
          data-ring-slot="0"
          data-row-id="five_hour"
          data-severity="healthy"
        /></svg
    ></span>
    <span class="qg-provider-logo qg-slot-token__logo" aria-hidden="true"></span>
  </button>`;
}

/**
 * The shipped strip. `anchored` forces the previous commit's auto margin back on
 * inline: the real row has no slack for it, which is what the measurement shows.
 */
function strip(percentages: readonly number[], anchored: boolean, order: number): string {
  const style = anchored ? ' style="margin-inline-start: auto"' : "";
  return `<div class="qg-native qg-slot-strip" role="group" aria-label="Quota usage" data-own data-slot-order="${order}"${style}>${percentages
    .map(token)
    .join("")}</div>`;
}

/** A contribution's markup, keyed by id; `ours` is the strip itself. */
function contributionMarkup(
  id: string,
  order: number,
  percentages: readonly number[],
  anchored: boolean,
): string {
  if (id === "ours") return strip(percentages, anchored, order);
  // The host's builtin context plugin: ring, compact token count and session cost.
  if (id === "context")
    return `<button type="button" class="probe-context" data-context data-slot-order="${CONTEXT_SLOT_ORDER}"
      ><span class="probe-context__ring" aria-hidden="true"></span>56k · $0.01</button>`;
  // The third-party live meter: content-sized text that changes width on every update.
  if (id === "run-meter")
    return `<span class="probe-plugin" data-other data-slot-order="${SIBLING_SLOT_ORDER}">42.3 tok/s</span>`;
  return `<span class="probe-plugin" data-slot-order="0">Share</span>`;
}

/**
 * A host header as the Slot sees it. `items` are the contributions with the order
 * the harness gives them, `ours` is the value under test, and the row is built
 * from the host's sorted output — the DOM the host would produce, not the order
 * we wish it produced.
 */
function headerShell(options: {
  dataCase: string;
  items: readonly Contribution[];
  anchored: boolean;
}): string {
  const sorted = hostOrder(options.items).map((item) =>
    contributionMarkup(item.id, item.order, [85, 60, 30], options.anchored),
  );
  return `<div class="session-header-layout" data-case="${options.dataCase}">
    <div class="session-header-location">project-name</div>
    <div class="session-header-title"><span>Session title</span></div>
    <div class="session-header-actions">
      <button type="button" class="probe-search" data-search aria-label="Search"></button>
      ${sorted.join("\n      ")}
      <div class="probe-spacer" data-spacer aria-hidden="true"></div>
      <button type="button" class="probe-review" data-review aria-label="Toggle review"></button>
    </div>
  </div>`;
}

const SHIPPED_ORDER = declaredSlotOrder();

/**
 * The rows: the shipped declaration, the same row with the old auto margin forced
 * back on, and the previous order that sorted the rings past the context item. All
 * three carry the same sibling, context stand-in and native controls.
 */
const ROWS = [
  {
    dataCase: "shipped",
    anchored: false,
    items: [
      { id: "default", order: 0 },
      { id: "run-meter", order: SIBLING_SLOT_ORDER },
      { id: "ours", order: SHIPPED_ORDER },
      { id: "context", order: CONTEXT_SLOT_ORDER },
    ],
  },
  {
    dataCase: "anchored",
    anchored: true,
    items: [
      { id: "default", order: 0 },
      { id: "run-meter", order: SIBLING_SLOT_ORDER },
      { id: "ours", order: SHIPPED_ORDER },
      { id: "context", order: CONTEXT_SLOT_ORDER },
    ],
  },
  {
    dataCase: "previous-order",
    anchored: false,
    items: [
      { id: "default", order: 0 },
      { id: "run-meter", order: SIBLING_SLOT_ORDER },
      { id: "ours", order: PREVIOUS_SLOT_ORDER },
      { id: "context", order: CONTEXT_SLOT_ORDER },
    ],
  },
] as const;

/**
 * Measures each row before the sibling plugin changes, after it grows, after it
 * shrinks, and after one ring's percentage is repainted. Every number comes from
 * a border box of the same rendering, read on demand — no timer stands between a
 * change and its measurement.
 */
const MEASURE = `
const round = (value) => Math.round(value * 100) / 100;
const box = (element) => {
  const rect = element.getBoundingClientRect();
  return { left: round(rect.left), right: round(rect.right), width: round(rect.width) };
};
const read = (row) => {
  const strip = row.querySelector(".qg-slot-strip");
  const context = row.querySelector("[data-context]");
  const other = row.querySelector("[data-other]");
  const title = row.querySelector(".session-header-title");
  const stripBox = box(strip);
  const contextBox = box(context);
  return {
    strip: stripBox,
    token: box(strip.querySelector(".qg-slot-token")),
    context: contextBox,
    gap: round(contextBox.left - stripBox.right),
    other: box(other),
    title: box(title),
    order: [...row.querySelectorAll("[data-slot-order]")].map((item) =>
      item.hasAttribute("data-context") ? "context" : item.hasAttribute("data-other") ? "run-meter" : item.hasAttribute("data-own") ? "ours" : "plugin",
    ),
  };
};
const cases = {};
for (const row of document.querySelectorAll("[data-case]")) {
  const other = row.querySelector("[data-other]");
  const sample = { before: read(row) };
  other.textContent = "Compacting 128k tokens";
  sample.grown = read(row);
  other.textContent = "OK";
  sample.shrunk = read(row);
  row.querySelector(".qg-slot-token__ring").setAttribute("stroke-dasharray", "17 83");
  sample.renumbered = read(row);
  cases[row.getAttribute("data-case")] = sample;
}
const output = document.getElementById("anchor-result");
if (output) output.textContent = JSON.stringify({ cases });
`;

function probeHarness(): string {
  return `<!doctype html>
<html lang="en" data-color-scheme="dark">
<head>
<meta charset="utf-8" />
<title>Session header slot anchor probe</title>
<style>
${NATIVE_STYLES}
${HEADER_STYLES}
html, body { margin: 0; font: 12px/1.4 system-ui, sans-serif; }
.probe-frame { padding: 8px; }
/*
 * The host header as the host's own sheet lays it out: the location is fixed, the
 * title takes the leftover width, and the action row is content-sized and sits
 * against the layout's inline end. That row is what the slot items live in.
 */
.session-header-layout {
  display: flex;
  align-items: center;
  gap: 0;
  width: 900px;
  height: 48px;
  padding: 0 8px;
}
.session-header-location { flex: none; width: 100px; }
.session-header-title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; }
.session-header-actions {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: ${ROW_GAP}px;
  margin-inline-start: 6px;
}
/* Another plugin's live item: content-sized, and its text changes width. */
.probe-plugin { flex: none; white-space: nowrap; }
/* The host's builtin context item: a ring plus the token count and session cost. */
.probe-context { display: inline-flex; flex: none; align-items: center; gap: 4px; white-space: nowrap; }
.probe-context__ring { width: 16px; height: 16px; border: 2px solid currentColor; border-radius: 50%; }
/* The host's own controls: search before the slot, a spacer and a fixed toggle after it. */
.probe-search, .probe-review { flex: none; width: 28px; height: 28px; }
.probe-spacer { flex: none; width: 28px; height: 28px; }
.probe-review { position: fixed; inset-inline-end: 20px; }
#anchor-result { position: fixed; left: -10000px; top: 0; }
</style>
</head>
<body>
<div class="probe-frame">${headerShell(ROWS[0])}</div>
<div class="probe-frame">${headerShell(ROWS[1])}</div>
<div class="probe-frame">${headerShell(ROWS[2])}</div>
<pre id="anchor-result"></pre>
<script>${MEASURE}</script>
</body>
</html>`;
}

interface MeasuredBox {
  left: number;
  right: number;
  width: number;
}

interface MeasuredSlot {
  strip: MeasuredBox;
  token: MeasuredBox;
  context: MeasuredBox;
  /** Space between our right edge and the context item. */
  gap: number;
  other: MeasuredBox;
  title: MeasuredBox;
  /** The contributions' ids, in the DOM order the host's sort produced. */
  order: string[];
}

interface SlotProbe {
  cases: Record<
    string,
    {
      before: MeasuredSlot;
      grown: MeasuredSlot;
      shrunk: MeasuredSlot;
      renumbered: MeasuredSlot;
    }
  >;
}

/**
 * Half a pixel: the layout unit rounding two independently placed boxes can
 * differ by. Both numbers come from the same rendering, so this is headroom, not
 * the tolerance the contract needs.
 */
const SUB_PIXEL = 0.5;

/** A text change has to be worth measuring, or the harness proves nothing. */
const VISIBLE_CHANGE = 60;

function parseProbe(dom: string): SlotProbe {
  const captured = /<pre id="anchor-result">([\s\S]*?)<\/pre>/u.exec(dom);
  if (captured?.[1] === undefined || captured[1] === "") {
    throw new Error(`the slot anchor probe produced no result; output tail: ${dom.slice(-2000)}`);
  }
  return JSON.parse(
    captured[1]
      .replaceAll("&quot;", '"')
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&"),
  ) as SlotProbe;
}

const layoutBrowser = findLayoutBrowser();

describe("session.header slot order", () => {
  it("sits between the plugins to our left and the host's context indicator", () => {
    // The one number the host reads. It has to clear every plugin that should
    // stay on our left and stay under the context item we want to sit against.
    expect(SHIPPED_ORDER).toBeGreaterThan(0);
    expect(SHIPPED_ORDER).toBeGreaterThan(SIBLING_SLOT_ORDER);
    expect(SHIPPED_ORDER).toBeLessThan(CONTEXT_SLOT_ORDER);

    const sorted = hostOrder([
      { id: "default", order: 0 },
      { id: "run-meter", order: SIBLING_SLOT_ORDER },
      { id: "ours", order: SHIPPED_ORDER },
      { id: "context", order: CONTEXT_SLOT_ORDER },
    ]).map((item) => item.id);

    // Directly before the context indicator: nothing sorts between the two.
    expect(sorted.at(-1)).toBe("context");
    expect(sorted.at(-2)).toBe("ours");
  });

  it("sorts the rings past the context indicator at the order this branch used", () => {
    // The reported defect, as the host's own comparator produces it. This is why
    // the row measured below is built from the order, not from CSS.
    const sorted = hostOrder([
      { id: "run-meter", order: SIBLING_SLOT_ORDER },
      { id: "ours", order: PREVIOUS_SLOT_ORDER },
      { id: "context", order: CONTEXT_SLOT_ORDER },
    ]).map((item) => item.id);
    expect(sorted).toEqual(["run-meter", "context", "ours"]);
  });
});

describe.skipIf(layoutBrowser === undefined)("Session header rings placement", () => {
  // One page, one measurement: every case below reads the numbers the same
  // rendering produced, so no assertion depends on a second browser run.
  let probe: Promise<SlotProbe> | undefined;
  const measured = (): Promise<SlotProbe> => {
    probe ??= renderLayoutDom(probeHarness(), { width: 1000, height: 700 }).then(parseProbe);
    return probe;
  };

  it("leaves the rings' box and the context item still while a sibling plugin changes width", async () => {
    const shipped = (await measured()).cases.shipped;
    if (shipped === undefined) throw new Error("the shipped row was not measured");

    // The sibling really changes width: without this the rest is vacuous.
    expect(shipped.grown.other.width - shipped.before.other.width).toBeGreaterThan(VISIBLE_CHANGE);
    expect(shipped.before.other.width - shipped.shrunk.other.width).toBeGreaterThan(0);

    for (const state of [shipped.grown, shipped.shrunk]) {
      expect(Math.abs(state.strip.right - shipped.before.strip.right)).toBeLessThanOrEqual(
        SUB_PIXEL,
      );
      expect(Math.abs(state.strip.left - shipped.before.strip.left)).toBeLessThanOrEqual(SUB_PIXEL);
      expect(Math.abs(state.context.left - shipped.before.context.left)).toBeLessThanOrEqual(
        SUB_PIXEL,
      );
      // Our own box never reflows with someone else's text.
      expect(Math.abs(state.strip.width - shipped.before.strip.width)).toBeLessThanOrEqual(
        SUB_PIXEL,
      );
    }

    // The change lands on the title — the row's one flexible item — so the
    // sibling grows leftwards and the rings absorb nothing.
    expect(shipped.before.title.width - shipped.grown.title.width).toBeGreaterThan(
      VISIBLE_CHANGE * 0.5,
    );
    expect(Math.abs(shipped.grown.other.left - shipped.before.other.left)).toBeGreaterThan(
      VISIBLE_CHANGE,
    );
  });

  it("keeps the rings directly left of the context item and never right of it", async () => {
    const shipped = (await measured()).cases.shipped;
    if (shipped === undefined) throw new Error("the shipped row was not measured");

    for (const state of [shipped.before, shipped.grown, shipped.shrunk, shipped.renumbered]) {
      // One row gap to the host's context item, on every state.
      expect(Math.abs(state.gap - ROW_GAP)).toBeLessThanOrEqual(SUB_PIXEL);
      expect(state.strip.right).toBeLessThan(state.context.left);
    }
  });

  it("keeps the ring token's reserved width while a percentage is repainted", async () => {
    const shipped = (await measured()).cases.shipped;
    if (shipped === undefined) throw new Error("the shipped row was not measured");
    expect(shipped.before.token.width).toBe(TOKEN_BOX);
    expect(shipped.renumbered.token.width).toBe(TOKEN_BOX);
    expect(shipped.renumbered.strip.width).toBe(shipped.before.strip.width);
  });

  it("shows that the auto margin the previous commit added never placed anything", async () => {
    // The counterfactual for the sheet: the host's action row is content-sized,
    // so there is no free space for an auto margin to take. The declaration the
    // previous commit relied on measures the same as its absence, in the same row.
    const cases = (await measured()).cases;
    const shipped = cases.shipped;
    const anchored = cases.anchored;
    if (shipped === undefined || anchored === undefined)
      throw new Error("the shipped and anchored rows were not both measured");

    expect(Math.abs(anchored.before.strip.left - shipped.before.strip.left)).toBeLessThanOrEqual(
      SUB_PIXEL,
    );
    expect(Math.abs(anchored.before.strip.right - shipped.before.strip.right)).toBeLessThanOrEqual(
      SUB_PIXEL,
    );
    expect(Math.abs(anchored.grown.strip.right - anchored.before.strip.right)).toBeLessThanOrEqual(
      SUB_PIXEL,
    );
  });

  it("puts the rings right of the context item at the order this branch shipped", async () => {
    // The reported defect rendered: the same markup and sheet, one order apart.
    const previous = (await measured()).cases["previous-order"];
    const shipped = (await measured()).cases.shipped;
    if (previous === undefined || shipped === undefined)
      throw new Error("the previous-order and shipped rows were not both measured");

    expect(previous.before.order.indexOf("ours")).toBeGreaterThan(
      previous.before.order.indexOf("context"),
    );
    expect(previous.before.strip.left).toBeGreaterThan(previous.before.context.right);
    // Our own placement is all that changed.
    expect(Math.abs(previous.before.strip.width - shipped.before.strip.width)).toBeLessThanOrEqual(
      SUB_PIXEL,
    );
  });
});
