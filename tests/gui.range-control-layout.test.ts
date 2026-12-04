import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { renderLayoutDom } from "./helpers/resident-layout-browser.js";

/**
 * Range-control fit contract.
 *
 * The Usage and Analytics range controls live in the panel's second topbar. The
 * defect the owner could see was a horizontal scrollbar and a cut-off
 * "Lifetime": every segment keeps its label's content width (`flex: 0 0 auto`,
 * `white-space: nowrap`), so the control's width is the *sum* of its labels, and
 * a fixed step could not keep that sum inside a narrow row. The box was clamped
 * by `max-width: 100%` while its segments were painted outside it — the frame
 * clipped the last label and the pane scrolled.
 *
 * The stylesheet checks below pin the shape of the answer (content-sized items,
 * never an x-scroller, a continuous scale instead of breakpoints, a ring slot
 * that is always in the flow). The rendered check measures the real control in
 * the real panel shell at the widths the owner uses, and a local Chromium makes
 * that measurable; CI may not have one, so it skips there.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCT_STYLES = readFileSync(path.join(repoRoot, "src/ui/styles.css"), "utf8");
const DOCUMENT_STYLES = readFileSync(path.join(repoRoot, "src/ui/base.css"), "utf8");
const NATIVE_STYLES = readFileSync(path.join(repoRoot, "src/native/native.css"), "utf8");
/**
 * The published segmented-control sheet owns the browser's base geometry (its
 * label span truncates with an ellipsis, which is exactly the clipped text the
 * owner reported). The probe reads it so it measures the shipped control, not a
 * hand copy of it; without the package the browser variant is skipped.
 */
const LIBRARY_STYLES_PATH = path.join(
  repoRoot,
  "node_modules/@opencode/ui/src/navigation/segmented-control/segmented-control.css",
);
const LIBRARY_STYLES = existsSync(LIBRARY_STYLES_PATH)
  ? readFileSync(LIBRARY_STYLES_PATH, "utf8")
  : undefined;

/** First exact CSS rule body for a selector; an absent selector is an empty body. */
function cssRule(source: string, selector: string): string {
  return cssRules(source, selector)[0] ?? "";
}

/**
 * A declaration block with its whitespace collapsed, so a wrapped math
 * expression is still read as one claim: the formatter decides where a line
 * breaks, not what the sheet says.
 */
function collapsed(body: string): string {
  return body.replace(/\s+/gu, " ").trim();
}

/**
 * Every rule body declared for one exact selector, in source order. A rule is
 * matched by its whole selector text, so a descendant rule declared inside an
 * `@container` block is not mistaken for the top-level one.
 */
