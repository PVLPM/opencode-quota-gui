import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { resolveBuildIdentity, validateBuildIdentity } from "./scripts/build-identity.mjs";
import { writeMarks } from "./scripts/lib/provider-marks.mjs";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const buildIdentity =
  process.env.OPENCODE_QUOTA_BUILD_IDENTITY === undefined
    ? resolveBuildIdentity(rootDir)
    : validateBuildIdentity(JSON.parse(process.env.OPENCODE_QUOTA_BUILD_IDENTITY));

/** The catalog's mark artwork, and where the window loads it from. */
const MARK_SOURCE = "src/ui/assets/provider-logos";
const MARK_TARGET = "dist/gui-psychoscript/marks";
/** The plugin's own app icons, beside the marks. */
const ICON_SOURCE = "src/psychoscript/icons";
const ICON_TARGET = "dist/gui-psychoscript/icons";

/**
 * Ships the provider marks as image files beside the entry.
 *
 * The window draws a mark with `ui.image`, which loads a file of the plugin's
 * folder by its relative path, so the marks travel as files rather than as data
 * URLs inlined into the entry: `init.js` stays small enough for the host's VM to
 * parse, and a mark is loaded only when a provider names it.
 *
 * Each mark's ink is baked in (`scripts/lib/provider-marks.mjs`): an image
 * inherits no theme colour, so `currentColor` would draw nothing.
 *
 * `icons/` holds only the plugin's own app icons now. It is emptied first so a
 * file deleted from the source stops shipping, and left absent when there is
 * none. Only those two folders are cleared: `init.js` and `plugin.toml` are the
 * build's own output in the same `outDir` and stay put.
 */
function providerMarks() {
  return {
    name: "psychoscript-provider-marks",
    closeBundle() {
      const marks = writeMarks(MARK_SOURCE, MARK_TARGET);
      rmSync(ICON_TARGET, { recursive: true, force: true });
      if (existsSync(ICON_SOURCE)) cpSync(ICON_SOURCE, ICON_TARGET, { recursive: true });
      this.info(`provider marks: ${MARK_TARGET} (${marks.length} marks)`);
    },
  };
}

/**
 * Psychoscript GUI build (OpenCode Desktop 2.6+).
 *
 * The host loads the built folder itself: `plugin.toml` names it, and the file
 * the host runs is the schema's default `entry`, `init.js` — no key in the
 * manifest names it, so the build has to write that name. It runs in the host's
 * own VM rather than through Node's module loader. So the build is one CommonJS
 * file with `@opencode/*` and the Rune runtime left to the host, plus the marks
 * and icons the same folder ships.
 */
export default defineConfig({
  // The same build literal the browser UI and the packed backend receive: the
  // window compares it with the server's health answer (1.4.0's native build
  // did this at `74e8fcfd:vite.native.config.mjs:5,27-29,32`).
  define: { __OPENCODE_QUOTA_BUILD_IDENTITY__: JSON.stringify(buildIdentity) },
  plugins: [providerMarks()],
  build: {
    lib: {
      entry: "src/psychoscript/init.ts",
      formats: ["cjs"],
      // The manifest's default entry is `init.js`; the package is a module, so
      // Vite would otherwise pick the `.cjs` extension for a CommonJS output.
      fileName: () => "init.js",
    },
    outDir: "dist/gui-psychoscript",
    emptyOutDir: false,
    target: "es2020",
    minify: false,
    sourcemap: false,
    rollupOptions: {
      external: ["@opencode/plugin", "@opencode/ui", "@rune/signal"],
    },
  },
});
