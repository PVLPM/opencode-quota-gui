import { fileURLToPath } from "node:url";
import solid from "vite-plugin-solid";
import { configDefaults, defineConfig } from "vitest/config";

const DOM_TESTS = [
  "tests/gui.native-session-header-dom.test.ts",
  "tests/gui.native-session-header-measure-dom.test.ts",
  "tests/gui.native-session-header-mount-dom.test.ts",
  "tests/gui.native-controls-dom.test.ts",
  "tests/gui.runway-dom.test.ts",
  "tests/gui.runway-web-dom.test.ts",
  "tests/gui.usage-dom.test.ts",
  "tests/gui.usage-tabs.test.ts",
  "tests/gui.native-compatibility-runtime.test.ts",
  "tests/gui.native-cache-composer-pill.test.ts",
  "tests/gui.model-alias-tooltip-dom.test.ts",
  "tests/gui.model-alias-surfaces.test.ts",
  "tests/gui.settings-usage-import-dom.test.ts",
];

/**
 * GUI tests that render the shipped components to markup (`renderToString`).
 *
 * They used to start a private Vite dev server in `beforeAll` and load the
 * modules with `ssrLoadModule`, which meant a full Solid compile of the UI tree
 * per file and a setup timeout under the default worker count. They now import
 * the modules directly and let this project compile them once.
 */
const GUI_SSR_TESTS = [
  "tests/gui.native-session-header.test.ts",
  "tests/gui.progress-loading.test.ts",
  "tests/gui.provider-presentation.test.ts",
  "tests/gui.reset-row-dom.test.ts",
];

/**
 * GUI tests that mount the shipped components on the fixture renderer
 * (`generate: "universal"`): the real reactive runtime, plain-object output, no
 * DOM and no browser. They compile to `tests/fixtures/gui-test-renderer.ts`
 * instead of `solid-js/web`, which is what the aliases below route.
 */
const GUI_UNIVERSAL_TESTS = [
  "tests/gui.build-identity-ui.test.ts",
  "tests/gui.chart-polish.test.ts",
  "tests/gui.home-composition.test.ts",
  "tests/gui.models-analytics.test.ts",
  "tests/gui.quota-card-copy.test.ts",
];

/**
 * GUI tests that drive a Native controller. Solid's Node export is the inert
 * server build, so these controllers and the signals around them only run at
 * all on the client build; they render no markup and need no DOM.
 */
const GUI_CLIENT_TESTS = [
  "tests/gui.native-panel-state.test.ts",
  "tests/gui.native-runtime.test.ts",
  "tests/gui.native-session-header-source-temporal.test.ts",
  "tests/gui.native-session-header-source.test.ts",
  "tests/gui.native-settings-page-state.test.ts",
];

/**
 * The files that start a real headless Chromium and read its `--dump-dom`
 * output. Every one of them is a cold browser start against a fresh profile,
 * and the suite runs up to `availableParallelism - 1` test files at once.
 * Launching several of them beside the rest of the suite starves the start, so
 * a probe loses its test timeout without a single measurement failing.
 *
 * They still run and still assert. They only stop overlapping: a project with
 * `fileParallelism: false` gets one worker, and Vitest runs such projects in a
 * single sequential group after the parallel ones, so no two probes ever hold a
 * browser at the same time.
 */
const BROWSER_PROBE_TESTS = [
  "tests/gui.interactive-popover.test.ts",
  "tests/gui.native-temporal-popover-layout.test.ts",
  "tests/gui.range-control-layout.test.ts",
  "tests/gui.session-header-slot-anchor.test.ts",
  "tests/gui.session-model-strip.test.ts",
];

/**
 * The probes that also render shipped components, so they need the server
 * compiler as well as the browser. They keep `fileParallelism: false` for the
 * same reason as the rest: a cold browser start beside another probe loses its
 * timeout. The serialization is the project's, not the file's.
 */
const BROWSER_PROBE_SSR_TESTS = [
  "tests/gui.settings-row-layout.test.ts",
  "tests/gui.temporal-ui.test.ts",
];

/**
 * The one browser probe that also renders Solid components, so it keeps the DOM
 * project's compiler, browser condition and single Solid copy.
 */
const BROWSER_PROBE_DOM_TESTS = ["tests/gui.usage-dom.test.ts"];

