/**
 * The document the panel embeds.
 *
 * It is one marker, and the build replaces it with the whole page: the built
 * embed's own HTML document with its script and stylesheet inlined
 * (`scripts/build-embed-html.mjs`). Emitting the document here as well would
 * nest one complete HTML document inside another — two doctypes and two `#root`
 * elements — so this file carries no skeleton of its own.
 *
 * The result is what the host is handed, and the only shape that works here:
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
 */

/** Replaced by the built page at build time; never shipped literally. */
export const EMBED_ASSETS = "<!--quota-embed-assets-->";

/** The page's whole document, one document, replaced at build time. */
export const EMBED_DOCUMENT = EMBED_ASSETS;
