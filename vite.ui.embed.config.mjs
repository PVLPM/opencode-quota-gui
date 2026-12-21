import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { SOLID_JSX_SOURCES } from "./vite.ui.config.mjs";

/**
 * The embedded build of the browser dashboard.
 *
 * It compiles the same sources as `vite.ui.config.mjs` and differs in one
 * respect: it emits a single script. The embed is handed to the host as an HTML
 * string (`Embeds.CreateAsync({ html })`), so a dynamic `import()` of a second
 * chunk would be a fetch the page cannot make — it has no origin, and no
 * document URL to resolve a relative path against. The browser build keeps its
 * lazy popover chunk; this one folds it in.
 *
 * The output is `dist/ui-embed`, next to — never over — the served dashboard in
 * `dist/ui`, because that build's file list is recorded and verified on its own
 * (`scripts/verify-ui-bundle.mjs`). `scripts/build-embed-html.mjs` then inlines
 * the two assets into one document for the plugin.
 *
 * Provider marks are not copied: the dashboard asks for them by their served
 * path (`src/ui/provider-catalog.ts:15`), and an embed has no server to answer
 * it. The panel's native cards keep their marks; the embedded page draws the
 * library fallback.
 */
const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(rootDir, "src/ui"),
  base: "/",
  publicDir: false,
  plugins: [solid({ include: SOLID_JSX_SOURCES })],
  resolve: {
    dedupe: ["solid-js", "solid-js/web", "solid-js/store", "@solidjs/meta"],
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
      output: { inlineDynamicImports: true },
    },
  },
});
