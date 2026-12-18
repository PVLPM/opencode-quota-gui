import { describe, expect, it } from "vitest";
import { createChartHost } from "../src/psychoscript/ui/charts/chart-host.js";

/**
 * The window's chart views, by placement.
 *
 * A chart figure is an image, and an image lives until `Images.Release`. What this
 * test watches is therefore not the registry's bookkeeping but the cache behind it:
 * the count of images the fake `Images` has handed out minus the count it was told
 * to free has to equal the number of placements the last frame drew. A card that
 * leaves the snapshot that keeps its figure would show up here as one image too
 * many, which is the failure the registry exists to prevent.
 *
 * A frame is a call and a sweep is a call; nothing waits on time.
 */

/** The host's `Images`, as the two members a figure uses, with a live count. */
function createFakeImages() {
  let next = 0;
  const created: string[] = [];
  const released: { id: number }[] = [];
  const service = {
    FromSvg(svg: string): { id: number } {
      next += 1;
      created.push(svg);
      return { id: next };
    },
    Release(image: unknown): void {
      released.push(image as { id: number });
    },
  };
  return {
    service,
    created,
    released,
    /** The images the cache still holds: every figure nothing drew was freed. */
    live: () => created.length - released.length,
  };
}

/**
 * A registry whose views hold one image each, the way a real view holds the figure
 * it last built: `FromSvg` at creation, `Release` at dispose.
 */
function createHost() {
  const images = createFakeImages();
  const built: string[] = [];
  const disposed: string[] = [];
  const host = createChartHost({
    create(key: string) {
      built.push(key);
      const image = images.service.FromSvg(`<svg data-key="${key}"/>`);
      return {
        key,
        image,
        dispose() {
          disposed.push(key);
          images.service.Release(image);
        },
      };
    },
  });
  return { host, images, built, disposed };
}

describe("the chart host", () => {
  it("builds one view per key and keeps it while the key keeps being drawn", () => {
    const { host, images, built } = createHost();

    const first = host.view("analytics");
    const again = host.view("analytics");

    expect(again).toBe(first);
    expect(built).toEqual(["analytics"]);
    expect(images.created).toHaveLength(1);

    // A second frame that draws the same placement decodes nothing: the figure
    // the view holds is the figure the card shows.
    host.sweep();
    expect(host.view("analytics")).toBe(first);
    host.sweep();
    expect(images.created).toHaveLength(1);
    expect(images.live()).toBe(1);
    expect(host.live()).toEqual(["analytics"]);
  });

  it("frees the keys a frame did not draw, so live images follow drawn placements", () => {
    const { host, images, disposed } = createHost();

    // Frame one: the range has three cards.
    host.view("usage:acct:5h");
    host.view("usage:acct:week");
    host.view("models");
    host.sweep();
    expect(images.live()).toBe(3);
    expect(host.live()).toEqual(["usage:acct:5h", "usage:acct:week", "models"]);

    // Frame two: the week's window left the snapshot. Two frames are drawn, and
    // the placement nothing drew gives its image back.
    host.view("usage:acct:5h");
    host.view("models");
    host.sweep();

    expect(disposed).toEqual(["usage:acct:week"]);
    expect(host.live()).toEqual(["usage:acct:5h", "models"]);
    // The one claim the cache cares about.
    expect(images.live()).toBe(host.live().length);
    expect(images.released).toHaveLength(1);
  });

  it("frees every view on dispose, once", () => {
    const { host, images, disposed } = createHost();
    host.view("analytics");
    host.view("session");
    host.sweep();

    host.dispose();

    expect(disposed).toEqual(["analytics", "session"]);
    expect(host.live()).toEqual([]);
    expect(images.live()).toBe(0);

    // Disposing again frees nothing twice: a release of an image something else
    // now draws is the one mistake this registry can make.
    host.dispose();
    expect(disposed).toEqual(["analytics", "session"]);
    expect(images.released).toHaveLength(2);
  });

  it("refuses to build a view after the panel's lifetime, rather than leaking one", () => {
    const { host, images } = createHost();
    host.dispose();

    expect(() => host.view("analytics")).toThrow(/disposed/u);
    // Nothing was decoded, so there is nothing the window would never free.
    expect(images.created).toHaveLength(0);
  });

  it("leaves a key unheld when its factory throws, and builds it on the next frame", () => {
    const images = createFakeImages();
    let attempts = 0;
    const host = createChartHost({
      create() {
        attempts += 1;
        if (attempts === 1) throw new Error("this frame cannot decode the figure");
        const image = images.service.FromSvg("<svg/>");
        return { dispose: () => images.service.Release(image) };
      },
    });

    expect(() => host.view("project")).toThrow(/cannot decode/u);
    expect(host.live()).toEqual([]);

    // The next frame asks again rather than drawing a half-built view.
    const view = host.view("project");
    expect(host.live()).toEqual(["project"]);
    host.dispose();
    expect(images.live()).toBe(0);
    expect(view).toBeDefined();
  });
});
