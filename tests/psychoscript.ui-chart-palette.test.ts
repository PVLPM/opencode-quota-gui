import { describe, expect, it, vi } from "vitest";
import {
  buildChartPalette,
  type ChartPalettes,
  chartPaletteDigest,
  createChartPalette,
} from "../src/psychoscript/ui/charts/chart-palette.js";
import { A_THEME, createFakeTheme, themeAnswers } from "./helpers/psychoscript-theme.js";

/**
 * The window's chart inks, and the theme they follow.
 *
 * Three properties are pinned here, and none of them is visible in a figure:
 *
 * - Each palette field resolves from the 1.4.0 variable it stands for
 *   (`74e8fcfd:src/ui/styles.css:17-71`), either as the host token of that rank or
 *   as 1.4.0's own literal hex. The table in `chart-palette.ts` is the claim; these
 *   are the assertions behind it, so a field that quietly moved from `text-weak` to
 *   `text-base`, or a literal that was "rounded" to a neighbouring hue, fails.
 * - The digest names the whole snapshot: every field moves it, and two builds from
 *   the same answers are indistinguishable. That is what a view's version key rests
 *   on — a theme change that resolves the same inks must not re-decode four
 *   figures.
 * - One theme subscriber, owned by the window: a change rebuilds the snapshot once,
 *   asks for exactly one frame, and a disposed window is told nothing.
 *
 * No clock is involved: a frame is a counted call, and a theme change is a signal
 * the test fires itself.
 */

/**
 * Every leaf of a palette, as the path to it and the value it holds.
 *
 * A palette is frozen and nested two deep — `models.ranks` is five inks, a
 * category map is five more — so the fields a digest must notice are read off the
 * palette object rather than listed by hand: a field added to a palette and
 * forgotten by the digest then fails here instead of leaving a figure stale.
 */
function leavesOf(node: unknown, path: readonly string[] = []): [string[], string][] {
  if (typeof node === "string") return [[[...path], node]];
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => leavesOf(item, [...path, String(index)]));
  }
  if (typeof node === "object" && node !== null) {
    return Object.entries(node).flatMap(([key, value]) => leavesOf(value, [...path, key]));
  }
  throw new Error(`a palette holds inks, not a ${typeof node}`);
}

/** A copy of `node` with the one leaf at `path` replaced by `value`. */
function withLeaf(node: unknown, path: readonly string[], value: string): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  if (Array.isArray(node)) {
    return node.map((item, index) => (String(index) === head ? withLeaf(item, rest, value) : item));
  }
  const record = node as Record<string, unknown>;
  return { ...record, [head]: withLeaf(record[head], rest, value) };
}

/** The palette service over a test theme, which every lifecycle test needs. */
function paletteService(options: Parameters<typeof createChartPalette>[0]) {
  const palettes = createChartPalette(options);
  if (palettes === undefined) throw new Error("the test theme built no palette");
  return palettes;
}

describe("the chart palette", () => {
  it("resolves every field from the 1.4.0 variable it stands for", () => {
    const { theme } = createFakeTheme(themeAnswers());

    const palette = buildChartPalette((token) => theme.Resolve(token));

    // The step plot: one mixed paper, three token ranks and four literals.
    expect(palette.usageStep.grid).toBe("#303030ff");
    expect(palette.usageStep.axisText).toBe("#969696ff");
    expect(palette.usageStep.line).toBe("#51a2ff");
    expect(palette.usageStep.projection).toBe("#e0a100ff");
    expect(palette.usageStep.boundary).toBe("#c7c7c7ff");
    expect(palette.usageStep.reset).toBe("#3fbf6fff");
    expect(palette.usageStep.inspected).toBe("#f0f0f0ff");

    // The analytics stack: 1.4.0's five category hexes, its amber and two ranks.
    expect(palette.usageStacked.categories).toEqual({
      cacheRead: "#51a2ff",
      input: "#a684ff",
      reasoning: "#00d5be",
      output: "#9ae600",
      cacheWrite: "#00d3f2",
    });
    expect(palette.usageStacked.rate).toBe("#ffb900");
    expect(palette.usageStacked.grid).toBe("#202020ff");
    expect(palette.usageStacked.axisText).toBe("#969696ff");

    // The ranking: five rank hexes, one theme-neutral aggregate, the cost pair.
    expect(palette.models.ranks).toEqual(["#51a2ff", "#a684ff", "#00d5be", "#9ae600", "#00bc7d"]);
    expect(palette.models.other).toBe("#969696ff");
    expect(palette.models.cost).toBe("#ffb900");
    expect(palette.models.costQuiet).toBe("#b9b9b9");
    expect(palette.models.grid).toBe("#202020ff");
    expect(palette.models.axisText).toBe("#969696ff");
    expect(palette.models.highlight).toBe("#f0f0f0ff");

    // The session plot: two token inks, three literals, the markers' rank and the
    // raised paper the hollow square is cut from.
    expect(palette.session.context).toBe("#51a2ff");
    expect(palette.session.own).toBe("#00d5be");
    expect(palette.session.tree).toBe("#ff8904");
    expect(palette.session.rate).toBe("#ffb900");
    expect(palette.session.grid).toBe("#202020ff");
    expect(palette.session.axisText).toBe("#969696ff");
    expect(palette.session.markerText).toBe("#c7c7c7ff");
    expect(palette.session.surface).toBe("#292929ff");
  });

  it("mixes the stage from the two tokens 1.4.0's color-mix named", () => {
    const { theme } = createFakeTheme(themeAnswers());

    const palette = buildChartPalette((token) => theme.Resolve(token));

    // `color-mix(in srgb, var(--qg-bg) 62%, var(--qg-frame))`
    // (`74e8fcfd:src/ui/styles.css:3917`), over `bg-base` and `surface-1`:
    // 62% of 0x0a plus 38% of 0x16 rounds to 0x0f, on every channel.
    expect(palette.usageStep.stage).toBe("#0f0f0fff");
    // The mix sits between its two ends, never outside them: the plot stays the
    // quieter surface inside the frame's paper, whatever the theme answers.
    const page = Number.parseInt(themeAnswers()["bg-base"].slice(1, 3), 16);
    const frame = Number.parseInt(themeAnswers()["surface-1"].slice(1, 3), 16);
    const stage = Number.parseInt(palette.usageStep.stage.slice(1, 3), 16);
    expect(stage).toBeGreaterThan(page);
    expect(stage).toBeLessThan(frame);
  });

  it("asks each token once per snapshot, however many palettes draw with it", () => {
    const { theme, asked } = createFakeTheme(themeAnswers());

    buildChartPalette((token) => theme.Resolve(token));

    // Ten tokens, ten answers: `text-weak` alone inks five fields — the axis ink
    // of all three plots, the ranking's `axisText` and its `other`.
    expect(asked).toHaveLength(10);
    expect(new Set(asked).size).toBe(10);
  });
});

