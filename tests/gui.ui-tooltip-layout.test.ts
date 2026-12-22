import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createChartInspection, isPointerFocus } from "../src/ui/chart-inspection";
import { placeChartTooltip } from "../src/ui/tooltip-layout";

describe("chart tooltip collision bounds", () => {
  it.each([
    {
      name: "desktop before scroll",
      left: 209,
      top: 263,
      bounds: { left: 9, top: 85, width: 1407, height: 906 },
    },
    {
      name: "desktop regression at scrollTop160",
      left: 209,
      top: 103,
      bounds: { left: 9, top: 85, width: 1407, height: 906 },
    },
    {
      name: "narrow before scroll",
      left: 42,
      top: 324,
      bounds: { left: 9, top: 122, width: 357, height: 713 },
    },
    {
      name: "narrow regression at scrollTop160",
      left: 42,
      top: 164,
      bounds: { left: 9, top: 122, width: 357, height: 713 },
    },
  ])("keeps the entire tooltip inside the chart, $name", ({ left, top, bounds }) => {
    const chart = { left, top, width: Math.min(1008, bounds.width - 32), height: 260 };
    for (const anchor of [0, 0.125, 0.5, 1]) {
      const result = placeChartTooltip({
        chart,
        bounds,
        tooltip: { width: 240, height: 153 },
        anchor,
      });
      expect(result.visible).toBe(true);
      // One place in the chart, wherever the page is scrolled to.
      expect(result.top).toBe((260 - 153) / 2);
      expect(chart.left + result.left).toBeGreaterThanOrEqual(bounds.left + 8);
      expect(chart.left + result.left + 240).toBeLessThanOrEqual(bounds.left + bounds.width - 8);
    }
  });

  it("does not leave a floating tooltip when its chart scrolls out of view", () => {
    const result = placeChartTooltip({
      chart: { left: 40, top: -300, width: 300, height: 220 },
      bounds: { left: 9, top: 100, width: 350, height: 600 },
      tooltip: { width: 240, height: 153 },
      anchor: 0.5,
    });
    expect(result.visible).toBe(false);
  });

  it("caps the overlay width within a small resized inner viewport", () => {
    const chart = { left: 15, top: 100, width: 200, height: 220 };
    const bounds = { left: 9, top: 95, width: 180, height: 120 };
    const result = placeChartTooltip({
      chart,
      bounds,
      tooltip: { width: 240, height: 153 },
      anchor: 1,
    });
    // Horizontal collision stays inside the visible chart/card intersection
    // (174px).
    expect(result.maxWidth).toBe(158);
    expect(chart.left + result.left).toBeGreaterThanOrEqual(bounds.left + 8);
    expect(chart.left + result.left + 158).toBeLessThanOrEqual(bounds.left + bounds.width - 8);
  });

  it("keeps a tall tooltip's full content even when the plot itself is short", () => {
    const chart = { left: 40, top: 400, width: 600, height: 240 };
    const bounds = { left: 9, top: 60, width: 900, height: 700 };
    const result = placeChartTooltip({
      chart,
      bounds,
      tooltip: { width: 240, height: 430 },
      anchor: 0.5,
    });
    expect(result.visible).toBe(true);
    // The plot box is 240px tall: the overlay is centred over it, whole.
    expect(result.top).toBe((240 - 430) / 2);
    expect(result.maxWidth).toBeGreaterThanOrEqual(240);
    const styles = readFileSync(new URL("../src/ui/styles.css", import.meta.url), "utf8");
    expect(styles).toMatch(/\.qg-tooltip\s*\{[^}]*overflow:\s*hidden;/s);
    expect(styles).not.toMatch(/\.qg-tooltip\s*\{[^}]*overflow(?:-y)?:\s*(?:auto|scroll);/s);
    // The Session inspection is a two-column nowrap grid: one line per label
    // and value, tabular values right-aligned, 280–380px wide.
    expect(styles).toMatch(
      /\.qg-tooltip--session\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*280px;[^}]*max-width:\s*380px;/s,
    );
    expect(styles).toMatch(
      /\.qg-tooltip__group--series\s*\{[^}]*grid-template-columns:\s*8px minmax\(0, 1fr\) max-content;/s,
    );
    expect(styles).toMatch(/\.qg-tooltip__label\s*\{[^}]*white-space:\s*nowrap;/s);
    expect(styles).toMatch(
      /\.qg-tooltip__value\s*\{[^}]*font-variant-numeric:\s*tabular-nums;[^}]*white-space:\s*nowrap;[^}]*text-align:\s*right;/s,
    );
    // No chart's panel may clip a tooltip taller than its plot.
    expect(styles).toMatch(
      /\.qg-chart-shell__panel:has\(\.qg-tooltip\)\s*\{[^}]*overflow:\s*visible;/s,
    );
  });

  it("keeps one height on the chart for every point and scroll position", () => {
    for (const top of [112, 40, -60]) {
      for (const anchor of [0.1, 0.5, 0.9]) {
        const result = placeChartTooltip({
          chart: { left: 100, top, width: 600, height: 132 },
          bounds: { left: 0, top: 0, width: 800, height: 300 },
          tooltip: { width: 150, height: 44 },
          anchor,
        });
        expect(result.top).toBe((132 - 44) / 2);
      }
    }
  });

  it("lets a boundary event's time wrap inside a narrow tooltip", () => {
    // The tooltip clips its overflow, so a nowrap time is cut at 244px and
    // below; the head wraps and the time may break instead.
    const styles = readFileSync(new URL("../src/ui/styles.css", import.meta.url), "utf8");
    expect(styles).toMatch(/\.qg-usage-tooltip__event-head\s*\{[^}]*flex-wrap:\s*wrap;/s);
    expect(styles).toMatch(/\.qg-usage-tooltip__event-time\s*\{[^}]*white-space:\s*normal;/s);
    expect(styles).toMatch(/\.qg-usage-tooltip__event-time\s*\{[^}]*overflow-wrap:\s*anywhere;/s);
  });

  it("pins a tooltip that grows with its events to the chart's top", () => {
    // The Usage readout gains a block per boundary event. A centred box would
    // move every line as that height changed, so it stays at one top instead.
    for (const height of [44, 120]) {
      const result = placeChartTooltip({
        chart: { left: 100, top: 40, width: 600, height: 132 },
        bounds: { left: 0, top: 0, width: 800, height: 300 },
        tooltip: { width: 150, height },
        anchor: 0.3,
        vertical: "top",
      });
      expect(result.top).toBe(8);
    }
    // Taller than its plot: the visible top is as high as it may start.
    const taller = placeChartTooltip({
      chart: { left: 100, top: 40, width: 600, height: 132 },
      bounds: { left: 0, top: 0, width: 800, height: 300 },
      tooltip: { width: 150, height: 200 },
      anchor: 0.3,
      vertical: "top",
    });
    expect(taller.top).toBe(0);
  });

  it("starts a pinned tooltip no higher than the visible area", () => {
    // The chart begins above the scroller's viewport: the pin follows the
    // visible top instead of sitting off-screen.
    const result = placeChartTooltip({
      chart: { left: 100, top: 100, width: 600, height: 132 },
      bounds: { left: 0, top: 150, width: 800, height: 400 },
      tooltip: { width: 150, height: 44 },
      anchor: 0.3,
      vertical: "top",
    });
    expect(result.top).toBe(50);
  });

  it("shifts a pinned tooltip up just enough to stay above the visible bottom", () => {
    // It fits in the visible 100 units, but not below an 8-unit inset.
    const shifted = placeChartTooltip({
      chart: { left: 100, top: 100, width: 600, height: 132 },
      bounds: { left: 0, top: 100, width: 800, height: 100 },
      tooltip: { width: 150, height: 95 },
      anchor: 0.3,
      vertical: "top",
    });
    expect(shifted.top).toBe(5);
    // Taller than the visible area: it starts at the visible top, never above.
    const taller = placeChartTooltip({
      chart: { left: 100, top: 100, width: 600, height: 132 },
      bounds: { left: 0, top: 100, width: 800, height: 100 },
      tooltip: { width: 150, height: 120 },
      anchor: 0.3,
      vertical: "top",
    });
    expect(taller.top).toBe(0);
  });

  it("places the tooltip on the opposite half of the plot", () => {
    const chart = { left: 100, top: 100, width: 600, height: 260 };
    const bounds = { left: 0, top: 0, width: 800, height: 800 };
    const leftHalf = placeChartTooltip({
      chart,
      bounds,
      tooltip: { width: 240, height: 150 },
      anchor: 0.25,
    });
    const rightHalf = placeChartTooltip({
      chart,
      bounds,
      tooltip: { width: 240, height: 150 },
      anchor: 0.75,
    });
    const anchorLeft = chart.left + chart.width * 0.25;
    const anchorRight = chart.left + chart.width * 0.75;
    expect(chart.left + leftHalf.left).toBeGreaterThanOrEqual(anchorLeft);
    expect(chart.left + rightHalf.left + 240).toBeLessThanOrEqual(anchorRight);
  });

  it("honours a wider clearance for a wide stacked bar", () => {
    const chart = { left: 100, top: 100, width: 600, height: 260 };
    const bounds = { left: 0, top: 0, width: 800, height: 800 };
    const result = placeChartTooltip({
      chart,
      bounds,
      tooltip: { width: 240, height: 150 },
      anchor: 0.75,
      gap: 34,
    });
    const anchorRight = chart.left + chart.width * 0.75;
    expect(chart.left + result.left + 240).toBeLessThanOrEqual(anchorRight - 34 + 0.01);
  });

  it("clamps a narrow card overlay inside the card, not only the scroller", () => {
    const chart = { left: 40, top: 80, width: 160, height: 220 };
    const bounds = { left: 9, top: 60, width: 360, height: 700 };
    const result = placeChartTooltip({
      chart,
      bounds,
      tooltip: { width: 240, height: 153 },
      anchor: 0.9,
    });
    expect(result.maxWidth).toBe(144);
    expect(chart.left + result.left).toBeGreaterThanOrEqual(chart.left + 8);
    expect(chart.left + result.left + 144).toBeLessThanOrEqual(chart.left + chart.width - 8);
  });
});

describe("chart focus", () => {
  it("tells the focus a click leaves from the keyboard's", () => {
    const focus = (visible: boolean) =>
      ({
        currentTarget: { matches: (selector: string) => selector === ":focus-visible" && visible },
      }) as unknown as FocusEvent;
    expect(isPointerFocus(focus(false))).toBe(true);
    expect(isPointerFocus(focus(true))).toBe(false);

    const inspection = createChartInspection();
    inspection.inspectFocus(2, focus(false));
    expect(inspection.active()).toBeUndefined();
    inspection.inspectFocus(2, focus(true));
    expect(inspection.active()).toBe(2);
  });

  it("passes the focus event in every chart that opens a tooltip on focus", () => {
    for (const chart of ["usage", "model-usage", "session", "usage-window"]) {
      const source = readFileSync(
        new URL(`../src/ui/components/${chart}-chart.tsx`, import.meta.url),
        "utf8",
      );
      expect(source).toMatch(
        /onFocus=\{\(event\) =>\s*(\{\s*)?inspection\.inspectFocus\(.*, event\)/,
      );
    }
  });
});
