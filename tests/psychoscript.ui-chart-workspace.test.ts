import { describe, expect, it } from "vitest";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import { createDataTokens } from "../src/psychoscript/data/tokens.js";
import { createSurface, type SurfaceOptions } from "../src/psychoscript/ui/surface.js";
import { A_THEME, createFakeTheme, themeAnswers } from "./helpers/psychoscript-theme.js";

/**
 * The services the surface threads to the panel's charts.
 *
 * Nothing here draws: a figure needs a decoded image and four palettes, so what is
 * pinned is the seam — the surface offers the theme's inks, the window's image
 * cache and the window's redraw together, or offers none of them. A host that
 * exposes one service and not the other must leave the panel with no chart at all,
 * because a chart is both, and the plugin may not write a colour of its own as a
 * stand-in.
 *
 * A theme change is one `Theme.Changed` fire, and the redraw it owes is counted
 * rather than waited for.
 */

/** The smallest surface that can be created: nothing is read, nothing renders. */
function surfaceOptions(extra: Partial<SurfaceOptions>): SurfaceOptions {
  return {
    data: {
      tokens: createDataTokens(),
      epoch: createServerEpoch(),
      reads: { read: () => Promise.resolve({ ok: false, status: 0, error: "reads nothing" }) },
    } as unknown as SurfaceOptions["data"],
    layout: { OpenPanel: () => undefined, OpenSettings: () => undefined },
    tabs: { Open: () => undefined },
    windowOffset: () => 0,
    warn: () => undefined,
    signal: { Fire: () => undefined },
    ...extra,
  } as unknown as SurfaceOptions;
}

/** The window's redraw, counted: a frame is a call and nothing waits. */
function createFrames() {
  let frames = 0;
  return {
    signal: {
      Fire() {
        frames += 1;
      },
    },
    count: () => frames,
  };
}

/** The host's `Images`, as the two members a chart figure uses. */
function fakeImages() {
  let next = 0;
  return {
    FromSvg: () => {
      next += 1;
      return { id: next };
    },
    Release: () => undefined,
  };
}

describe("the surface's chart workspace", () => {
  it("offers the theme's inks, the image cache and the window's redraw", () => {
    const { theme } = createFakeTheme(themeAnswers());
    const images = fakeImages();
    const frames = createFrames();
    const surface = createSurface(
      surfaceOptions({ theme: theme as never, images: images as never, signal: frames.signal }),
    );

    const charts = surface.charts;
    if (charts === undefined) throw new Error("the surface built no chart workspace");

    expect(charts.images).toBe(images);
    expect(charts.palette().usageStep.line).toBe("#51a2ff");
    expect(charts.version()).toMatch(/^[0-9a-f]{8}$/u);
    // The redraw a view asks for is the surface's own: one frame, one count.
    charts.fire();
    expect(frames.count()).toBe(1);
  });

  it("follows a theme change through the surface's redraw and releases it on dispose", () => {
    const table = themeAnswers();
    const { theme, changed } = createFakeTheme(table);
    const frames = createFrames();
    const surface = createSurface(
      surfaceOptions({
        theme: theme as never,
        images: fakeImages() as never,
        signal: frames.signal,
      }),
    );
    const charts = surface.charts;
    if (charts === undefined) throw new Error("the surface built no chart workspace");
    const before = charts.version();

    table["status-warning"] = "#ff0000ff";
    changed.emit(A_THEME);

    // One subscriber, one frame, one new snapshot: the panel redraws and finds
    // different inks under a different version.
    expect(frames.count()).toBe(1);
    expect(charts.version()).not.toBe(before);
    expect(charts.palette().usageStep.projection).toBe("#ff0000ff");

    surface.dispose();
    expect(changed.listeners()).toBe(0);
    changed.emit(A_THEME);
    expect(frames.count()).toBe(1);
  });

  it("draws no chart on a host that exposes neither service, and no half of one", () => {
    const { theme, changed } = createFakeTheme(themeAnswers());

    // Neither: no workspace at all.
    expect(createSurface(surfaceOptions({})).charts).toBeUndefined();

    // One of the two: still none, and nothing subscribed to the theme on its own,
    // because a palette no figure can be drawn with is a subscription for nothing.
    expect(createSurface(surfaceOptions({ theme: theme as never })).charts).toBeUndefined();
    expect(changed.listeners()).toBe(0);
    expect(createSurface(surfaceOptions({ images: fakeImages() as never })).charts).toBeUndefined();
  });

  it("survives a theme that throws at setup, with no chart and nothing subscribed", () => {
    // A host whose `Theme` answers no token at all: the first build throws, and
    // the window still comes up — panel, strip, settings page — with no chart in
    // it, rather than with a palette the theme never answered for.
    const { theme, changed } = createFakeTheme({});
    const frames = createFrames();

    const surface = createSurface(
      surfaceOptions({
        theme: theme as never,
        images: fakeImages() as never,
        signal: frames.signal,
      }),
    );

    expect(surface.charts).toBeUndefined();
    // The rest of the window is there: the reads the panel draws from were built.
    expect(surface.reads.settings).toBeDefined();
    expect(surface.reads.home).toBeDefined();
    // And the attempt left no subscriber behind for a dispose to have to release.
    expect(changed.listeners()).toBe(0);
    surface.dispose();
    expect(changed.listeners()).toBe(0);
    expect(frames.count()).toBe(0);
  });
});
