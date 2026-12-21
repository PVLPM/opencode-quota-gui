import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Inlines the embedded dashboard into the plugin's one HTML document.
 *
 * `vite.ui.embed.config.mjs` builds the dashboard from `src/ui/embed.html` into
 * `dist/ui-embed` as a single chunk; that page's script and stylesheet are still
 * referenced by URL. The embed has no origin to resolve those against — the page
 * is handed to the host as a string (`Embeds.CreateAsync({ html })`) — so both
 * are inlined here, and the result is written out as `dashboard.html` beside the
 * build so the artifact is inspectable without reading the plugin bundle.
 *
 * The built page is already a complete document, and it is the only one: the
 * result is that document with its two asset references replaced, never a second
 * document wrapped around it (`src/psychoscript/embed/document.ts`).
 *
 * The plugin's window entry then receives that same text with its
 * `EMBED_ASSETS` marker replaced (`src/psychoscript/embed/document.ts`), which
 * is what keeps `init.js` self-contained.
 *
 * `</script` and `<!--` are escaped inside the inlined script: a literal closing
 * tag in minified code would end the inline module early, and an HTML comment
 * opener would start a script-data escape. Both sequences are legal inside a
 * JavaScript string, so escaping them changes no behaviour.
 */

export const EMBED_OUT_DIR = "dist/ui-embed";
export const EMBED_INDEX_FILE = "embed.html";
export const EMBED_DOCUMENT_FILE = "dashboard.html";

const STYLESHEET_LINK = /<link\b[^>]*\brel="stylesheet"[^>]*>/iu;
const SCRIPT_TAG = /<script\b[^>]*\bsrc="[^"]+"[^>]*>\s*<\/script>/iu;

/** The `href` or `src` one tag names, resolved under `directory`. */
function assetPath(html, pattern, indent, directory) {
  const tag = pattern.exec(html)?.[0];
  if (tag === undefined) return undefined;
  const reference = /\b(?:href|src)="([^"]+)"/u.exec(tag)?.[1];
  if (reference === undefined) return undefined;
  if (!reference.startsWith("/assets/")) {
    throw new Error(
      `${indent}: the embed build emits ${reference}, which is not an inlined asset under /assets/`,
    );
  }
  return path.join(directory, reference.slice(1));
}

/** Reads one built asset as UTF-8 text. */
function readAsset(file) {
  const bytes = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  if (bytes === 0) throw new Error(`${file} is missing or empty; build the embed first`);
  return readFileSync(file, "utf8");
}

/**
 * Returns the self-contained document for the built embed, and writes it next
 * to the build.
 */
export function buildEmbedDocument(root) {
  const directory = path.join(root, EMBED_OUT_DIR);
  const indexFile = path.join(directory, EMBED_INDEX_FILE);
  const html = readFileSync(indexFile, "utf8");

  const stylesheet = assetPath(html, STYLESHEET_LINK, indexFile, directory);
  const script = assetPath(html, SCRIPT_TAG, indexFile, directory);
  if (stylesheet === undefined) throw new Error(`${indexFile} has no stylesheet to inline`);
  if (script === undefined) throw new Error(`${indexFile} has no script to inline`);

  const css = readAsset(stylesheet);
  const js = readAsset(script)
    .replace(/<\/script/giu, "<\\/script")
    .replace(/<!--/gu, "<\\!--");

  const document = html
    .replace(STYLESHEET_LINK, () => `<style>\n${css}\n</style>`)
    .replace(SCRIPT_TAG, () => `<script type="module">\n${js}\n</script>`);

  writeFileSync(path.join(directory, EMBED_DOCUMENT_FILE), document, "utf8");
  return { document, bytes: Buffer.byteLength(document, "utf8") };
}
