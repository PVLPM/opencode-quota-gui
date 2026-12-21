import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { SOLID_JSX_SOURCES } from "./vite.ui.config.mjs";

/**
 * The embedded build of the browser dashboard.
 *
 * It compiles the same sources as `vite.ui.config.mjs` and differs in three
 * respects:
 *
 * 1. **Its own entry.** `src/ui/embed.html` loads `src/ui/embed-main.tsx`, which
 *    always reads through the plugin window (`src/ui/embed-bridge.ts`). The
 *    browser's entry (`main.tsx`) never imports the bridge, so the bridge is not
 *    in the bundle the loopback dashboard serves.
 * 2. **One script.** The embed is handed to the host as an HTML string
 *    (`Embeds.CreateAsync({ html })`), so a dynamic `import()` of a second chunk
 *    would be a fetch the page cannot make - it has no origin, and no document
 *    URL to resolve a relative path against. The browser build keeps its lazy
 *    popover chunk; this one folds it in.
 * 3. **Self-containment.** Two things a served page gets from its origin are
 *    missing in an embed, and both are answered at build time:
 *    - **Provider marks.** The catalog asks for them by their served path
 *      (`src/ui/provider-catalog.ts:15`), and an embed has no server to answer
 *      it. `src/ui/provider-logo-source.ts` is replaced here with a table of
 *      `data:` URIs, so the marks the bundle carries draw in both.
 *    - **KaTeX.** `@opencode/ui`'s stylesheet imports KaTeX's CSS
 *      (`node_modules/@opencode/ui/src/styles/index.css:7`), whose 20
 *      `@font-face` rules point at separate font files. The dashboard draws no
 *      math, so the stylesheet is omitted rather than the fonts inlined.
 *
 * The output is `dist/ui-embed`, next to - never over - the served dashboard in
 * `dist/ui`, because that build's file list is recorded and verified on its own
 * (`scripts/verify-ui-bundle.mjs`). `scripts/build-embed-html.mjs` then inlines
 * the two assets into one document for the plugin.
 */
const rootDir = path.dirname(fileURLToPath(import.meta.url));

const PROVIDER_LOGO_DIR = path.resolve(rootDir, "src/ui/assets/provider-logos");
const PROVIDER_LOGO_FILE = /^[a-z0-9][a-z0-9.-]*\.svg$/u;
const PROVIDER_LOGO_SERVED_PREFIX = "/assets/providers/";
const PROVIDER_LOGO_SOURCE_MODULE = "src/ui/provider-logo-source.ts";
const PROVIDER_LOGO_FALLBACK = "generic.svg";

/**
 * How much of `init.js` the inlined marks may take, in bytes of data URI.
 *
 * The host caps one plugin file at 2 MiB
 * (`scripts/verify-psychoscript-bundle.mjs:112-115`), and the page ships inside
 * `init.js`, so the marks compete with the dashboard's own code and document for
 * a budget that is already more than two thirds spent. 300 KiB keeps the entry
 * near 1.9 MiB - a tenth of the cap in reserve - and pays for the marks of the
 * common providers, which are the small ones. A mark the budget does not reach
 * falls back to the neutral `generic` mark, which is what the catalog already
 * draws for a provider it does not know.
 */
const EMBED_PROVIDER_LOGO_BUDGET = 300 * 1024;

/**
 * The one file `@opencode/ui`'s stylesheet pulls KaTeX's fonts from, and the
 * empty stylesheet this build answers it with.
 *
 * An alias, not a plugin: Vite 8 resolves a stylesheet's `@import` with its own
 * resolver (`createBackCompatIdResolver`, honouring `resolve.alias` only), so a
 * plugin's `resolveId` is never asked.
 */
const KATEX_CSS = "katex/dist/katex.min.css";
const KATEX_OMITTED_CSS = path.resolve(rootDir, "src/ui/embed/katex-omitted.css");

