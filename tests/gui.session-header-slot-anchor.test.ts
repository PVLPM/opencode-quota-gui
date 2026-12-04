import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findLayoutBrowser, renderLayoutDom } from "./helpers/resident-layout-browser.js";

/**
 * Slot placement contract.
 *
 * The rings share `session.header` with other plugins' items. The host lays
 * those items out in contribution order inside `.session-header-actions`, so an
 * item whose text grows on every update used to push the rings sideways, away
 * from the host's own actions — the native context indicator among them. Our own
 * element takes the row's slack on its start side instead, which keeps the rings'
 * box against the row's end and lets the other item's change land in the gap to
 * our left.
 *
 * The rendered check measures that on the real sheet in a real Chromium, and
 * measures a copy with the anchor declaration forced off beside it: the drifting
 * copy is what makes the fixed one evidence. CI may have no browser, so the
 * rendered group skips there; `tests/gui.native-session-header.test.ts` pins the
 * same declarations without one.
 */

/** The row gap this harness gives the host's action row, and the space the rings keep to it. */
const ROW_GAP = 8;

/** One ring token's box, as `.qg-slot-token { width }` sets it in the shipped sheet. */
const TOKEN_BOX = 28;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_STYLES = readFileSync(path.join(repoRoot, "src/native/native.css"), "utf8");
const HEADER_STYLES = readFileSync(path.join(repoRoot, "src/native/session-header.css"), "utf8");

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
 * The shipped strip, with the anchor declaration optionally neutralised. The
 * neutralised copy is the same markup and the same sheet, one declaration apart.
 */
function strip(percentages: readonly number[], anchored: boolean): string {
  const style = anchored ? "" : ' style="margin-inline-start: 0"';
  return `<div class="qg-native qg-slot-strip" role="group" aria-label="Quota usage"${style}>${percentages
    .map(token)
    .join("")}</div>`;
}

/**
 * A host header as the Slot sees it: the location and title take their room, and
 * the action row gets the header's leftover width. That leftover is the slack the
 * rings drifted across, and a sibling slot item with live text is what moved them.
 */
function headerShell(dataCase: string, anchored: boolean): string {
  return `<div class="session-header-layout">
    <div class="session-header-location">project-name</div>
    <div class="session-header-title"><span>Session title</span></div>
    <div class="session-header-actions" data-case="${dataCase}">
      <span class="probe-other" data-other>Live</span>
      ${strip([85, 60, 30], anchored)}
      <button type="button" class="probe-native-context" data-context>12%</button>
    </div>
  </div>`;
}

/**
 * Measures each row before the sibling item changes, after it grows, after it
 * shrinks, and after one ring's percentage is repainted. Every number comes from
 * a border box of the same rendering, read on demand — no timer stands between a
 * change and its measurement.
 */
const MEASURE = `
const round = (value) => Math.round(value * 100) / 100;
const read = (row) => {
  const strip = row.querySelector(".qg-slot-strip");
  const other = row.querySelector("[data-other]");
  const context = row.querySelector("[data-context]");
  const token = strip.querySelector(".qg-slot-token");
  const box = (element) => {
    const rect = element.getBoundingClientRect();
    return { left: round(rect.left), right: round(rect.right), width: round(rect.width) };
  };
  const stripBox = box(strip);
  const contextBox = box(context);
  return {
    strip: stripBox,
    token: box(token),
    context: contextBox,
    gap: round(contextBox.left - stripBox.right),
    other: box(other),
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
/* The host header: location and title take their room, the action row takes the rest. */
.session-header-layout {
  display: flex;
  align-items: center;
  gap: ${ROW_GAP}px;
  width: 900px;
  height: 40px;
  padding: 0 8px;
}
.session-header-location { flex: none; width: 100px; }
.session-header-title { flex: none; width: 180px; overflow: hidden; white-space: nowrap; }
.session-header-actions {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: ${ROW_GAP}px;
  min-width: 0;
}
/* Another plugin's live item: content-sized, and its text changes width. */
.probe-other { flex: none; white-space: nowrap; }
.probe-native-context { flex: none; width: 44px; }
#anchor-result { position: fixed; left: -10000px; top: 0; }
</style>
</head>
<body>
<div class="probe-frame">${headerShell("shipped", true)}</div>
<div class="probe-frame">${headerShell("unanchored", false)}</div>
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
  /** Space between our right edge and the host's own action. */
  gap: number;
  other: MeasuredBox;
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

describe.skipIf(layoutBrowser === undefined)("Session header rings placement", () => {
  // One page, one measurement: every case below reads the numbers the same
  // rendering produced, so no assertion depends on a second browser run.
  let probe: Promise<SlotProbe> | undefined;
  const measured = (): Promise<SlotProbe> => {
    probe ??= renderLayoutDom(probeHarness(), { width: 1000, height: 600 }).then(parseProbe);
    return probe;
  };

  it("leaves the rings' box and the native action still while a sibling item changes width", async () => {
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

    // The change lands between the sibling and the rings, so the rings absorb
    // nothing and nothing of theirs is pushed.
    expect(shipped.grown.other.right - shipped.before.other.right).toBeGreaterThan(VISIBLE_CHANGE);
    expect(Math.abs(shipped.grown.other.left - shipped.before.other.left)).toBeLessThanOrEqual(
      SUB_PIXEL,
    );
  });

  it("keeps the rings one row gap from the host's own action", async () => {
    const shipped = (await measured()).cases.shipped;
    if (shipped === undefined) throw new Error("the shipped row was not measured");
    for (const state of [shipped.before, shipped.grown, shipped.shrunk, shipped.renumbered])
      expect(Math.abs(state.gap - ROW_GAP)).toBeLessThanOrEqual(SUB_PIXEL);
  });

  it("keeps the ring token's reserved width while a percentage is repainted", async () => {
    const shipped = (await measured()).cases.shipped;
    if (shipped === undefined) throw new Error("the shipped row was not measured");
    expect(shipped.before.token.width).toBe(TOKEN_BOX);
    expect(shipped.renumbered.token.width).toBe(TOKEN_BOX);
    expect(shipped.renumbered.strip.width).toBe(shipped.before.strip.width);
  });

  it("drags the rings with the sibling item when our own anchor declaration is off", async () => {
    // The counterfactual. It is the reported defect, and it is why the fixed
    // measurement above means something.
    const unanchored = (await measured()).cases.unanchored;
    if (unanchored === undefined) throw new Error("the unanchored row was not measured");
    expect(unanchored.grown.strip.right - unanchored.before.strip.right).toBeGreaterThan(
      VISIBLE_CHANGE,
    );
    expect(unanchored.before.strip.right - unanchored.shrunk.strip.right).toBeGreaterThan(0);
  });
});
