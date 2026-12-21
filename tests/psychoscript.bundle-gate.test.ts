import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The Psychoscript bundle gate, one broken artifact per rule.
 *
 * `scripts/verify-psychoscript-bundle.mjs` reads a build, so nothing else in
 * this suite would notice a rule that stopped working: a neutered check still
 * passes the real `dist`. Each case here writes the smallest artifact that
 * breaks one rule — an empty entry, a stubbed export, an indirect require, a
 * bare `Intl`, a manifest key the host's schema forbids — into a temporary
 * package and runs the gate over it, asserting the reason it must name.
 *
 * The fixture is the folder *and* the `package.json` beside it, because the
 * export rule is about the package rather than the folder alone: an export that
 * names another plugin's manifest can only be tested by handing the gate a
 * package that declares one. The gate takes both as arguments for exactly that
 * reason, and defaults to this repository's own pair.
 *
 * Nothing here loads the built bundle, imports a Solid component or opens a
 * browser: each case is one `node` process over a folder of text files.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gatePath = path.join(repoRoot, "scripts/verify-psychoscript-bundle.mjs");
const tempDirs: string[] = [];

const PACKAGE_NAME = "opencode-quota-gui";
const MANIFEST = `id = "${PACKAGE_NAME}"
name = "Quota & Usage"
version = "1.4.0"
contract = "1.22"
description = "Quota, token usage, and provider limits inside OpenCode Desktop."
capabilities = ["server-rpc"]
`;

/** Filler that clears the entry's size floor without adding a rule to break. */
const FILLER = `/* ${"the build wrote this entry ".repeat(60)}*/`;

/** A valid entry: the host's library, an export, and more than 1024 bytes. */
const VALID_ENTRY = `${FILLER}
const plugin = require("@opencode/plugin");
module.exports = plugin.defineWindow((ctx) => {
  const signal = ctx.CreateSignal();
  signal.Fire();
});
`;

/** An entry with the two facts the host needs, and one `body` added to it. */
function entry(body: string): string {
  return `${FILLER}
const plugin = require("@opencode/plugin");
${body}
module.exports = plugin.defineWindow((ctx) => {
  ctx.CreateSignal().Fire();
});
`;
}

const VALID_PACKAGE = {
  name: PACKAGE_NAME,
  version: "1.4.0",
  exports: { "./gui-experimental": { default: "./dist/gui-psychoscript/plugin.toml" } },
};

interface Fixture {
  readonly folder: string;
  readonly manifest: string;
}

function buildFixture(
  overrides: {
    readonly manifest?: string;
    readonly entry?: string;
    readonly packageJson?: Record<string, unknown>;
    /** Marks the folder ships: file name without the extension -> its text. */
    readonly marks?: Readonly<Record<string, string>>;
    /** The provider catalog the package carries, by logo key. */
    readonly catalog?: {
      readonly generated?: readonly string[];
      readonly local?: readonly string[];
    };
  } = {},
): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "psychoscript-bundle-gate-"));
  tempDirs.push(root);
  const folder = path.join(root, "dist", "gui-psychoscript");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "plugin.toml"), overrides.manifest ?? MANIFEST, "utf8");
  writeFileSync(path.join(folder, "init.js"), overrides.entry ?? VALID_ENTRY, "utf8");
  const marks = overrides.marks ?? { generic: "<svg/>" };
  mkdirSync(path.join(folder, "marks"), { recursive: true });
  for (const [name, text] of Object.entries(marks)) {
    writeFileSync(path.join(folder, "marks", `${name}.svg`), text, "utf8");
  }
  const catalogEntry = (key: string) => ({
    label: key,
    url: `/assets/providers/${key}.svg`,
  });
  const writeCatalog = (relative: string, keys: readonly string[] | undefined) => {
    if (keys === undefined) return;
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    const logos = Object.fromEntries(keys.map((key) => [key, catalogEntry(key)]));
    writeFileSync(file, JSON.stringify({ logos }), "utf8");
  };
  writeCatalog("src/ui/provider-logos.generated.json", overrides.catalog?.generated);
  writeCatalog("src/ui/assets/provider-logos/local-overrides.json", overrides.catalog?.local);
  const manifest = path.join(root, "package.json");
  writeFileSync(manifest, JSON.stringify({ ...VALID_PACKAGE, ...overrides.packageJson }), "utf8");
  return { folder, manifest };
}