const SOLID_DEV = fileURLToPath(new URL("./node_modules/solid-js/dist/dev.js", import.meta.url));
const SOLID_WEB_DEV = fileURLToPath(
  new URL("./node_modules/solid-js/web/dist/dev.js", import.meta.url),
);
const SOLID_CLIENT = fileURLToPath(
  new URL("./node_modules/solid-js/dist/solid.js", import.meta.url),
);
const SOLID_STORE_CLIENT = fileURLToPath(
  new URL("./node_modules/solid-js/store/dist/store.js", import.meta.url),
);

/**
 * A DOM test has to share one Solid instance between the test, the controller
 * and the compiled component. Without this, Vitest can externalize `solid-js`
 * for the test while Vite resolves the browser build for the component, and
 * signals created in one copy are invisible to effects in the other.
 */
const solidAliases = [
  { find: /^solid-js$/u, replacement: SOLID_DEV },
  { find: /^solid-js\/web$/u, replacement: SOLID_WEB_DEV },
];

/** Sources the Solid DOM compiler has to transform. */
const solidDomSources = [
  /src\/native\/.*\.tsx$/,
  /src\/ui\/.*\.tsx$/,
  /node_modules\/.*@opencode\/ui\/.*\.tsx$/,
  /node_modules\/.*@kobalte\/.*\.jsx$/,
];

const solidDomResolve = { conditions: ["browser", "development"], alias: solidAliases };

/**
 * Only the projects that render components need the Solid DOM compiler and the
 * browser condition; the rest of the suite keeps the Node runtime. A factory
 * keeps each project's Vite config its own object.
 */
const solidDomTestOptions = () => ({
  environment: "happy-dom",
  setupFiles: ["tests/setup.ts"],
  testTimeout: 30_000,
  // `inline` wins over `external` in Vitest. The external entry is present only
  // so vite-plugin-solid does not replace this block with its own external-only
  // default and pull in a second Solid copy.
  server: {
    deps: { inline: [/solid-js/, /@opencode\/ui/, /@kobalte/], external: [/solid-js/] },
  },
});

/**
 * The markup project compiles the same sources the production build does, for
 * the server: `renderToString` needs `generate: "ssr"`, and the compiled code
 * imports `solid-js/web`'s server build, which the Node condition already
 * selects once `solid-js` stays external. `@opencode/ui` ships TSX source, so it
 * has to stay inside the compiler.
 *
 * The include mirrors `SOLID_JSX_SOURCES` from `vite.ui.config.mjs`. That module
 * resolves the build identity from git when it loads, so the config keeps its
 * own copy rather than making every run depend on a checkout.
 */
const solidSsrSources = [
  /src\/ui\//,
  /src\/native\//,
  /@opencode\/ui\//,
  /@kobalte\/core\//,
  /@kitlangton\/solid-motion\//,
];

/**
 * The Solid libraries the shipped components pull in. Vite inlines them in an
 * SSR server because it can compile their JSX, but Vitest externalizes a
 * package by default and Node cannot import `.jsx`. `solid-js` itself stays
 * external: the Node condition then picks its server build, which is what
 * `renderToString` needs.
 */
const solidFrameworkPackages = [/@opencode\/ui/, /@kobalte/, /@kitlangton/, /@solid-primitives/];

const guiSsrTestOptions = () => ({
  environment: "node",
  setupFiles: ["tests/setup.ts"],
  testTimeout: 30_000,
  server: { deps: { inline: solidFrameworkPackages } },
});

const GUI_TEST_RENDERER = fileURLToPath(
  new URL("./tests/fixtures/gui-test-renderer.ts", import.meta.url),
);
const GUI_SOLID_WEB_SHIM = fileURLToPath(
  new URL("./tests/fixtures/gui-solid-web.ts", import.meta.url),
);

/**
 * The universal rig needs the client build of the reactive core — the Node
 * condition would hand the components the server's inert signals — and one
 * `solid-js/web` whose `Dynamic` can write to the fixture renderer. Aliasing
 * each entry point is what keeps a single copy of each.
 */
const solidUniversalAliases = [
  { find: "@gui-test-renderer", replacement: GUI_TEST_RENDERER },
  { find: /^solid-js$/u, replacement: SOLID_CLIENT },
  { find: /^solid-js\/web$/u, replacement: GUI_SOLID_WEB_SHIM },
  { find: /^solid-js\/store$/u, replacement: SOLID_STORE_CLIENT },
];

const guiClientTestOptions = () => ({
  environment: "node",
  setupFiles: ["tests/setup.ts"],
  testTimeout: 30_000,
  // The alias only reaches a module that goes through this pipeline, so the
  // reactive core has to be inlined to land on the client build.
  server: { deps: { inline: [/solid-js/], external: [/solid-js/] } },
});

