import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Inlines the embedded dashboard into the one HTML document the plugin serves.
 *
 * `vite.ui.embed.config.mjs` builds the dashboard from `src/ui/embed.html` into
 * `dist/ui-embed` as a single chunk; that page's script and stylesheet are still
 * referenced by URL. The embed has no origin to resolve those against - the page
 * is handed to the host as a string (`Embeds.CreateAsync({ html })`) - so both
 * are inlined here, and the result is written out as `dashboard.html` beside the
 * build so the artifact is inspectable without reading the plugin bundle.
 *
 * The document is no longer part of `init.js`: the window half fetches it from
 * the plugin's own `embedDocument` RPC before creating the embed
 * (`src/psychoscript/embed/host.ts`, `src/gui/embed-document.ts`), so the entry
 * stays small and one rebuild of the page is one rebuild of this file.
 *
 * The build identity is written into the document as a `<meta>`, and the runtime
 * refuses a document that does not name the build it is running in
 * (`src/gui/embed-document.ts`), so a stale artifact is never handed to the host.
 *
 * `</script` and `<!--` are escaped inside the inlined script: a literal closing
 * tag in minified code would end the inline module early, and an HTML comment
 * opener would start a script-data escape. Both sequences are legal inside a
 * JavaScript string, so escaping them changes no behaviour.
 */

export const EMBED_OUT_DIR = "dist/ui-embed";
export const EMBED_INDEX_FILE = "embed.html";
export const EMBED_DOCUMENT_FILE = "dashboard.html";

/**
 * The build-identity meta the runtime reads back.
 *
 * The same name `src/gui/embed-document.ts` matches; the content is
 * `version|build`, the two bounded literals of `BuildIdentity`.
 */
export const EMBED_BUILD_META = "opencode-quota-embed-build";

/**
 * The host's cap on one inline HTML document: 4 MiB
 * (`packages/desktop/apps/desktop/src/plugin_host/native/embeds/machine.rs:22`
 * at v2.6.4, enforced in `machine/validation.rs:6-10` by UTF-8 byte length).
 * The document is served to the window and handed to `CreateAsync` whole, so
 * this is the one hard limit on its size, and it is asserted here at build time
 * rather than discovered as a refused create at runtime.
 */
export const HOST_MAX_INLINE_HTML_BYTES = 4 * 1024 * 1024;

const STYLESHEET_LINK = /<link\b[^>]*\brel="stylesheet"[^>]*>/iu;
const SCRIPT_TAG = /<script\b[^>]*\bsrc="[^"]+"[^>]*>\s*<\/script>/iu;
const HEAD_OPEN = /<head\b[^>]*>/iu;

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
 *
 * `identity` is the build's own `version` and `build`; it is written into the
 * document's head so the runtime can tell this build's page from another's.
 */
export function buildEmbedDocument(root, identity) {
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

  const meta = `<meta name="${EMBED_BUILD_META}" content="${identity.version}|${identity.build}">`;
  const document = html
    .replace(HEAD_OPEN, (head) => `${head}\n    ${meta}`)
    .replace(STYLESHEET_LINK, () => `<style>\n${css}\n</style>`)
    .replace(SCRIPT_TAG, () => `<script type="module">\n${js}\n</script>`);

  // The runtime refuses a document whose identity meta is absent, so a build
  // that silently failed to inject it must fail here, where the cause is named.
  if (!document.includes(meta)) {
    throw new Error(`${indexFile} has no head to write the build identity into`);
  }

  const bytes = Buffer.byteLength(document, "utf8");
  if (bytes > HOST_MAX_INLINE_HTML_BYTES) {
    throw new Error(
      `${EMBED_DOCUMENT_FILE} is ${bytes} bytes, over the host's ${HOST_MAX_INLINE_HTML_BYTES}-byte inline HTML cap (embeds/machine.rs:22 at v2.6.4)`,
    );
  }
  writeFileSync(path.join(directory, EMBED_DOCUMENT_FILE), document, "utf8");
  return { document, bytes };
}