function cssRules(source: string, selector: string): string[] {
  const bodies: string[] = [];
  let index = source.indexOf("{");
  while (index !== -1) {
    const previous = Math.max(source.lastIndexOf("}", index), source.lastIndexOf("{", index - 1));
    const head = source
      .slice(previous + 1, index)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .trim();
    let cursor = index;
    if (head === selector) {
      let depth = 0;
      for (; cursor < source.length; cursor += 1) {
        if (source[cursor] === "{") depth += 1;
        else if (source[cursor] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      bodies.push(source.slice(index + 1, cursor));
    }
    index = source.indexOf("{", cursor + 1);
  }
  return bodies;
}

/** Bodies of every `@container` block, nested braces included. */
function containerBlocks(source: string): string[] {
  const blocks: string[] = [];
  let start = source.indexOf("@container");
  while (start !== -1) {
    const open = source.indexOf("{", start);
    if (open === -1) break;
    let depth = 0;
    let cursor = open;
    for (; cursor < source.length; cursor += 1) {
      if (source[cursor] === "{") depth += 1;
      else if (source[cursor] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    blocks.push(source.slice(open + 1, cursor));
    start = source.indexOf("@container", cursor);
  }
  return blocks;
}

describe("Range control fit contract", () => {
  it("sizes the control by its labels instead of scrolling or hiding the overflow", () => {
    const control = cssRule(PRODUCT_STYLES, '.qg-range[data-slot="segmented-control-v2"]');
    expect(control).toContain("width: auto");
    expect(control).toContain("overflow: visible");
    expect(control).not.toContain("overflow-x: auto");

    const usage = cssRule(PRODUCT_STYLES, '.qg-usage-range[data-slot="segmented-control-v2"]');
    expect(usage).toContain("overflow: visible");
    expect(usage).not.toContain("overflow-x: auto");

    // The panel sheet must not re-fix a width or a scroller the product sheet
    // has stopped using; it only tightens the same content-sized control.
    const panel = cssRule(
      NATIVE_STYLES,
      '.qg-panel-root .qg-range[data-slot="segmented-control-v2"]',
    );
    expect(panel).toContain("width: auto");
    expect(panel).toContain("overflow: visible");

    // Hiding a scrollbar is not a fit: nothing may claim the scrollbar away.
    expect(PRODUCT_STYLES).not.toContain("scrollbar-width: none");
    expect(NATIVE_STYLES).not.toContain("scrollbar-width: none");
  });

  it("keeps every segment at its label's width, so the sum is the control's width", () => {
    const item = cssRule(PRODUCT_STYLES, '.qg-range [data-slot="segmented-control-v2-item"]');
    expect(item).toContain("flex: 0 0 auto");
    expect(item).toContain("white-space: nowrap");

    const nativeItem = cssRule(
      NATIVE_STYLES,
      '.qg-panel-root .qg-range [data-slot="segmented-control-v2-item"]',
    );
    expect(nativeItem).toContain("flex: 0 0 auto");
    expect(nativeItem).toContain("white-space: nowrap");
  });

  it("scales the labels from the topbar's own width instead of fixed steps", () => {
    // The container is the topbar, so `cqi` answers with the width the panel
    // actually gives the controls — not the window's, which is much wider than
    // the Native side panel.
    expect(
      cssRules(PRODUCT_STYLES, ".qg-topbar").some((body) =>
        body.includes("container-type: inline-size"),
      ),
    ).toBe(true);

    const graded = containerBlocks(PRODUCT_STYLES).filter((block) =>
      block.includes('.qg-topbar .qg-range [data-slot="segmented-control-v2-item"]'),
    );
    expect(graded).toHaveLength(1);
    const scale = graded[0] ?? "";
    expect(scale).toContain("font-size: clamp(");
    // Padding, the ring's slot and its gap are set as properties here, because
    // the segment's padding is derived from them (see the mirror test below).
    expect(scale).toContain("--qg-range-segment-pad: clamp(");
    expect(scale).toContain("cqi");

    // The ring's slot is part of every segment's width in both states: the
    // scale reaches the ring too, and no rule swaps the slot for `display`.
    expect(scale).toContain("--qg-range-slot: clamp(");
    expect(scale).toContain("--qg-range-slot-gap: clamp(");
    expect(PRODUCT_STYLES).toMatch(
      /\.qg-range__slot,\s*\.qg-range__spinner \{[^}]*width: var\(--qg-range-slot\)/s,
    );
    const ring = cssRule(PRODUCT_STYLES, ".qg-range__spinner");
    expect(ring).toContain("opacity: 0");
    expect(ring).not.toContain("display: none");
    expect(cssRule(PRODUCT_STYLES, '.qg-range__spinner[data-pending="true"]')).toContain(
      "opacity: 1",
    );

    // A staircase of fixed steps is what left the widths between them too wide.
    const itemSteps = containerBlocks(PRODUCT_STYLES).filter((block) => block.includes("qg-range"));
    expect(itemSteps).toHaveLength(1);
  });

  it("mirrors the ring's slot so a label is centred on the segment that carries it", () => {
    // The mirror is what the segment's padding pays for: half a slot per side,
    // taken from the base value the graded scale starts at. A restated clamp is
    // what would let the two drift apart, so the padding is the derived one.
    const mirrored = collapsed(
      cssRule(
        PRODUCT_STYLES,
        '.qg-range [data-slot="segmented-control-v2-item"]:has(.qg-range__label)',
      ),
    );
    expect(mirrored).toContain("padding-inline: max( 0px,");
    expect(mirrored).toContain("var(--qg-range-segment-pad) -");
    expect(mirrored).toContain("(var(--qg-range-slot-gap) + var(--qg-range-slot)) / 2");

    // Both slots are the same size in both states, which is the whole point: a
    // leading slot that could shrink would move the label it is meant to centre.
    const size = /\.qg-range__slot,\s*\.qg-range__spinner \{([^}]*)\}/s.exec(PRODUCT_STYLES);
    expect(collapsed(size?.[1] ?? "")).toContain("flex: 0 0 auto");
    expect(collapsed(size?.[1] ?? "")).toContain("height: var(--qg-range-slot)");
  });
});

/** A local Chromium makes the computed-layout check possible; CI may not have one. */
const layoutBrowser = [
  process.env.QG_LAYOUT_BROWSER,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((candidate): candidate is string => Boolean(candidate) && existsSync(candidate));

/** The Usage range's five labels, and the Analytics range's four. */
const USAGE_LABELS = ["Current", "24h", "7d", "30d", "Lifetime"] as const;
const RANGE_LABELS = ["24h", "7 days", "30 days", "Lifetime"] as const;

/** `RangeLabel` from `src/ui/components/range-label.tsx`. */
function rangeLabel(label: string, pending: boolean): string {
  return `<span class="qg-range__label"${pending ? ' aria-busy="true"' : ""}><span class="qg-range__slot" aria-hidden="true"></span>${label}<span class="qg-range__spinner" aria-hidden="true"${
    pending ? ' data-pending="true"' : ""
  }></span></span>`;
}

/**
 * `SegmentedControlItem`. The browser variant nests the content in the public
 * label span; the Native one renders it directly, exactly as `src/native/ui.tsx`
 * and `@opencode/ui` do.
 */
function item(variant: "native" | "browser", content: string, selected: boolean): string {
  const state =
    variant === "native" ? `role="radio" aria-checked="${selected}"` : `aria-pressed="${selected}"`;
  const mark = variant === "native" ? "data-selected" : "data-pressed";
  const inner =
    variant === "native"
      ? content
      : `<span data-slot="segmented-control-v2-item-label">${content}</span>`;
  return `<button type="button" ${state} tabindex="${selected ? 0 : -1}" data-slot="segmented-control-v2-item" class="qg-segmented__item"${
    selected ? ` ${mark}` : ""
  }>${inner}</button>`;
}

interface RangeControlOptions {
  variant: "native" | "browser";
  kind: "usage" | "range";
  pending?: boolean;
  /** The selected segment; Analytics opens on "7 days" and Usage on "7d". */
  selected?: number;
  /** Draw the pill the library paints over the selected segment. */
  indicator?: boolean;
}

function controlMarkup(options: RangeControlOptions): string {
  const { variant, kind } = options;
  const pending = options.pending === true;
  const labels = kind === "usage" ? USAGE_LABELS : RANGE_LABELS;
  const selectedIndex = options.selected ?? (kind === "usage" ? 2 : 1);
  const items = labels
    .map((label, index) =>
      item(
        variant,
        // Only the Analytics control carries the prefetch ring; Usage does not.
        kind === "usage" ? label : rangeLabel(label, pending && index === 0),
        index === selectedIndex,
      ),
    )
    .join("");
  // The library renders the pill only once it has measured the selected
  // segment, so a static probe has to ask for it.
  const indicator =
    options.indicator === true
      ? '<span data-slot="segmented-control-v2-indicator" aria-hidden="true"></span>'
      : "";
  const classes =
    kind === "usage" ? "qg-segmented qg-range qg-usage-range" : "qg-segmented qg-range";
  return `<div role="${variant === "native" ? "radiogroup" : "group"}" aria-label="${
    kind === "usage" ? "Usage range" : "Time range"
  }" class="${classes}" data-slot="segmented-control-v2">${indicator}${items}</div>`;
}

/**
 * The panel's second topbar, as `panel.tsx` and `app.tsx` render it. `extra`
 * carries the attributes a probe needs on the copy itself.
 */
function panelShell(name: string, width: number, control: string, extra = ""): string {
  return `<div class="probe-copy"${extra} style="width:${width}px">
    <div class="qg-native qg-panel-root" data-probe="${name}">
      <div class="qg-app">
        <header class="qg-chrome">
          <nav class="qg-topbar__brand" aria-label="Views">
            <button type="button" class="qg-topbar__link qg-nav-icon" aria-label="Quota">Quota</button>
            <button type="button" class="qg-topbar__link qg-nav-icon" aria-label="Analytics">Analytics</button>
          </nav>
          <div class="qg-topbar__actions">
            <div class="qg-stale-group"><span class="qg-stale">Display settings may be stale</span><button type="button" class="qg-stale__retry">Retry</button></div>
            <button type="button" class="qg-topbar__link" aria-label="Settings">Settings</button>
          </div>
        </header>
        <div class="qg-frame">
          <header class="qg-topbar">
            <div class="qg-topbar__left">
              <nav class="qg-frame-tab qg-analytics-tabs" aria-label="Quota views">
                <a href="#quota">Quota</a>
                <a href="#usage" aria-current="page">Usage</a>
                <a href="#models">Models</a>
              </nav>
            </div>
            <div class="qg-topbar__actions">${control}</div>
          </header>
          <main class="qg-main"><p>Pane body</p></main>
        </div>
      </div>
    </div>
  </div>`;
}

/**
 * One page, one viewport, every copy stacked at a fixed width. The probe reads
 * the shipped stylesheets, so the rules it measures are the shipped ones, and
 * the viewport stays above the 720px media query: each copy is measured with
 * the wide-panel padding the media query never gives it — the strict case.
 */
function layoutHarness(copies: readonly string[]): string {
  const measure = `
const round = (value) => Math.round(value * 100) / 100;
const pad = (element, side) => parseFloat(getComputedStyle(element)[side]) || 0;
const textWidth = (element) => {
  const node = [...element.childNodes].find(
    (child) => child.nodeType === 3 && child.textContent.trim() !== "",
  );
  if (!node) return null;
  const range = document.createRange();
  range.selectNodeContents(node);
  return range.getBoundingClientRect().width;
};
const panels = {};
for (const panel of document.querySelectorAll("[data-probe]")) {
  const copy = panel.parentElement;
  const frame = panel.querySelector(".qg-frame");
  const topbar = panel.querySelector(".qg-frame > .qg-topbar");
  const control = panel.querySelector(".qg-range");
  const rect = control.getBoundingClientRect();
  const items = [...control.querySelectorAll('[data-slot="segmented-control-v2-item"]')];
  panels[panel.getAttribute("data-probe")] = {
    copy: { clientWidth: copy.clientWidth, scrollWidth: copy.scrollWidth },
    pane: {
      clientWidth: panel.clientWidth,
      scrollWidth: panel.scrollWidth,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    },
    frame: { clientWidth: frame.clientWidth, scrollWidth: frame.scrollWidth },
    topbar: {
      clientWidth: topbar.clientWidth,
      scrollWidth: topbar.scrollWidth,
      height: round(topbar.getBoundingClientRect().height),
      available: round(topbar.clientWidth - pad(topbar, "paddingLeft") - pad(topbar, "paddingRight")),
    },
    control: {
      left: round(rect.left),
      right: round(rect.right),
      contentLeft: round(rect.left + pad(control, "paddingLeft")),
      contentRight: round(rect.right - pad(control, "paddingRight")),
      clientWidth: control.clientWidth,
      scrollWidth: control.scrollWidth,
      height: round(rect.height),
      fontSize: getComputedStyle(items[0]).fontSize,
    },
    itemsSum: round(items.reduce((sum, item) => sum + item.getBoundingClientRect().width, 0)),
    items: items.map((item) => {
      const itemRect = item.getBoundingClientRect();
      const label = item.querySelector('[data-slot="segmented-control-v2-item-label"]');
      const range = item.querySelector(".qg-range__label");
      return {
        text: item.textContent.trim(),
        left: round(itemRect.left),
        right: round(itemRect.right),
        width: round(itemRect.width),
        // The box the label has to fit in, taken from the same border box its
        // text was measured in. clientWidth is a rounded integer and the padding
        // is printed to two decimals, so subtracting those two here reported the
        // content box up to half a pixel narrow — enough to fail a label that
        // really fits.
        contentWidth: itemRect.width - pad(item, "paddingLeft") - pad(item, "paddingRight"),
        clientWidth: item.clientWidth,
        scrollWidth: item.scrollWidth,
        textWidth: textWidth(range ?? label ?? item),
        labelClientWidth: label === null ? null : label.clientWidth,
        labelScrollWidth: label === null ? null : label.scrollWidth,
      };
    }),
    selection: {
      marked: control.querySelectorAll("[data-selected], [data-pressed]").length,
      checked: control.querySelectorAll(
        '[aria-checked="true"], [aria-pressed="true"]',
      ).length,
      roving: items.map((item) => item.getAttribute("tabindex")).join(","),
    },
  };
}
const output = document.getElementById("layout-result");
if (output) output.textContent = JSON.stringify({ innerWidth: window.innerWidth, panels });
`;
  return `<!doctype html>
<html lang="en" data-color-scheme="dark">
<head>
<meta charset="utf-8" />
<title>Range control layout probe</title>
<style>
${LIBRARY_STYLES ?? ""}
${PRODUCT_STYLES}
${DOCUMENT_STYLES}
${NATIVE_STYLES}
html, body { margin: 0; }
.probe-copy { padding-block: 8px; }
/* The pane height belongs to the host; the widths under test are the copies'. */
.qg-panel-root { height: 300px; }
#layout-result { position: fixed; left: -10000px; top: 0; }
</style>
</head>
<body>
${copies.join("\n")}
<pre id="layout-result"></pre>
<script>${measure}</script>
</body>
</html>`;
}

interface MeasuredItem {
  text: string;
  left: number;
  right: number;
  width: number;
  contentWidth: number;
  clientWidth: number;
  scrollWidth: number;
  textWidth: number | null;
  labelClientWidth: number | null;
  labelScrollWidth: number | null;
}

interface MeasuredPanel {
  copy: { clientWidth: number; scrollWidth: number };
  pane: { clientWidth: number; scrollWidth: number; overflow: number };
  frame: { clientWidth: number; scrollWidth: number };
  topbar: { clientWidth: number; scrollWidth: number; height: number; available: number };
  control: {
    left: number;
    right: number;
    contentLeft: number;
    contentRight: number;
    clientWidth: number;
    scrollWidth: number;
    height: number;
    fontSize: string;
  };
  itemsSum: number;
  items: MeasuredItem[];
  selection: { marked: number; checked: number; roving: string };
}

interface LayoutProbe {
  innerWidth: number;
  panels: Record<string, MeasuredPanel>;
}

/** One `<pre>` payload out of a dumped DOM, with its entities decoded. */
function probeResult(dom: string, id: string): unknown {
  const captured = new RegExp(`<pre id="${id}">([\\s\\S]*?)</pre>`).exec(dom);
  if (captured?.[1] === undefined || captured[1] === "") {
    throw new Error(`the range control probe produced no ${id}; output tail: ${dom.slice(-2000)}`);
  }
  return JSON.parse(
    captured[1]
      .replaceAll("&quot;", '"')
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&"),
  );
}

function runLayoutProbe(html: string): LayoutProbe {
  if (layoutBrowser === undefined) throw new Error("no local Chromium is available");
  const scratch = mkdtempSync(path.join(os.tmpdir(), "qg-range-layout-"));
  const page = path.join(scratch, "range.html");
  writeFileSync(page, html, "utf8");
  try {
    const dom = execFileSync(
      layoutBrowser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        `--user-data-dir=${path.join(scratch, "profile")}`,
        // Above the product's 720px breakpoint: every copy is measured with the
        // wide-panel padding the media query would otherwise relax.
        "--window-size=900,1200",
        "--dump-dom",
        pathToFileURL(page).href,
      ],
      { encoding: "utf8", timeout: 120_000, maxBuffer: 128 * 1024 * 1024, windowsHide: true },
    );
    return probeResult(dom, "layout-result") as LayoutProbe;
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

/** A border box and, beside it, the content box the same element paints into. */
interface MeasuredBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  center: number;
  contentLeft: number;
  contentRight: number;
  contentTop: number;
  contentBottom: number;
}

interface PillReading {
  selected: string;
  control: MeasuredBox;
  segment: MeasuredBox;
  /** The library's pill, or `null` on the Native control, which paints the
   *  selected segment itself instead of drawing an indicator over it. */
  pill: MeasuredBox | null;
  text: { left: number; right: number; center: number };
  overflow: number;
}

interface PillProbe {
  innerWidth: number;
  pills: Record<string, { initial?: PillReading; remeasured?: PillReading }>;
}

/**
 * The pill the library draws over the selected segment is that segment's own
 * box: `measureOffset` reads the button's `offsetLeft`/`offsetWidth`, and the
 * indicator is stretched from the control's top to its bottom. A probe page has
 * no hydrated component to write those numbers, so this script writes them with
 * the same rule before it measures. What the assertions then hold the shipped
 * sheet to is the geometry the owner saw: the label on its segment's centre, and
 * the pill covering that segment inside the track's content box.
 *
 * The re-measure is the one the component's ResizeObserver performs: the panel is
 * resized across the scale's edge — type, padding, gap and slot all change at
 * once — and the pill is re-derived from the live segment with no timer and no
 * frame in between, because reading a box flushes the layout the same way.
 */
const PILL_MEASURE = `
const round = (value) => Math.round(value * 100) / 100;
const box = (element) => {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const edge = (side) => parseFloat(style["border" + side + "Width"]) || 0;
  const pad = (side) => parseFloat(style["padding" + side]) || 0;
  return {
    left: round(rect.left),
    right: round(rect.right),
    top: round(rect.top),
    bottom: round(rect.bottom),
    width: round(rect.width),
    center: round((rect.left + rect.right) / 2),
    contentLeft: round(rect.left + edge("Left") + pad("Left")),
    contentRight: round(rect.right - edge("Right") - pad("Right")),
    contentTop: round(rect.top + edge("Top") + pad("Top")),
    contentBottom: round(rect.bottom - edge("Bottom") - pad("Bottom")),
  };
};
const textBox = (label) => {
  const node = [...label.childNodes].find(
    (child) => child.nodeType === 3 && child.textContent.trim() !== "",
  );
  const range = document.createRange();
  range.selectNodeContents(node);
  const rect = range.getBoundingClientRect();
  return { left: round(rect.left), right: round(rect.right), center: round((rect.left + rect.right) / 2) };
};
const stamp = (control) => {
  const pressed = control.querySelector("[data-pressed], [data-selected]");
  const indicator = control.querySelector('[data-slot="segmented-control-v2-indicator"]');
  if (!pressed || !indicator) return;
  indicator.style.width = pressed.offsetWidth + "px";
  indicator.style.transform = "translateX(" + pressed.offsetLeft + "px)";
};
const read = (copy) => {
  const control = copy.querySelector('[data-slot="segmented-control-v2"]');
  stamp(control);
  const pressed = control.querySelector("[data-pressed], [data-selected]");
  const indicator = control.querySelector('[data-slot="segmented-control-v2-indicator"]');
  const label = pressed.querySelector(".qg-range__label");
  return {
    selected: label === null ? pressed.textContent.trim() : label.textContent.trim(),
    control: box(control),
    segment: box(pressed),
    pill: indicator === null ? null : box(indicator),
    text: textBox(label),
    overflow: control.scrollWidth - control.clientWidth,
  };
};
const pills = {};
for (const copy of document.querySelectorAll("[data-pill]")) {
  const name = copy.getAttribute("data-pill");
  const sample = { initial: read(copy) };
  const remeasured = copy.getAttribute("data-remeasure");
  if (remeasured !== null) {
    copy.style.width = remeasured + "px";
    sample.remeasured = read(copy);
  }
  pills[name] = sample;
}
const output = document.getElementById("pill-result");
if (output) output.textContent = JSON.stringify({ innerWidth: window.innerWidth, pills });
`;

/**
 * The pill probe reuses the panel shell and the shipped sheets of the layout
 * probe above. Each copy carries the width it is resized to, and the script
 * measures every copy once before that change and once after it.
 */
function pillHarness(
  copies: readonly { name: string; width: number; remeasure: number; control: string }[],
): string {
  return `<!doctype html>
<html lang="en" data-color-scheme="dark">
<head>
<meta charset="utf-8" />
<title>Range control pill probe</title>
<style>
${LIBRARY_STYLES ?? ""}
${PRODUCT_STYLES}
${DOCUMENT_STYLES}
${NATIVE_STYLES}
html, body { margin: 0; }
.probe-copy { padding-block: 8px; }
/* The pane height belongs to the host; the widths under test are the copies'. */
.qg-panel-root { height: 300px; }
#pill-result { position: fixed; left: -10000px; top: 0; }
</style>
</head>
<body>
${copies
  .map((copy) =>
    panelShell(
      copy.name,
      copy.width,
      copy.control,
      ` data-pill="${copy.name}" data-remeasure="${copy.remeasure}"`,
    ),
  )
  .join("\n")}
<pre id="pill-result"></pre>
<script>${PILL_MEASURE}</script>
</body>
</html>`;
}

async function runPillProbe(html: string): Promise<PillProbe> {
  if (layoutBrowser === undefined) throw new Error("no local Chromium is available");
  return probeResult(
    await renderLayoutDom(html, { width: 900, height: 1200 }),
    "pill-result",
  ) as PillProbe;
}

/** The owner's panel widths, plus every step between them: a gap is the defect. */
const PANEL_WIDTHS = [
  ...new Set([620, 480, 360, 300, 260, ...Array.from({ length: 19 }, (_, i) => 260 + i * 20)]),
].sort((left, right) => right - left);

const VARIANTS = ["native", "browser"] as const;
const KINDS = ["usage", "range"] as const;

/**
 * Panels on both sides of the graded scale's 360px edge, and the width each copy
 * is resized to before its second measurement.
 */
const PILL_WIDTHS = [
  { width: 620, remeasure: 300 },
  { width: 300, remeasure: 620 },
  { width: 360, remeasure: 260 },
  { width: 260, remeasure: 360 },
] as const;

/**
 * One pixel: the tolerance the rendered pill needs, and the one measurement in
 * these contracts that is not sub-pixel. The library places and sizes the pill
 * from `offsetLeft`/`offsetWidth`, which are rounded to whole pixels, so each of
 * its edges may sit half a pixel inside the segment it covers. The label's own
 * geometry is compared without it.
 */
const ROUNDED_EDGE = 1;

function measured(probe: LayoutProbe, name: string): MeasuredPanel {
  const panel = probe.panels[name];
  if (panel === undefined) throw new Error(`the probe measured no ${name} panel`);
  return panel;
}

/**
 * A binary-float margin, not layout slack.
 *
 * The box a label has to fit is `contentWidth + 0.5`: half a pixel of layout
 * unit rounding, which the contract grants. Both numbers in that comparison come
 * from border boxes of the same rendering, so the only error left is the float
 * representation of a subtraction, ~1e-13 relative. At 1e-6 relative — 2e-5px on
 * a 20px label — the margin is more than four orders of magnitude below the
 * 0.5px the contract allows, and below one layout unit (1/64px), so it cannot
 * pass a label that overflows its content box; it only stops the comparison from
 * failing on the last bit of a double.
 */
function floatSlack(magnitude: number): number {
  return Math.abs(magnitude) * 1e-6;
}

describe.skipIf(layoutBrowser === undefined)("Range control rendered layout", () => {
  const copies = VARIANTS.flatMap((variant) =>
    variant === "browser" && LIBRARY_STYLES === undefined
      ? []
      : KINDS.flatMap((kind) =>
          PANEL_WIDTHS.map((width) =>
            panelShell(
              `${variant}-${kind}-${width}`,
              width,
              controlMarkup({ variant, kind, pending: false }),
            ),
          ),
        ),
  );

  it("fits every choice inside the control at every panel width, with nothing clipped", () => {
    const probe = runLayoutProbe(layoutHarness(copies));
    expect(probe.innerWidth).toBeGreaterThan(720);

    for (const variant of VARIANTS) {
      if (variant === "browser" && LIBRARY_STYLES === undefined) continue;
      for (const kind of KINDS) {
        for (const width of PANEL_WIDTHS) {
          const name = `${variant}-${kind}-${width}`;
          const panel = measured(probe, name);
          const where = `${name} (${width}px panel)`;

          // The content actually fits: the sum of the labels stays inside the
          // row the panel gives the control.
          expect(panel.itemsSum, where).toBeLessThanOrEqual(panel.topbar.available + 0.5);

          // No horizontal scrollbar anywhere in the chain: pane, frame, topbar,
          // and the control itself.
          expect(panel.pane.overflow, where).toBeLessThanOrEqual(0);
          expect(panel.pane.scrollWidth, where).toBeLessThanOrEqual(panel.pane.clientWidth);
          expect(panel.copy.scrollWidth, where).toBeLessThanOrEqual(panel.copy.clientWidth);
          expect(panel.frame.scrollWidth, where).toBeLessThanOrEqual(panel.frame.clientWidth);
          expect(panel.topbar.scrollWidth, where).toBeLessThanOrEqual(panel.topbar.clientWidth);
          expect(panel.control.scrollWidth, where).toBeLessThanOrEqual(panel.control.clientWidth);

          // Every label is drawn inside the control's content box, and no
          // segment clips its own text — the "Lifetime" cut-off.
          for (const item of panel.items) {
            const at = `${where} "${item.text}"`;
            expect(item.left, at).toBeGreaterThanOrEqual(panel.control.contentLeft - 0.5);
            expect(item.right, at).toBeLessThanOrEqual(panel.control.contentRight + 0.5);
            expect(item.scrollWidth, at).toBeLessThanOrEqual(item.clientWidth + 0.5);
            if (item.labelClientWidth !== null) {
              expect(item.labelScrollWidth, at).toBeLessThanOrEqual(item.labelClientWidth + 0.5);
            }
            if (item.textWidth !== null) {
              // The label's own text, against the box its segment gives it. Both
              // sides are read from the same border box and neither is rounded
              // before the comparison, so the 0.5px is the whole allowance and
              // only float noise is waived on top of it.
              expect(item.textWidth, at).toBeLessThanOrEqual(
                item.contentWidth + 0.5 + floatSlack(item.contentWidth),
              );
            }
          }

          // Every choice stays reachable and its selected state stays
          // observable: one roving tab stop, one marked and checked segment.
          expect(panel.selection.marked, where).toBe(1);
          expect(panel.selection.checked, where).toBe(1);
          const tabIndexes = panel.selection.roving.split(",");
          expect(
            tabIndexes.filter((value) => value === "0"),
            where,
          ).toHaveLength(1);
          expect(
            tabIndexes.filter((value) => value === "-1"),
            where,
          ).toHaveLength(tabIndexes.length - 1);
        }
      }
    }
  }, 150_000);

  it("keeps the control the same size before and after a pending ring appears", () => {
    const widths = [620, 360, 300, 260] as const;
    const probe = runLayoutProbe(
      layoutHarness(
        widths.flatMap((width) => [
          panelShell(
            `idle-${width}`,
            width,
            controlMarkup({ variant: "native", kind: "range", pending: false }),
          ),
          panelShell(
            `pending-${width}`,
            width,
            controlMarkup({ variant: "native", kind: "range", pending: true }),
          ),
        ]),
      ),
    );

    for (const width of widths) {
      const idle = measured(probe, `idle-${width}`);
      const pending = measured(probe, `pending-${width}`);
      // The ring's slot is reserved in both states, so only its opacity moves:
      // no segment, no control and no topbar changes size.
      expect(pending.control.height, `${width}px`).toBe(idle.control.height);
      expect(pending.control.clientWidth, `${width}px`).toBe(idle.control.clientWidth);
      expect(pending.topbar.height, `${width}px`).toBe(idle.topbar.height);
      expect(
        pending.items.map((item) => item.width),
        `${width}px`,
      ).toEqual(idle.items.map((item) => item.width));
      // A compact control: it never grows the topbar it sits in.
      expect(idle.control.height, `${width}px`).toBeLessThanOrEqual(28);
    }
  }, 150_000);

  it("keeps the selected pill centred on the segment it covers, for every range and after a re-measure", async () => {
    const copies = VARIANTS.flatMap((variant) =>
      variant === "browser" && LIBRARY_STYLES === undefined
        ? []
        : PILL_WIDTHS.flatMap(({ width, remeasure }) =>
            RANGE_LABELS.map((_, selected) => ({
              name: `${variant}-${width}-${selected}`,
              width,
              remeasure,
              control: controlMarkup({
                variant,
                kind: "range",
                selected,
                indicator: variant === "browser",
              }),
            })),
          ),
    );
    const probe = await runPillProbe(pillHarness(copies));
    expect(probe.innerWidth).toBeGreaterThan(720);

    // Every range the control can select was measured, so "centred" is not the
    // luck of one segment.
    expect(Object.keys(probe.pills)).toHaveLength(copies.length);
    const selectedLabels = Object.values(probe.pills).map((sample) => sample.initial?.selected);
    expect([...new Set(selectedLabels)].sort()).toEqual([...RANGE_LABELS].sort());

    for (const [name, sample] of Object.entries(probe.pills)) {
      const initial = sample.initial;
      if (initial === undefined) throw new Error(`the probe measured no ${name} pill`);
      // The re-measure was real: the panel changed width, so the type, the
      // padding, the gap and the slot changed with it.
      expect(sample.remeasured?.control.width, name).not.toBe(initial.control.width);

      for (const phase of ["initial", "remeasured"] as const) {
        const reading = sample[phase];
        if (reading === undefined) continue;
        const where = `${name} ${phase}`;
        // The label sits on its segment's centre, and inside it: the whole
        // defect was a label half a ring slot left of that centre.
        expect(Math.abs(reading.text.center - reading.segment.center), where).toBeLessThanOrEqual(
          0.5,
        );
        expect(reading.text.left, where).toBeGreaterThanOrEqual(reading.segment.left);
        expect(reading.text.right, where).toBeLessThanOrEqual(reading.segment.right);
        expect(reading.overflow, where).toBeLessThanOrEqual(0);
        if (reading.pill === null) continue;
        // The pill is that segment's box, to the pixel the library's own
        // measurement can round to: it writes `offsetLeft` and `offsetWidth`,
        // which are integers, so each edge may sit up to half a pixel in.
        // Everything else below is compared without that allowance.
        expect(Math.abs(reading.pill.left - reading.segment.left), where).toBeLessThanOrEqual(
          ROUNDED_EDGE,
        );
        expect(Math.abs(reading.pill.right - reading.segment.right), where).toBeLessThanOrEqual(
          ROUNDED_EDGE,
        );
        // So the pill is centred on the label it covers ...
        expect(Math.abs(reading.pill.center - reading.text.center), where).toBeLessThanOrEqual(
          ROUNDED_EDGE,
        );
        // ... and stays inside the track's content box, side to side and top to
        // bottom: no edge of it pokes past the track it is drawn in.
        expect(reading.pill.left, where).toBeGreaterThanOrEqual(
          reading.control.contentLeft - ROUNDED_EDGE,
        );
        expect(reading.pill.right, where).toBeLessThanOrEqual(
          reading.control.contentRight + ROUNDED_EDGE,
        );
        expect(reading.pill.top, where).toBeGreaterThanOrEqual(
          reading.control.contentTop - ROUNDED_EDGE,
        );
        expect(reading.pill.bottom, where).toBeLessThanOrEqual(
          reading.control.contentBottom + ROUNDED_EDGE,
        );
      }
    }
  }, 150_000);
});