const guiUniversalTestOptions = () => ({
  environment: "node",
  setupFiles: ["tests/setup.ts"],
  testTimeout: 30_000,
  // `inline` wins over `external` in Vitest. The external entry is present only
  // so vite-plugin-solid does not replace this block with its own external-only
  // default and leave the aliased core and the libraries on another copy.
  server: { deps: { inline: [/solid-js/, ...solidFrameworkPackages], external: [/solid-js/] } },
});

export default defineConfig({
  test: {
    // The layout probes render pages in a real Chromium. A cold browser start
    // next to `availableParallelism - 1` busy workers measured 20-40 s — past
    // the 30 s test timeout — so the browser is started once here, while the
    // machine is still idle, and every probe renders into it over CDP
    // (tests/helpers/resident-layout-browser.ts). When no browser exists, or
    // the start fails, the probes keep their own cold-start path.
    globalSetup: ["./tests/helpers/resident-layout-browser.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: [
            ...configDefaults.exclude,
            ...DOM_TESTS,
            ...BROWSER_PROBE_TESTS,
            ...BROWSER_PROBE_SSR_TESTS,
            ...GUI_SSR_TESTS,
            ...GUI_UNIVERSAL_TESTS,
            ...GUI_CLIENT_TESTS,
          ],
          setupFiles: ["tests/setup.ts"],
          // Tests that run git, build, or open SQLite take 7-11 s on the Windows CI runner and on a
          // busy machine, past Vitest's 5 s default. A test that really hangs still fails.
          testTimeout: 30_000,
          // `dist/**` is compiler output, so the pipeline adds nothing: running
          // the modules the smoke dashboard loads through Vite costs 3-5 s
          // inside the worker, against 0.45 s when Node loads the same files as
          // they are. This is the only project that loads `dist`, and the
          // sources a test imports beside a built module still go through the
          // pipeline.
          server: { deps: { external: [/[\\/]dist[\\/]/] } },
        },
      },
      {
        extends: true,
        plugins: [solid({ include: solidDomSources })],
        resolve: { ...solidDomResolve },
        test: {
          ...solidDomTestOptions(),
          name: "native-header-dom",
          include: DOM_TESTS.filter((file) => !BROWSER_PROBE_DOM_TESTS.includes(file)),
        },
      },
      {
        extends: true,
        plugins: [solid({ include: solidDomSources })],
        resolve: { ...solidDomResolve },
        test: {
          ...solidDomTestOptions(),
          name: "browser-probe-dom",
          include: BROWSER_PROBE_DOM_TESTS,
          fileParallelism: false,
        },
      },
      {
        extends: true,
        plugins: [solid({ include: solidSsrSources, ssr: true })],
        resolve: { dedupe: ["solid-js", "solid-js/web", "solid-js/store", "@solidjs/meta"] },
        test: {
          ...guiSsrTestOptions(),
          name: "gui-ssr",
          include: GUI_SSR_TESTS,
        },
      },
      {
        extends: true,
        plugins: [solid({ include: solidSsrSources, ssr: true })],
        resolve: { dedupe: ["solid-js", "solid-js/web", "solid-js/store", "@solidjs/meta"] },
        test: {
          ...guiSsrTestOptions(),
          name: "browser-probe-ssr",
          include: BROWSER_PROBE_SSR_TESTS,
          fileParallelism: false,
        },
      },
      {
        extends: true,
        plugins: [solid({ include: [/src\/native\//], ssr: true })],
        resolve: { alias: [{ find: /^solid-js$/u, replacement: SOLID_CLIENT }] },
        test: {
          ...guiClientTestOptions(),
          name: "gui-client",
          include: GUI_CLIENT_TESTS,
        },
      },
      {
        extends: true,
        plugins: [
          solid({
            include: solidSsrSources,
            // `universal` writes the tree through the fixture renderer rather than
            // the DOM; the components themselves are the shipped ones.
            solid: { generate: "universal", moduleName: "@gui-test-renderer" },
          }),
        ],
        resolve: { alias: solidUniversalAliases },
        test: {
          ...guiUniversalTestOptions(),
          name: "gui-universal",
          include: GUI_UNIVERSAL_TESTS,
        },
      },
      {
        extends: true,
        test: {
          name: "browser-probe",
          environment: "node",
          include: BROWSER_PROBE_TESTS,
          setupFiles: ["tests/setup.ts"],
          testTimeout: 30_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
