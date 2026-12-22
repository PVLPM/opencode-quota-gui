import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { buildEmbedTheme } from "./scripts/build-embed-theme.mjs";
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
 * 3. **Self-containment.** Three things a served page gets from its origin are
 *    missing in an embed, and all are answered at build time:
 *    - **Provider marks.** The catalog asks for them by their served path
 *      (`src/ui/provider-catalog.ts:15`), and an embed has no server to answer
 *      it. `src/ui/provider-logo-source.ts` is replaced here with a table of
 *      `data:` URIs covering every mark the package ships, so nothing the
 *      catalog can name is left as a URL the page cannot load.
 *    - **KaTeX.** `@opencode/ui`'s stylesheet imports KaTeX's CSS
 *      (`node_modules/@opencode/ui/src/styles/index.css:7`), whose 20
 *      `@font-face` rules point at separate font files. The dashboard draws no
 *      math, so the stylesheet is omitted rather than the fonts inlined.
 *    - **The app's colour scheme.** The library selects its fallback palette
 *      with `prefers-color-scheme`, which inside an embed follows the OS, not
 *      OpenCode. `scripts/build-embed-theme.mjs` rewrites that block under
 *      `[data-color-scheme]`, and the module below carries it.
 *
 * The output is `dist/ui-embed`, next to - never over - the served dashboard in
 * `dist/ui`, because that build's file list is recorded and verified on its own
 * (`scripts/verify-ui-bundle.mjs`). `scripts/build-embed-html.mjs` then inlines
 * the two assets into one document, which the plugin serves to the window half.
 */
const rootDir = path.dirname(fileURLToPath(import.meta.url));

const PROVIDER_LOGO_DIR = path.resolve(rootDir, "src/ui/assets/provider-logos");
const PROVIDER_LOGO_FILE = /^[a-z0-9][a-z0-9.-]*\.svg$/u;
const PROVIDER_LOGO_SERVED_PREFIX = "/assets/providers/";
const PROVIDER_LOGO_SOURCE_MODULE = "src/ui/provider-logo-source.ts";
const PROVIDER_LOGO_FALLBACK = "generic.svg";

/**
 * The embed's theme module, answered from the library's own stylesheet.
 *
 * The specifier is relative on purpose: the page imports it beside its other
 * stylesheets, and the resolver below claims it before the file system is
 * asked, so no generated file ever sits in `src/`.
 */
const EMBED_THEME_SPECIFIER = "./embed/opencode-theme.css";
const EMBED_THEME_ID = "\0opencode-quota-embed-theme.css";

/**
 * The embed's text face, inlined from the UI library's own Inter.
 *
 * 1.4.0's text was Inter, supplied by the Desktop document around the panel.
 * The embed is a private Chromium document with no app fonts, so the same
 * family has to travel inside it: the font is read once here and written as a
 * `data:` `@font-face` (a variable face, hence the 100-900 weight range), which
 * `embed-main.tsx` imports as a stylesheet. Its OFL notice ships beside the
 * document (`scripts/build-embed-html.mjs`).
 */
