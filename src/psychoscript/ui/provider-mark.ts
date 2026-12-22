/**
 * A provider's mark, drawn as the image file the build ships beside the entry.
 *
 * The host's icon catalog registers at most 64 plugin icons, and this package
 * has one mark per model provider, so an icon lookup drew a folder for most of
 * them. `ui.image` loads a file of the plugin's folder by its relative path
 * instead and has no such registry: `marks/<logoKey>.svg` is the same artwork
 * the catalog names, with its ink baked in at build time
 * (`vite.psychoscript.config.mjs`, `scripts/lib/provider-marks.mjs`).
 *
 * The fallback argument is the generic mark: `ui.image` draws it once the file
 * fails to load, so an unknown provider still gets a mark rather than a gap.
 */
const ui: UiLibrary = require("@opencode/ui");

/** The mark every provider without its own file draws. */
const GENERIC_MARK = "generic";

/** One mark's box: a square of `size`, fitted, from `marks/<logoKey>.svg`. */
function markProps(logoKey: string, size: number): UiImageProps {
  return { src: `marks/${logoKey}.svg`, w: size, h: size, fit: "contain" };
}

/**
 * The provider mark `logoKey` at `size`, keyed `key` for sibling identity when
 * a caller needs it. An empty key draws the generic mark.
 */
export function providerMark(logoKey: string, size: number, key?: string): UiNode {
  const mark = logoKey.length > 0 ? logoKey : GENERIC_MARK;
  const props = markProps(mark, size);
  if (key !== undefined) props.key = key;
  return ui.image(props, ui.image(markProps(GENERIC_MARK, size)));
}
