import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { buildEmbedDocument } from "./scripts/build-embed-html.mjs";
import { resolveBuildIdentity, validateBuildIdentity } from "./scripts/build-identity.mjs";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const buildIdentity =
  process.env.OPENCODE_QUOTA_BUILD_IDENTITY === undefined
    ? resolveBuildIdentity(rootDir)
    : validateBuildIdentity(JSON.parse(process.env.OPENCODE_QUOTA_BUILD_IDENTITY));

const ICON_SOURCE = "src/ui/assets/provider-logos";
const ICON_TARGET = "dist/gui-psychoscript/icons";

/**
 * The marks whose art is one ink, so drawing it in `currentColor` keeps the
 * shape and lets `ui.icon`'s colour and the theme decide the ink. Each one is
 * listed here rather than matched by pattern: the rest of the directory either
 * already uses `currentColor`, paints a second ink that carries the drawing, or
 * is an embedded bitmap, and only a look at the art tells those apart.
 *
 * Left alone, with the reason each one keeps its literals:
 * - `302ai`, `zenmux`: a second ink is the drawing (302ai's white knockouts,
 *   zenmux's light disc behind the glyph), so one ink would fill it in.
 * - `atomic-chat`, `hpc-ai`, `orcarouter`, `wafer.ai`: an embedded PNG, which no
 *   fill can recolour.
 */
const MONOCHROME_MARKS = new Set(["novita-ai", "regolo-ai", "zeldoc"]);

/** A colour written into a mark: hex, a CSS colour keyword or an `rgb()` call. */
const LITERAL_INK = "(#[0-9a-fA-F]{3,8}|black|white|rgb\\([^)]*\\))";

/**
 * Rewrites a monochrome mark's painted ink to `currentColor`, as either an
 * attribute (`fill="#303030"`) or a style declaration (`fill:#303030`). Anything
 * that is not a fill or a stroke — Inkscape's `pagecolor`, say — is untouched.
 */
function themedMark(text) {
  return text
    .replace(new RegExp(`(\\bfill\\s*=\\s*")${LITERAL_INK}(")`, "gu"), "$1currentColor$3")
    .replace(new RegExp(`(\\bstroke\\s*=\\s*")${LITERAL_INK}(")`, "gu"), "$1currentColor$3")
    .replace(new RegExp(`(\\bfill\\s*:\\s*)${LITERAL_INK}`, "gu"), "$1currentColor")
    .replace(new RegExp(`(\\bstroke\\s*:\\s*)${LITERAL_INK}`, "gu"), "$1currentColor");
}

/**
 * Ships the provider marks beside the entry.
 *
 * The host resolves a plugin's own icon by its file name from the plugin
 * folder's `icons/` directory, so the marks travel as files rather than as data
 * URLs inlined into the entry: `init.js` stays small enough for the host's VM to
 * parse, and a mark is loaded only when a provider names it.
 *
 * The target is emptied first: a mark renamed or removed upstream must stop
 * shipping, and copying over a directory that outlives the source leaves it
 * there for every later build. Only this folder is cleared — `init.js` and
 * `plugin.toml` are the build's own output in the same `outDir` and stay put.
 */
function providerIcons() {
  return {
    name: "psychoscript-provider-icons",
    closeBundle() {
      rmSync(ICON_TARGET, { recursive: true, force: true });
      mkdirSync(ICON_TARGET, { recursive: true });
      const marks = readdirSync(ICON_SOURCE, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".svg"))
        .map((entry) => entry.name);
      for (const mark of marks) {
        const text = readFileSync(path.join(ICON_SOURCE, mark), "utf8");
        const name = path.basename(mark, ".svg");
        writeFileSync(
          path.join(ICON_TARGET, mark),
          MONOCHROME_MARKS.has(name) ? themedMark(text) : text,
        );
      }
      this.info(`provider icons: ${ICON_TARGET} (${marks.length} marks)`);
    },
  };
}

/**
 * Inlines the embedded dashboard into the plugin's only page.
 *
 * The panel draws the 1.4.0 dashboard in a `ui.embed` node, and the page it
 * draws has to be a document the window can hand to the host as a string: the
 * window VM cannot read its own plugin folder, and the folder may hold one
 * script — this entry. So `src/psychoscript/embed/document.ts` carries the frame
 * with one marker in it, and this plugin swaps that marker for the built
 * dashboard's inlined script and stylesheet.
 *
 * A marker that survives into the bundle is the failure this guards: the page
 * would load with no dashboard in it and no error anywhere. Both ends are
 * checked — the source must contain the marker, and the emitted chunks must not.
 */
const EMBED_ASSETS_MARKER = "<!--quota-embed-assets-->";
const EMBED_DOCUMENT_SOURCE = "src/psychoscript/embed/document.ts";

function formatBytes(bytes) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

function embedDocumentPlugin() {
  return {
    name: "psychoscript-embed-document",
    apply: "build",
    transform(code, id) {
      if (!id.split("\\").join("/").endsWith(EMBED_DOCUMENT_SOURCE)) return undefined;
      const marker = `"${EMBED_ASSETS_MARKER}"`;
      if (!code.includes(marker)) {
        throw new Error(
          `${EMBED_DOCUMENT_SOURCE} no longer carries ${EMBED_ASSETS_MARKER}, so the embedded dashboard cannot be inlined`,
        );
      }
      const built = buildEmbedDocument(rootDir);
      this.info(
        `embedded dashboard: ${formatBytes(built.bytes)} inlined into ${EMBED_DOCUMENT_SOURCE}`,
      );
      // A function replacement: the document is JSON, and a `$` in the CSS would
      // otherwise be read as a replacement pattern.
      return { code: code.replace(marker, () => JSON.stringify(built.document)), map: null };
    },
    generateBundle(_options, bundle) {
      for (const [file, output] of Object.entries(bundle)) {
        if (output.type === "chunk" && output.code.includes(EMBED_ASSETS_MARKER)) {
          throw new Error(
            `${file} still contains ${EMBED_ASSETS_MARKER}; the embedded dashboard was not inlined`,
          );
        }
      }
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
 * file with `@opencode/*` and the Rune runtime left to the host, plus the icons/
 * the same folder ships.
 */
export default defineConfig({
  // The same build literal the browser UI and the packed backend receive: the
  // window compares it with the server's health answer (1.4.0's native build
  // did this at `74e8fcfd:vite.native.config.mjs:5,27-29,32`).
  define: { __OPENCODE_QUOTA_BUILD_IDENTITY__: JSON.stringify(buildIdentity) },
  plugins: [embedDocumentPlugin(), providerIcons()],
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
