import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Layer and import-graph rules (design spec §4.1, §11.1; R5, R6, R37).
 *
 * The browser ships from `src/ui`, which may reach `src/contracts` and the
 * public UI library (through one wrapper) and nothing else: no Node built-in, no
 * core or provider module from `src/lib`, and no server module from `src/gui`.
 * The server-side layer never imports the browser layer back.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function listFiles(dir: string, prefix = ""): string[] {
  const absolute = path.join(repoRoot, dir);
  const entries = readdirSync(absolute, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...listFiles(path.join(dir, entry.name), relative));
      continue;
    }
    files.push(relative);
  }
  return files;
}

/**
 * Every import specifier in a source file: static, re-export, side-effect, and
 * dynamic. The patterns anchor on the statement keyword and use the closing
 * quote of a real module string, so an identifier or a string that merely
 * contains the word "from" is never mistaken for an import.
 */
function importSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  for (const pattern of [
    /(?:^|\n)\s*(?:import|export)\b[^"'`]*?\bfrom\s*["']([^"']+)["']/g,
    /(?:^|\n)\s*import\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ]) {
    let match = pattern.exec(source);
    while (match !== null) {
      specifiers.add(match[1] ?? "");
      match = pattern.exec(source);
    }
  }
  return [...specifiers];
}

function sourceFiles(dir: string): { file: string; specifiers: string[] }[] {
  return listFiles(dir)
    .filter((file) => /\.(ts|tsx)$/.test(file))
    .map((file) => ({
      file: `${dir}/${file}`.replace(/\\/g, "/"),
      specifiers: importSpecifiers(readFileSync(path.join(repoRoot, dir, file), "utf8")),
    }));
}

const contracts = sourceFiles("src/contracts");
const ui = sourceFiles("src/ui");

