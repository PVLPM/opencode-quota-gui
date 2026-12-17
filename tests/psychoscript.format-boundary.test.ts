import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The formatter boundary the Psychoscript window has to stay inside.
 *
 * The host runs the window half in a VM with no `Intl`, and every `toLocale*`
 * call is an `Intl` formatter at runtime, so a formatter that reaches one cannot
 * be in the window's bundle (`scripts/verify-psychoscript-bundle.mjs` scans the
 * built entry for exactly those names).
 *
 * `src/ui/format.ts` is the dashboard's formatting module and it keeps the
 * locale half: timestamps, day and month labels, bucketed ranges, exact counts
 * and plurals. The window needs the other half — counts, percentages, costs,
 * durations, identities and two chart captions — so that half lives in
 * `src/ui/format-no-intl.ts` and the window imports it directly. `format.ts`
 * re-exports those names unchanged for the dashboard, which keeps one import.
 *
 * Left as it was, the window imported its figures from `format.ts` and only the
 * bundler kept the locale half out, by proving the unused exports dead. That is
 * a build-time accident rather than a contract: the day a window module asks
 * `format.ts` for something that reaches a `toLocale*` call, the artifact ships
 * `Intl` and the host VM throws on load. This test holds the line at the import
 * graph instead of at the bundle, so the failure arrives in a unit test.
 *
 * Imports are read as imports, not as text: several window modules cite
 * `src/ui/format.ts:229` in a comment as the v1.4.0 provenance of a rule they
 * keep, and those citations are legitimate. Only a specifier counts.
 *
 * What this does not prove, and does not claim: one dashboard module the window
 * imports for other reasons — `src/ui/model-analytics.ts` — still reaches
 * `format.ts` by value, so the artifact's freedom from `Intl` still rests on the
 * bundler for that one road. Repointing that module is the dashboard's change,
 * not the window's. The built entry is what `scripts/verify-psychoscript-bundle.mjs`
 * checks, and it checks it on the artifact rather than on these sources.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = "src/psychoscript/init.ts";
const TREE = "src/psychoscript";
/** The dashboard's locale module: the one file the window may not reach. */
const LOCALE_MODULE = "src/ui/format.ts";
/** The half of it that reads no locale, which is what the window imports. */
const LOCALE_FREE_MODULE = "src/ui/format-no-intl.ts";

interface SourceImports {
  /** Every import and re-export specifier, type-only ones included. */
  readonly all: string[];
  /** The specifiers the bundler keeps: the VM actually loads these. */
  readonly value: string[];
}

interface ModuleFile {
  readonly file: string;
  readonly imports: SourceImports;
}

/** Removes block comments and trailing line comments, keeping string contents. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .split("\n")
    .map((line) => {
      const index = line.indexOf("//");
      if (index === -1) return line;
      const quotes = (line.slice(0, index).match(/["'`]/gu) ?? []).length;
      return quotes % 2 === 0 ? line.slice(0, index) : line;
    })
    .join("\n");
}

/**
 * Static, side-effect, dynamic and re-export specifiers, with `import type` and
 * `export type` marked as erased. Every statement in this repository ends with
 * `;`, which is what keeps the statement pattern from crossing into the next one.
 */
function sourceImports(source: string): SourceImports {
  const text = stripComments(source);
  const all = new Set<string>();
  const value = new Set<string>();

  const statement = /\b(?:import|export)\s+(type\s+)?[^;]*?\bfrom\s*["']([^"']+)["']/gsu;
  for (const match of text.matchAll(statement)) {
    const specifier = match[2] ?? "";
    all.add(specifier);
    if (match[1] === undefined) value.add(specifier);
  }
  for (const pattern of [
    /(?:^|\n)\s*import\s*["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1] ?? "";
      all.add(specifier);
      value.add(specifier);
    }
  }

  return { all: [...all], value: [...value] };
}

/**
 * `src/x/y.js` (or `src/x/y`, or `src/x/y/index.js`) → the `.ts` source it names.
 *
 * The window's modules write the emitted `.js` name and the dashboard's write
 * the source name, so both forms are resolved here; a specifier that names
 * nothing on disk is the typechecker's problem and is skipped.
 */
function resolveSource(fromFile: string, specifier: string): string | undefined {
  const base = path.posix.normalize(
    path.posix.join(path.posix.dirname(fromFile), specifier.replace(/\.js$/u, ".ts")),
  );
  for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
    if (existsSync(path.join(repoRoot, candidate))) return candidate;
  }
  return undefined;
}

