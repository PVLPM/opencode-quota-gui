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
  "tests/gui.session-model-strip.test.ts",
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

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: ["tests/**/*.test.ts"],
          exclude: [...configDefaults.exclude, ...DOM_TESTS, ...BROWSER_PROBE_TESTS],
          setupFiles: ["tests/setup.ts"],
          // Tests that run git, build, or open SQLite take 7-11 s on the Windows CI runner and on a
          // busy machine, past Vitest's 5 s default. A test that really hangs still fails.
          testTimeout: 30_000,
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