describe("contract layer import rules", () => {
  it("has contract sources to check", () => {
    expect(contracts.map((entry) => entry.file).sort()).toEqual([
      "src/contracts/analytics-entity.ts",
      "src/contracts/analytics-temporal.ts",
      "src/contracts/build-identity.ts",
      "src/contracts/cache-observer.ts",
      "src/contracts/card-order.ts",
      "src/contracts/card-visibility.ts",
      "src/contracts/collision-safe-key.ts",
      "src/contracts/dashboard-errors.ts",
      "src/contracts/dashboard.ts",
      "src/contracts/dto-guards.ts",
      "src/contracts/embed-bridge-protocol.ts",
      "src/contracts/embed-document.ts",
      "src/contracts/embed-read.ts",
      "src/contracts/guards.ts",
      "src/contracts/identity.ts",
      "src/contracts/mistral-vibe-quota.ts",
      "src/contracts/openai-quota.ts",
      "src/contracts/provider-auto-resume.ts",
      "src/contracts/provider-failure.ts",
      "src/contracts/provider-identity.ts",
      "src/contracts/ranges.ts",
      "src/contracts/row-order.ts",
      "src/contracts/row-visibility.ts",
      "src/contracts/rpc-response.ts",
      "src/contracts/server-facts.ts",
      "src/contracts/settings.ts",
      "src/contracts/temporal.ts",
      "src/contracts/time-zone.ts",
      "src/contracts/usage-activity.ts",
      "src/contracts/usage.ts",
    ]);
  });

  it("keeps the contracts browser-safe: relative imports only", () => {
    const violations: string[] = [];
    for (const { file, specifiers } of contracts) {
      for (const specifier of specifiers) {
        if (!specifier.startsWith(".")) violations.push(`${file} → ${specifier}`);
        if (/^node:/.test(specifier)) violations.push(`${file} → ${specifier} (Node built-in)`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("never imports the server, the browser layer, or core from the contracts", () => {
    const violations: string[] = [];
    for (const { file, specifiers } of contracts) {
      for (const specifier of specifiers) {
        if (/\/(lib|gui|ui)\//.test(specifier)) violations.push(`${file} → ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("browser layer import rules", () => {
  it("imports only solid-js, the contracts, the wrapper, and its own modules", () => {
    const allowedPackage = (specifier: string): boolean =>
      specifier === "solid-js" || specifier.startsWith("solid-js/");
    const violations: string[] = [];
    for (const { file, specifiers } of ui) {
      for (const specifier of specifiers) {
        if (specifier.startsWith(".")) {
          if (specifier.includes("opencode-ui")) continue;
          const resolved = path.posix.normalize(
            path.posix.join(path.posix.dirname(file), specifier),
          );
          const allowed =
            resolved.startsWith("src/ui/") ||
            resolved.startsWith("src/contracts/") ||
            resolved.startsWith("node_modules");
          if (!allowed) violations.push(`${file} → ${specifier}`);
          continue;
        }
        if (allowedPackage(specifier)) continue;
        if (!/^@opencode\/ui\//.test(specifier)) violations.push(`${file} → ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps Node built-ins, core, provider, and server modules out of the browser layer", () => {
    const violations: string[] = [];
    for (const { file, specifiers } of ui) {
      for (const specifier of specifiers) {
        if (/^node:/.test(specifier)) violations.push(`${file} → ${specifier}`);
        if (/^\.\.\/(lib|gui)\//.test(specifier)) violations.push(`${file} → ${specifier}`);
        if (/^\.\.\/\.\.\/(lib|gui)\//.test(specifier)) violations.push(`${file} → ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("imports the public library from exactly one wrapper file", () => {
    const importers = ui
      .filter(({ specifiers }) =>
        specifiers.some((specifier) => /^@opencode\/ui\//.test(specifier)),
      )
      .map(({ file }) => file);
    expect(importers).toEqual(["src/ui/opencode-ui.ts"]);
  });

  it("does not import the browser layer from the server layer", () => {
    let server: { file: string; specifiers: string[] }[] = [];
    try {
      server = [...sourceFiles("src/gui")];
    } catch {
      server = [];
    }
    const violations = server.flatMap(({ file, specifiers }) =>
      specifiers
        .filter((specifier) => /\/ui(\/|$)/.test(specifier))
        .map((specifier) => `${file} → ${specifier}`),
    );
    expect(violations).toEqual([]);
  });
});

interface TsConfig {
  compilerOptions?: {
    jsxImportSource?: string;
    jsx?: string;
    lib?: string[];
    types?: string[];
    noEmit?: boolean;
    skipLibCheck?: boolean;
    strict?: boolean;
  };
  include?: string[];
  files?: string[];
  exclude?: string[];
}

function readTsConfig(file: string): TsConfig {
  // SAFETY: these are the repository's own TypeScript project files, and each
  // assertion below names the exact field it reads.
  return JSON.parse(readFileSync(path.join(repoRoot, file), "utf8")) as TsConfig;
}

/**
 * Whether a `tsconfig` `include` entry covers a file. Only `**` and `*` are
 * expanded, which is what the projects use and all this test needs.
 */
function covers(pattern: string, file: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const source = escaped.replace(/\*\*\//gu, "(?:.*/)?").replace(/\*/gu, "[^/]*");
  return new RegExp(`^${source}$`, "u").test(file);
}

/**
 * The files the Psychoscript project must compile: the entry the build takes
 * (`vite.psychoscript.config.mjs`), and the two modules it reaches first.
 */
const PSYCHOSCRIPT_SOURCES = [
  "src/psychoscript/init.ts",
  "src/psychoscript/data/index.ts",
  "src/psychoscript/ui/surface.ts",
];

describe("the TypeScript projects stay separate", () => {
  const backend = readTsConfig("tsconfig.json");
  const browser = readTsConfig("tsconfig.ui.json");
  const shared = readTsConfig("tsconfig.shared.json");
  const psychoscript = readTsConfig("tsconfig.psychoscript.json");

  it("keeps the browser, shared and Psychoscript sources out of the backend project, changing nothing else", () => {
    expect(backend.exclude).toEqual([
      "node_modules",
      "dist",
      "src/ui",
      "src/shared",
      "src/psychoscript",
    ]);
    expect(backend.include).toEqual(["src/**/*"]);
    // The backend uses no TUI-specific JSX runtime and keeps the Node types.
    expect(backend.compilerOptions?.jsxImportSource).toBeUndefined();
    expect(backend.compilerOptions?.types).toEqual(["node"]);
    // Strict, like the browser and shared projects. The Psychoscript project
    // sets its own flags and is asserted on what it compiles, not on this one.
    expect(backend.compilerOptions?.strict).toBe(true);
  });

  it("type-checks the browser UI against DOM types and the Solid JSX runtime only", () => {
    expect(browser.include).toEqual(["src/ui/**/*", "src/contracts/**/*"]);
    expect(browser.compilerOptions?.jsxImportSource).toBe("solid-js");
    expect(browser.compilerOptions?.jsx).toBe("preserve");
    expect(browser.compilerOptions?.lib).toEqual(["ES2022", "DOM", "DOM.Iterable"]);
    expect(browser.compilerOptions?.types).toEqual([]);
    expect(browser.compilerOptions?.noEmit).toBe(true);
    expect(browser.compilerOptions?.skipLibCheck).toBe(true);
    expect(browser.compilerOptions?.strict).toBe(true);
  });

  it("type-checks the framework-free shared GUI logic against the Node and DOM types its imports need", () => {
    expect(shared.include).toEqual([
      "src/shared/**/*",
      "src/bun-sqlite.d.ts",
      "src/node-sqlite.d.ts",
    ]);
    expect(shared.compilerOptions?.jsxImportSource).toBeUndefined();
    expect(shared.compilerOptions?.lib).toEqual(["ES2022", "DOM", "DOM.Iterable"]);
    expect(shared.compilerOptions?.types).toEqual(["node"]);
    expect(shared.compilerOptions?.noEmit).toBe(true);
    expect(shared.compilerOptions?.strict).toBe(true);
  });

  it("type-checks the Psychoscript entry against the host contract's ambient declarations", () => {
    expect(psychoscript.include).toEqual(["src/psychoscript/**/*.ts"]);
    expect(psychoscript.files).toEqual([
      "./node_modules/@opencode/plugin/gui-experimental/opencode.d.ts",
    ]);
    expect(psychoscript.compilerOptions?.lib).toEqual(["ES2022"]);
    expect(psychoscript.compilerOptions?.types).toEqual([]);
    expect(psychoscript.compilerOptions?.noEmit).toBe(true);

    // What the project has to do, rather than a compiler flag it happens to set:
    // the entry the build names exists, every source it reaches is inside the
    // project's own include, and the one declaration file it loads is the host's
    // contract. `strict` is left unasserted in both directions — the flag is a
    // decision for whoever owns the project, and a test that pinned it off would
    // fail the day the project was made strict.
    for (const file of PSYCHOSCRIPT_SOURCES) {
      expect(existsSync(path.join(repoRoot, file))).toBe(true);
      expect((psychoscript.include ?? []).some((pattern) => covers(pattern, file))).toBe(true);
    }
    for (const file of psychoscript.files ?? []) {
      expect(existsSync(path.join(repoRoot, file))).toBe(true);
    }
  });
});