describe("the palette digest", () => {
  const { theme } = createFakeTheme(themeAnswers());
  const palette = buildChartPalette((token) => theme.Resolve(token));

  it("is short, stable and the same for the same answers", () => {
    const one = chartPaletteDigest(palette);
    const two = chartPaletteDigest(buildChartPalette((token) => theme.Resolve(token)));

    expect(one).toMatch(/^[0-9a-f]{8}$/u);
    expect(two).toBe(one);
  });

  it("moves when the theme resolves different answers", () => {
    const moved = themeAnswers();
    moved["text-weak"] = "#7c7c7cff";
    const quieter = buildChartPalette((token) => createFakeTheme(moved).theme.Resolve(token));

    expect(chartPaletteDigest(quieter)).not.toBe(chartPaletteDigest(palette));
  });

  it("covers every field, literals included", () => {
    const base = chartPaletteDigest(palette);
    const leaves = leavesOf(palette);

    // The walk reached all four palettes, not just the first one it met.
    expect(new Set(leaves.map(([path]) => path[0]))).toEqual(
      new Set(["usageStep", "usageStacked", "models", "session"]),
    );

    // One field at a time, each named by its own path when the digest misses it:
    // every ink the palette holds is part of the snapshot's name.
    for (const [path, ink] of leaves) {
      const other = ink === "#000000ff" ? "#ffffffff" : "#000000ff";
      const variant = withLeaf(palette, path, other) as ChartPalettes;
      expect(chartPaletteDigest(variant), path.join(".")).not.toBe(base);
    }
  });
});

describe("the chart palette's theme lifecycle", () => {
  it("rebuilds once per change, asks for one frame and releases the signal with the window", () => {
    const table = themeAnswers();
    const { theme, changed, asked } = createFakeTheme(table);
    const fire = vi.fn(() => undefined);

    const palettes = paletteService({ theme, fire });

    // The setup resolves one snapshot and asks for no frame: nothing has moved.
    expect(asked).toHaveLength(10);
    expect(fire).not.toHaveBeenCalled();
    expect(changed.listeners()).toBe(1);
    const before = palettes.digest();
    expect(palettes.current().usageStep.axisText).toBe("#969696ff");

    // One change: exactly one more pass, one frame, and the new answers are what
    // the next frame draws with.
    table["text-weak"] = "#7c7c7cff";
    changed.emit(A_THEME);

    expect(asked).toHaveLength(20);
    expect(fire).toHaveBeenCalledTimes(1);
    expect(palettes.current().usageStep.axisText).toBe("#7c7c7cff");
    expect(palettes.current().models.other).toBe("#7c7c7cff");
    expect(palettes.digest()).not.toBe(before);

    // A second change is a second pass, not a compounding one.
    changed.emit(A_THEME);
    expect(asked).toHaveLength(30);
    expect(fire).toHaveBeenCalledTimes(2);

    // The window is going away: nothing stays connected, and a change after that
    // resolves nothing and asks for nothing.
    palettes.dispose();
    expect(changed.listeners()).toBe(0);
    changed.emit(A_THEME);
    expect(asked).toHaveLength(30);
    expect(fire).toHaveBeenCalledTimes(2);
  });

  it("keeps the last inks when an answer fails, and still owes the frame", () => {
    const table = themeAnswers();
    const { theme, changed } = createFakeTheme(table);
    const fire = vi.fn(() => undefined);
    const palettes = paletteService({ theme, fire });
    const before = palettes.digest();

    // A theme the host cannot resolve from: the figure keeps the inks a reader
    // already saw rather than emptying every plot mid-window.
    delete table["text-weak"];
    changed.emit(A_THEME);

    expect(palettes.digest()).toBe(before);
    expect(palettes.current().usageStep.axisText).toBe("#969696ff");
    expect(fire).toHaveBeenCalledTimes(1);
  });
});