/** Every `.ts` file under a source directory, with forward slashes. */
function treeFiles(dir: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(path.join(repoRoot, dir, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...treeFiles(dir, relative));
    else if (entry.name.endsWith(".ts")) files.push(`${dir}/${relative}`);
  }
  return files;
}

function readModule(file: string): ModuleFile {
  return { file, imports: sourceImports(readFileSync(path.join(repoRoot, file), "utf8")) };
}

/** Every module one file names in a specifier of the selected kind, its own included. */
function resolvedTargets({ file, imports }: ModuleFile, kind: keyof SourceImports): string[] {
  const targets: string[] = [];
  for (const specifier of imports[kind]) {
    if (!specifier.startsWith(".")) continue;
    const target = resolveSource(file, specifier);
    if (target !== undefined) targets.push(target);
  }
  return targets;
}

/** The modules one entry reaches, following the specifiers `kind` selects. */
function moduleGraph(entry: string, kind: keyof SourceImports): ModuleFile[] {
  const seen = new Map<string, ModuleFile>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined || seen.has(file)) continue;
    const module = readModule(file);
    seen.set(file, module);
    for (const target of resolvedTargets(module, kind)) queue.push(target);
  }
  return [...seen.values()];
}

const windowTree = treeFiles(TREE).map(readModule);
const loaded = moduleGraph(ENTRY, "value");

describe("the Psychoscript formatter boundary", () => {
  it("reads the window's own sources rather than an empty tree", () => {
    // A resolver that silently walked nothing would pass every check below.
    expect(windowTree.length).toBeGreaterThanOrEqual(30);
    expect(windowTree.map(({ file }) => file)).toContain(ENTRY);
    expect(loaded.map(({ file }) => file)).toContain(ENTRY);
  });

  it("imports no module that reads a locale, from any file in the window", () => {
    const offenders = windowTree
      .filter((module) => resolvedTargets(module, "all").includes(LOCALE_MODULE))
      .map(({ file }) => file);

    expect(offenders).toEqual([]);
  });

  it("takes its figures from the locale-free module, as the dashboard does", () => {
    // A file list alone would pass on a module that had simply been imported for
    // a type: these are value specifiers, and the entry loads the module.
    const importers = windowTree
      .filter((module) => resolvedTargets(module, "value").includes(LOCALE_FREE_MODULE))
      .map(({ file }) => file)
      .sort();

    expect(importers).toEqual(
      expect.arrayContaining([
        "src/psychoscript/ui/charts/model-detail-chart.ts",
        "src/psychoscript/ui/charts/models-ranking-chart.ts",
        "src/psychoscript/ui/charts/session-chart.ts",
        "src/psychoscript/ui/charts/usage-stacked-chart.ts",
        "src/psychoscript/ui/model.ts",
        "src/psychoscript/ui/session-header.ts",
      ]),
    );
    expect(loaded.map(({ file }) => file)).toContain(LOCALE_FREE_MODULE);
  });

  it("keeps the locale-free module's own source free of a locale", () => {
    // The moved formatters are not merely unused by the window: the module holds
    // nothing that would need `Intl` if it were called. Comments are stripped, so
    // the doc that names the missing global does not read as code. `toLocale` has
    // no trailing boundary because the calls it stands for are `toLocaleString`
    // and `toLocaleDateString`.
    const code = stripComments(readFileSync(path.join(repoRoot, LOCALE_FREE_MODULE), "utf8"));
    const forbidden = [
      { name: "Intl", pattern: /\bIntl\b/u },
      { name: "DateTimeFormat", pattern: /\bDateTimeFormat\b/u },
      { name: "toLocale", pattern: /\btoLocale/u },
    ] as const;
    const hits = forbidden.filter(({ pattern }) => pattern.test(code)).map(({ name }) => name);

    expect(hits).toEqual([]);
  });
});
