/**
 * The page's provider mark, and the ink the build bakes into every mark.
 *
 * The host's icon catalog caps plugin icons at 64, so the marks travel as
 * image files and are drawn with `ui.image`. Nothing here mounts, measures or
 * waits: the fake `@opencode/ui` records the nodes a render asked for, and the
 * bake step is a pure text transform from `scripts/lib/provider-marks.mjs`.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bakeMark, MARK_INK, MONOCHROME_MARKS } from "../scripts/lib/provider-marks.mjs";

/* The fake host library ------------------------------------------------------ */

/** One `ui.image` node the fake drew: its props and its fallback, if any. */
interface ImageNode {
  readonly kind: "image";
  readonly props: Record<string, unknown>;
  readonly fallback?: ImageNode;
}

const hostUi = {
  image(props: Record<string, unknown>, fallback?: ImageNode): ImageNode {
    return { kind: "image", props, fallback };
  },
};

const HOST_LIBRARY = "@opencode/ui";

/**
 * `@opencode/ui` reaches the entry as a bare `require`, which Node cannot
 * resolve: the host's VM injects the library. The fake stands in for it through
 * Node's own loader, and the module is imported after that seam is in place.
 */
function installHostLibrary(): () => void {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFake(request: string, parent: unknown, isMain: boolean) {
    if (request === HOST_LIBRARY) return hostUi;
    return load.call(this, request, parent, isMain);
  };
  return () => {
    loader._load = load;
  };
}

let restoreHostLibrary: () => void;
let providerMark: typeof import("../src/psychoscript/ui/provider-mark.js").providerMark;

beforeAll(async () => {
  restoreHostLibrary = installHostLibrary();
  ({ providerMark } = await import("../src/psychoscript/ui/provider-mark.js"));
});

afterAll(() => {
  restoreHostLibrary();
});

/* The mark ------------------------------------------------------------------ */

describe("providerMark", () => {
  it("draws the provider's own mark at the asked size, keyed to its slot", () => {
    const node = providerMark("anthropic", 14, "mark-anthropic") as unknown as ImageNode;

    expect(node.props).toEqual({
      src: "marks/anthropic.svg",
      w: 14,
      h: 14,
      fit: "contain",
      key: "mark-anthropic",
    });
    // The fallback is the generic mark, so a file that fails to load still
    // draws something rather than a gap.
    expect(node.fallback?.props).toEqual({
      src: "marks/generic.svg",
      w: 14,
      h: 14,
      fit: "contain",
    });
  });

  it("draws the generic mark when no provider key is known", () => {
    const node = providerMark("", 10) as unknown as ImageNode;

    expect(node.props).toEqual({ src: "marks/generic.svg", w: 10, h: 10, fit: "contain" });
    expect(node.props.key).toBeUndefined();
  });
});

/* The baked ink ------------------------------------------------------------- */

describe("bakeMark", () => {
  it("bakes the one ink in place of currentColor", () => {
    const baked = bakeMark(
      '<svg><path fill="currentColor" stroke="currentcolor"/></svg>',
      "anthropic",
    );

    expect(baked).toBe(`<svg><path fill="${MARK_INK}" stroke="${MARK_INK}"/></svg>`);
  });

  it("recolours the literal ink of a listed monochrome mark", () => {
    const [name] = MONOCHROME_MARKS;

    const baked = bakeMark('<svg><path fill="#303030" style="stroke:white"/></svg>', name);

    expect(baked).toBe(`<svg><path fill="${MARK_INK}" style="stroke:${MARK_INK}"/></svg>`);
  });

  it("leaves another mark's own ink alone", () => {
    // A second ink can carry the drawing; only the listed marks are one ink.
    const mark = '<svg><path fill="#4285f4"/></svg>';

    expect(bakeMark(mark, "google")).toBe(mark);
  });

  it("bakes the ink beside a bitmap and keeps the bitmap itself", () => {
    // A bitmap can be the mask the ink is painted through (amd-tokenlab).
    const bitmap = '<image href="data:image/png;base64,AA"/>';
    const mark = `<svg fill="currentColor"><mask id="m">${bitmap}</mask><rect mask="url(#m)"/></svg>`;

    expect(bakeMark(mark, "amd-tokenlab")).toBe(mark.replace("currentColor", MARK_INK));
    expect(bakeMark(`<svg>${bitmap}</svg>`, "atomic-chat")).toBe(`<svg>${bitmap}</svg>`);
  });
});