/** Whether a module id is the provider mark source this build replaces. */
function isProviderLogoSource(id) {
  const file = id.split("\\").join("/").split("?")[0];
  return file.endsWith(`/${PROVIDER_LOGO_SOURCE_MODULE}`);
}

/**
 * Every mark the budget allows, as `served path -> data: URI`.
 *
 * Chosen by size, smallest first, so the budget buys the most marks: the
 * providers a dashboard shows most often have small art, and one oversized
 * drawing would otherwise cost a dozen ordinary marks. The order is total - size,
 * then name - so two builds of the same checkout produce the same table.
 * `generic.svg` is always included: it is the fallback every other miss draws.
 */
function inlinedProviderLogos() {
  const files = readdirSync(PROVIDER_LOGO_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && PROVIDER_LOGO_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (!files.includes(PROVIDER_LOGO_FALLBACK)) {
    throw new Error(
      `The provider logo directory is missing its ${PROVIDER_LOGO_FALLBACK} fallback`,
    );
  }
  const encoded = new Map(
    files.map((name) => [
      name,
      `data:image/svg+xml;base64,${readFileSync(path.join(PROVIDER_LOGO_DIR, name)).toString("base64")}`,
    ]),
  );
  const ordered = files
    .map((name) => ({ name, bytes: encoded.get(name).length }))
    .sort((left, right) => left.bytes - right.bytes || (left.name < right.name ? -1 : 1));
  const inlined = {};
  let total = 0;
  for (const { name, bytes } of ordered) {
    if (total + bytes > EMBED_PROVIDER_LOGO_BUDGET && name !== PROVIDER_LOGO_FALLBACK) continue;
    inlined[`${PROVIDER_LOGO_SERVED_PREFIX}${name}`] = encoded.get(name);
    total += bytes;
  }
  return { inlined, bytes: total, skipped: files.length - Object.keys(inlined).length };
}

/**
 * Replaces the provider mark lookup with the inlined table.
 *
 * `enforce: "pre"` so the module is answered before anything else resolves it;
 * the KaTeX stylesheet is dropped by the `resolve.alias` below instead, because
 * Vite reads a stylesheet's `@import` with a resolver no plugin participates in.
 */
function embedAssets() {
  let logos;
  return {
    name: "opencode-quota-gui:embed-assets",
    enforce: "pre",
    load(id) {
      if (!isProviderLogoSource(id)) return undefined;
      logos ??= inlinedProviderLogos();
      this.info(
        `embedded provider marks: ${Object.keys(logos.inlined).length} inlined (${(logos.bytes / 1024).toFixed(1)} KiB), ${logos.skipped} fall back to ${PROVIDER_LOGO_FALLBACK}`,
      );
      return [
        "/** Generated by vite.ui.embed.config.mjs: the marks this bundle carries. */",
        `const INLINED = ${JSON.stringify(logos.inlined)};`,
        "",
        "export function providerLogoUrl(servedPath) {",
        "  return Object.hasOwn(INLINED, servedPath) ? INLINED[servedPath] : servedPath;",
        "}",
        "",
      ].join("\n");
    },
  };
}

export default defineConfig({
  root: path.resolve(rootDir, "src/ui"),
  base: "/",
  publicDir: false,
  plugins: [embedAssets(), solid({ include: SOLID_JSX_SOURCES })],
  resolve: {
    dedupe: ["solid-js", "solid-js/web", "solid-js/store", "@solidjs/meta"],
    alias: [{ find: KATEX_CSS, replacement: KATEX_OMITTED_CSS }],
  },
  esbuild: { jsx: "preserve", jsxImportSource: "solid-js" },
  build: {
    outDir: path.resolve(rootDir, "dist/ui-embed"),
    emptyOutDir: true,
    assetsDir: "assets",
    modulePreload: { polyfill: false },
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: { embed: path.resolve(rootDir, "src/ui/embed.html") },
      output: { inlineDynamicImports: true },
    },
  },
});