const INTER_FONT_SPECIFIER = "./embed/inter-font.css";
const INTER_FONT_ID = "\0opencode-quota-embed-inter.css";
const INTER_FONT_FILE = "node_modules/@opencode/ui/src/assets/fonts/Inter.ttf";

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
 * Every mark the package ships, as `served path -> data: URI`.
 *
 * All of them, not a budgeted subset: the embed has no origin to fetch a mark
 * from, so a mark left out is a provider card drawn with the neutral fallback
 * forever. The table is keyed by the same served path the catalog asks for
 * (`/assets/providers/<file>.svg`), so the lookup is unchanged and only its
 * answer differs. The directory is read in sorted order, so two builds of the
 * same checkout produce the same table.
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
  const inlined = {};
  let total = 0;
  for (const name of files) {
    const bytes = readFileSync(path.join(PROVIDER_LOGO_DIR, name));
    const uri = `data:image/svg+xml;base64,${bytes.toString("base64")}`;
    inlined[`${PROVIDER_LOGO_SERVED_PREFIX}${name}`] = uri;
    total += uri.length;
  }
  return { inlined, bytes: total, count: files.length };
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
        `embedded provider marks: ${logos.count} inlined (${(logos.bytes / 1024).toFixed(1)} KiB)`,
      );
      return [
        "/** Generated by vite.ui.embed.config.mjs: every mark the package ships. */",
        `const INLINED = ${JSON.stringify(logos.inlined)};`,
        `const FALLBACK = INLINED[${JSON.stringify(`${PROVIDER_LOGO_SERVED_PREFIX}${PROVIDER_LOGO_FALLBACK}`)}];`,
        "",
        "export function providerLogoUrl(servedPath) {",
        "  // The catalog only names marks this table carries; anything else draws",
        "  // the neutral mark rather than a URL the embed could never load.",
        "  return Object.hasOwn(INLINED, servedPath) ? INLINED[servedPath] : FALLBACK;",
        "}",
        "",
      ].join("\n");
    },
  };
}

/**
 * The embed's fallback theme, as a virtual stylesheet.
 *
 * `scripts/build-embed-theme.mjs` rewrites the library's OS-based palette
 * selection under `[data-color-scheme]`, the attribute the window half sets from
 * `Theme.IsDark()`. A virtual module keeps the generated file out of `src/` and
 * off disk entirely; the page imports it like any other stylesheet.
 */
function embedTheme() {
  return {
    name: "opencode-quota-gui:embed-theme",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== EMBED_THEME_SPECIFIER) return undefined;
      const from = (importer ?? "").split("\\").join("/");
      if (!from.endsWith("/src/ui/embed-main.tsx")) return undefined;
      return EMBED_THEME_ID;
    },
    load(id) {
      if (id !== EMBED_THEME_ID) return undefined;
      return buildEmbedTheme(rootDir);
    },
  };
}

/** The embed's Inter, as a virtual stylesheet carrying the font as a data URL. */
function embedFont() {
  return {
    name: "opencode-quota-gui:embed-font",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== INTER_FONT_SPECIFIER) return undefined;
      const from = (importer ?? "").split("\\").join("/");
      if (!from.endsWith("/src/ui/embed-main.tsx")) return undefined;
      return INTER_FONT_ID;
    },
    load(id) {
      if (id !== INTER_FONT_ID) return undefined;
      const bytes = readFileSync(path.join(rootDir, INTER_FONT_FILE));
      this.info(`embedded Inter: ${(bytes.length / 1024).toFixed(1)} KiB`);
      return [
        `@font-face {`,
        `  font-family: "Inter";`,
        `  font-style: normal;`,
        `  font-weight: 100 900;`,
        `  font-display: block;`,
        `  src: url("data:font/ttf;base64,${bytes.toString("base64")}") format("truetype");`,
        `}`,
        "",
      ].join("\n");
    },
  };
}

/**
 * Ships Inter's OFL notice beside the document that inlines the font.
 *
 * The npm artifact carries the font's bytes inside `dashboard.html`, so the
 * license text travels with it; `scripts/verify-package-contents.mjs` requires
 * `dist/ui-embed/OFL.txt` in the package.
 */
const INTER_FONT_NOTICE_SPECIFIER = "src/ui/embed/INTER-OFL.txt";
function embedFontNotice() {
  return {
    name: "opencode-quota-gui:embed-font-notice",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "OFL.txt",
        source: readFileSync(path.join(rootDir, INTER_FONT_NOTICE_SPECIFIER), "utf8"),
      });
    },
  };
}

export default defineConfig({
  root: path.resolve(rootDir, "src/ui"),
  base: "/",
  publicDir: false,
  plugins: [
    embedAssets(),
    embedTheme(),
    embedFont(),
    embedFontNotice(),
    solid({ include: SOLID_JSX_SOURCES }),
  ],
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
