import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  GENERATED_CATALOG_PATH,
  LOCAL_OVERRIDES_FILE,
  PROVIDER_LOGO_DIR,
} from "../sync-provider-logos.mjs";

/**
 * The provider marks the Psychoscript GUI ships, and the ink they are baked in.
 *
 * The window draws a mark with `ui.image`, which loads an image file rather
 * than looking a name up in the host's icon catalog: the catalog registers at
 * most 64 plugin icons, and this package has one mark per model provider, so
 * most of them drew a folder. An image has no theme ink to inherit, so the
 * build bakes one colour into every mark: `currentColor` becomes
 * {@link MARK_INK}, and the three marks whose art is a single literal ink are
 * recoloured to it as well. A mark that embeds a bitmap keeps its own colours,
 * because no fill can recolour the picture inside it.
 *
 * `scripts/verify-psychoscript-bundle.mjs` checks the built folder against
 * every rule this module states, and `vite.psychoscript.config.mjs` writes it.
 */

/** The one ink a baked mark paints. 1.4.0's own mark colour. */
export const MARK_INK = "#c7c7c7";
/** The mark every provider without a specific file draws, and the fallback. */
export const GENERIC_MARK = "generic";
/** How many marks leave room beside the entry, manifest and icons in the host's walk. */
export const MAX_MARKS = 500;

/**
 * The marks whose art is one ink, so recolouring it keeps the shape. Each is
 * listed rather than matched by pattern: the rest of the directory either
 * already paints `currentColor`, paints a second ink that carries the drawing
 * (302ai's white knockouts, zenmux's light disc), or is an embedded bitmap, and
 * only a look at the art tells those apart.
 */
export const MONOCHROME_MARKS = new Set(["novita-ai", "regolo-ai", "zeldoc"]);

const MARK_EXTENSION = ".svg";

/** A colour written into a mark: hex, a CSS colour keyword or an `rgb()` call. */
const LITERAL_INK = "(#[0-9a-fA-F]{3,8}|black|white|rgb\\([^)]*\\))";

/**
 * Rewrites a monochrome mark's painted ink to {@link MARK_INK}, as either an
 * attribute (`fill="#303030"`) or a style declaration (`fill:#303030`).
 * Anything that is not a fill or a stroke — Inkscape's `pagecolor`, say — is
 * untouched.
 */
function bakeLiteralInk(text) {
  return text
    .replace(new RegExp(`(\\bfill\\s*=\\s*")${LITERAL_INK}(")`, "gu"), `$1${MARK_INK}$3`)
    .replace(new RegExp(`(\\bstroke\\s*=\\s*")${LITERAL_INK}(")`, "gu"), `$1${MARK_INK}$3`)
    .replace(new RegExp(`(\\bfill\\s*:\\s*)${LITERAL_INK}`, "gu"), `$1${MARK_INK}`)
    .replace(new RegExp(`(\\bstroke\\s*:\\s*)${LITERAL_INK}`, "gu"), `$1${MARK_INK}`);
}

/**
 * One mark's text with its ink baked in, `name` being the file name without the
 * extension. A mark carrying a bitmap (`<image`) is returned exactly as it is:
 * its colours are the picture, and rewriting the vector ink beside it would
 * change nothing the rasteriser shows.
 */
export function bakeMark(text, name) {
  if (text.includes("<image")) return text;
  const inked = text.replace(/currentcolor/giu, MARK_INK);
  return MONOCHROME_MARKS.has(name) ? bakeLiteralInk(inked) : inked;
}

/** Every mark file in `directory`, sorted, so two builds write the same set. */
export function markFiles(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(MARK_EXTENSION))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Writes every mark of `sourceDir` into `targetDir` with its ink baked in.
 *
 * The target is emptied first: a mark renamed or removed upstream must stop
 * shipping, and copying over a directory that outlives its source leaves it
 * there for every later build. Returns the file names written.
 */
export function writeMarks(sourceDir, targetDir) {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  const files = markFiles(sourceDir);
  for (const file of files) {
    const name = path.basename(file, MARK_EXTENSION);
    const text = readFileSync(path.join(sourceDir, file), "utf8");
    writeFileSync(path.join(targetDir, file), bakeMark(text, name));
  }
  return files;
}

/**
 * Every logo key the provider catalog can name, read from the generated
 * models.dev catalog and the local overrides beside the marks. Aliases resolve
 * to a key in one of the two, so this is the full set a `logoKey` can be.
 *
 * `root` is the package root: a check over another tree reads that tree's
 * catalog, and a tree without one (a test fixture) names no key.
 */
export function catalogMarkNames(root) {
  const keys = new Set();
  const catalogs = [GENERATED_CATALOG_PATH, path.join(PROVIDER_LOGO_DIR, LOCAL_OVERRIDES_FILE)];
  for (const catalog of catalogs) {
    const file = path.join(root, catalog);
    if (!existsSync(file)) continue;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    for (const key of Object.keys(parsed.logos ?? {})) keys.add(key);
  }
  return [...keys].sort();
}