function verify(fixture: Fixture) {
  return spawnSync(process.execPath, [gatePath, fixture.folder, fixture.manifest], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

/** The problems the gate printed, one line per broken rule. */
function problems(result: ReturnType<typeof verify>): string[] {
  return String(result.stderr)
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("- "));
}

/** A rejected artifact whose reason is on its own: one broken rule, named. */
function expectSingleProblem(result: ReturnType<typeof verify>, reason: string): void {
  expect(result.status).toBe(1);
  const lines = problems(result);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(reason);
}

/** A rejected artifact whose named reason may sit beside another broken rule. */
function expectProblem(result: ReturnType<typeof verify>, reason: string): void {
  expect(result.status).toBe(1);
  expect(problems(result).some((line) => line.includes(reason))).toBe(true);
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("the Psychoscript bundle gate", () => {
  it("accepts an artifact that satisfies every rule", () => {
    const result = verify(buildFixture());

    expect(problems(result)).toEqual([]);
    expect(result.status).toBe(0);
    expect(String(result.stdout)).toContain("Psychoscript bundle verified");
  });

  it("rejects an empty entry", () => {
    const result = verify(buildFixture({ entry: "" }));

    // Nothing to require and nothing to export: every entry rule fails.
    expectProblem(result, "init.js is 0 B; a real entry is more than 1024 bytes of code");
    expectProblem(result, "never requires @opencode/plugin");
    expectProblem(result, "never assigns module.exports");
  });

  it("rejects a stub that assigns an empty export", () => {
    const result = verify(
      buildFixture({
        entry: `${FILLER}\nconst plugin = require("@opencode/plugin");\nmodule.exports = {};\n`,
      }),
    );

    expectSingleProblem(result, "assigns module.exports no value");
  });

  it("rejects an entry that never requires the host's plugin library", () => {
    const result = verify(
      buildFixture({
        entry: `${FILLER}\nconst ui = require("@opencode/ui");\nmodule.exports = ui;\n`,
      }),
    );

    expectSingleProblem(result, "never requires @opencode/plugin");
  });

  it("rejects an entry that never assigns module.exports", () => {
    const result = verify(
      buildFixture({
        entry: `${FILLER}\nconst plugin = require("@opencode/plugin");\nplugin.defineWindow;\n`,
      }),
    );

    expectSingleProblem(result, "never assigns module.exports");
  });

  it("accepts a folder whose marks cover the catalog it carries", () => {
    // The real folder has one mark per catalog key; a rule that failed here
    // would fail every real build.
    const result = verify(
      buildFixture({
        marks: {
          generic: "<svg/>",
          anthropic: "<svg/>",
          openai: "<svg/>",
          "claude-agent": "<svg/>",
        },
        catalog: { generated: ["anthropic", "openai"], local: ["claude-agent"] },
      }),
    );

    expect(problems(result)).toEqual([]);
    expect(result.status).toBe(0);
  });

  it("rejects a folder with no generic mark", () => {
    // The page draws this file for every provider it cannot name, so its
    // absence is a gap rather than a missing decoration.
    const result = verify(buildFixture({ marks: { anthropic: "<svg/>" } }));

    expectSingleProblem(result, "dist/gui-psychoscript/marks/generic.svg is missing");
  });

  it("rejects a mark the catalog names but the folder lacks", () => {
    const result = verify(
      buildFixture({
        marks: { generic: "<svg/>", anthropic: "<svg/>" },
        catalog: { generated: ["anthropic", "openai"] },
      }),
    );

    expectSingleProblem(result, "dist/gui-psychoscript/marks/openai.svg is missing");
  });

  it("rejects a mark that still paints currentColor", () => {
    // An image inherits no theme ink: the fill would draw nothing.
    const result = verify(
      buildFixture({ marks: { generic: '<svg><path fill="currentColor"/></svg>' } }),
    );

    expectSingleProblem(result, "marks/generic.svg paints currentColor");
  });

  it("rejects a marks folder past the host's file walk", () => {
    // 501 marks including the generic one: one file past the cap, and every
    // other rule satisfied, so the count is the reason it fails.
    const marks: Record<string, string> = { generic: "<svg/>" };
    for (let index = 0; index < 500; index += 1) marks[`mark-${index}`] = "<svg/>";
    const result = verify(buildFixture({ marks }));

    expectSingleProblem(result, "dist/gui-psychoscript/marks holds 501 files");
  });

  it("rejects an indirect require", () => {
    const result = verify(
      buildFixture({
        entry: entry(`const name = "@opencode/ui";
require(name);`),
      }),
    );

    expectSingleProblem(
      result,
      "calls require() once with something other than a quoted module name",
    );
  });

  it("rejects a require whose module name is built at run time", () => {
    const result = verify(
      buildFixture({
        entry: entry(`const mirror = { ui: "@opencode/ui" };
require(mirror["ui"]);`),
      }),
    );

    expectSingleProblem(
      result,
      "calls require() once with something other than a quoted module name",
    );
  });

  it("rejects Intl in code, and names the formatter it reached for", () => {
    const result = verify(buildFixture({ entry: entry("const clock = Intl.DateTimeFormat;") }));

    // Two rules, because the build broke two: the global is gone, and the
    // formatter it was about to build is the reason the first one matters.
    expectProblem(result, "contains Intl in its code");
    expectProblem(result, "contains Intl. in its code");
    expectProblem(result, "contains DateTimeFormat in its code");
  });

  it("rejects a locale formatter call, which is Intl at runtime", () => {
    const result = verify(
      buildFixture({ entry: entry('const exact = count.toLocaleString("en-US");') }),
    );

    expectSingleProblem(result, "contains toLocale in its code");
  });

  it("rejects a locale date call by its longer name", () => {
    const result = verify(
      buildFixture({ entry: entry('const day = new Date(ms).toLocaleDateString("en-GB");') }),
    );

    expectSingleProblem(result, "contains toLocale in its code");
  });

  it("rejects a formatter built by name, with no Intl in sight", () => {
    const result = verify(buildFixture({ entry: entry("const clock = new DateTimeFormat();") }));

    expectSingleProblem(result, "contains DateTimeFormat in its code");
  });

  it("rejects a bare Intl that only names the global", () => {
    const result = verify(buildFixture({ entry: entry("const reference = Intl;") }));

    expectSingleProblem(result, "contains Intl in its code");
  });

  it("rejects Reflect in code", () => {
    const result = verify(buildFixture({ entry: entry("const keys = Reflect.ownKeys({});") }));

    expectSingleProblem(result, "contains Reflect in its code");
  });

  it.each([
    ["eval(", 'eval("globalThis");'],
    ["Function(", 'const make = Function("return globalThis")();'],
    ["Symbol(", 'const mark = Symbol("mark");'],
  ])("rejects %s, which the VM cannot evaluate", (name, body) => {
    const result = verify(buildFixture({ entry: entry(body) }));

    expectSingleProblem(result, `contains ${name} in its code`);
  });

  it("rejects a private class member", () => {
    const result = verify(
      buildFixture({
        entry: entry(`class Holder {
  #value = 1;
  read() {
    return this.#value;
  }
}`),
      }),
    );

    expectSingleProblem(result, "uses a private class member (#name)");
  });

  it("reads a regex literal as data instead of letting its quote blank the code after it", () => {
    const result = verify(
      buildFixture({ entry: entry(`const quote = /["']/u;\nconst clock = Intl.DateTimeFormat;`) }),
    );

    // The literal carries a quote of each kind; a scanner that took them for
    // string delimiters would blank the `Intl` below and pass the artifact.
    expectProblem(result, "contains Intl in its code");
  });

  it("rejects a manifest id that is not the package name", () => {
    const result = verify(
      buildFixture({ manifest: MANIFEST.replace(`id = "${PACKAGE_NAME}"`, 'id = "another-gui"') }),
    );

    expectSingleProblem(result, "id is another-gui, but the package is opencode-quota-gui");
  });

  it("rejects a manifest that names another entry", () => {
    const result = verify(buildFixture({ manifest: `${MANIFEST}entry = "other.js"\n` }));

    expectSingleProblem(result, "names entry other.js, but the build writes init.js");
  });

  it("rejects a manifest key the host schema does not allow", () => {
    const result = verify(buildFixture({ manifest: `${MANIFEST}edition = "x"\n` }));

    expectSingleProblem(result, "declares edition, which the host schema does not allow");
  });

  it("rejects a manifest with no version, beside the mismatch the absence also causes", () => {
    const result = verify(buildFixture({ manifest: MANIFEST.replace('version = "1.4.0"\n', "") }));

    expectProblem(result, "has no version");
    expectProblem(result, "version is undefined, but package.json is 1.4.0");
  });

  it("rejects an export that names another plugin's manifest", () => {
    const result = verify(
      buildFixture({
        packageJson: {
          exports: { "./gui-experimental": { default: "./dist/other/plugin.toml" } },
        },
      }),
    );

    expectSingleProblem(result, "resolves to dist/other/plugin.toml; it must resolve to");
  });
});
