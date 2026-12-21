/**
 * The document the panel embeds.
 *
 * This is the page's skeleton, and the one build step that has to touch it: the
 * Psychoscript build replaces `EMBED_ASSETS` with the built dashboard's script
 * and stylesheet, inlined (`scripts/build-embed-html.mjs`). The result is one
 * self-contained document, which is the only shape that works here —
 *
 * - the window VM has no way to read a file from its own plugin folder: the one
 *   read it offers is confined to the plugin's data directory
 *   (`api.md` v2.6.4:400), and a folder may hold one script file, this entry
 *   (`scripts/verify-psychoscript-bundle.mjs:565-579`);
 * - a URL the page could load has no stable address: the loopback dashboard is
 *   off by default on 2.6+ and does not exist on this machine when OpenCode runs
 *   remotely, which is the case GUI plugins must keep working on.
 *
 * The marker is a string literal so the build can find it in the source it is
 * transforming, and the built entry must not still contain it — the build plugin
 * fails if it does.
 *
 * `data-color-scheme="dark"` and the title match the browser dashboard's own
 * document (`src/ui/index.html`), so the page paints the same first frame.
 */

/** Replaced by the inlined dashboard at build time; never shipped literally. */
export const EMBED_ASSETS = "<!--quota-embed-assets-->";

export const EMBED_DOCUMENT = [
  "<!doctype html>",
  '<html lang="en" data-color-scheme="dark">',
  "<head>",
  '<meta charset="utf-8" />',
  '<meta name="viewport" content="width=device-width, initial-scale=1" />',
  "<title>Quota &amp; Usage</title>",
  EMBED_ASSETS,
  "</head>",
  "<body>",
  '<div id="root"></div>',
  "</body>",
  "</html>",
].join("\n");
