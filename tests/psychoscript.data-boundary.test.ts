import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The boundary the Psychoscript data layer has to stay inside.
 *
 * The host runs the window half in its own VM with ES2022 and the ambient
 * contract — no DOM, no Node, no `Store` service, and none of `Intl`, `Proxy`,
 * `Reflect` or `globalThis`. The type project (`tsconfig.psychoscript.json`)
 * keeps the layer's *types* inside that world; this test keeps its *runtime*
 * graph inside it too, by walking the modules `data/index.ts` reaches.
 *
 * Two graphs matter. Every import edge has to be relative and has to stay out of
 * the server, the browser layer and the Node-side library. Only value edges are
 * loaded, though, so a module reached through `import type` (and a built-in only
 * it uses) never reaches the VM; the global-name check therefore follows value
 * edges alone.
 *
 * The walk starts at `index.ts` rather than a file list, so a module imported
 * later is covered without editing this test. `init.ts` is deliberately outside
 * it: the window entry needs `require()` and the host's own module table, and it
 * is the one file allowed to reach for them.
 *
 * The RPC definition module is outside it for the same reason as the library: it
 * reaches the Node-side library by value, so the data layer reads the one
 * payload shape it needs with its own narrow check rather than importing a
 * guard from there.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = "src/psychoscript/data/index.ts";

interface SourceImports {
  /** Every import and re-export specifier, type-only ones included. */
  readonly all: string[];
  /** The specifiers the bundler keeps: the VM actually loads these. */
  readonly value: string[];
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

/** `src/x/y.js` → the `.ts` source beside it, when it exists. */
function resolveSource(fromFile: string, specifier: string): string | undefined {
  const candidate = path.posix.normalize(
    path.posix.join(path.posix.dirname(fromFile), specifier.replace(/\.js$/u, ".ts")),
  );
  return existsSync(path.join(repoRoot, candidate)) ? candidate : undefined;
}

interface ModuleFile {
  readonly file: string;
  readonly imports: SourceImports;
  readonly source: string;
}

function moduleGraph(entry: string, edges: (imports: SourceImports) => string[]): ModuleFile[] {
  const seen = new Map<string, ModuleFile>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined || seen.has(file)) continue;
    const source = readFileSync(path.join(repoRoot, file), "utf8");
    const imports = sourceImports(source);
    seen.set(file, { file, imports, source });
    for (const specifier of edges(imports)) {
      if (!specifier.startsWith(".")) continue;
      const resolved = resolveSource(file, specifier);
      if (resolved !== undefined) queue.push(resolved);
    }
  }
  return [...seen.values()];
}

const loaded = moduleGraph(ENTRY, (imports) => imports.value);
const everyImport = moduleGraph(ENTRY, (imports) => imports.all);

describe("the Psychoscript data layer boundary", () => {
  it("reaches the modules it is built from", () => {
    const files = everyImport.map((entry) => entry.file).sort();
    // A resolver that silently walked nothing would otherwise pass every check
    // below.
    expect(files).toEqual(
      expect.arrayContaining([
        "src/contracts/cache-observer.ts",
        "src/contracts/dashboard.ts",
        "src/contracts/guards.ts",
        "src/psychoscript/data/events.ts",
        "src/psychoscript/data/index.ts",
        "src/psychoscript/data/lifecycle.ts",
        "src/psychoscript/data/notifications.ts",
        "src/psychoscript/data/rpc.ts",
        "src/psychoscript/data/session.ts",
        "src/psychoscript/data/tokens.ts",
        "src/psychoscript/data/watch.ts",
        // The shared 1.4.0 runtime and everything it reads: the window runs the
        // same cache-observer lifecycle the server-side GUI does.
        "src/psychoscript/data/cache-observer.ts",
        "src/shared/cache-observer-ingestion.ts",
        "src/shared/cache-observer-runtime.ts",
        "src/shared/cache-observer.ts",
        "src/shared/connection-state.ts",
        "src/shared/model-mismatch-notifications.ts",
        "src/shared/notification-id-gate.ts",
        "src/shared/quota-notification-delivery.ts",
        "src/shared/quota-notification-presenter.ts",
      ]),
    );
    expect(everyImport.length).toBeGreaterThanOrEqual(22);
  });

  it("resolves every relative import it makes", () => {
    const unresolved: string[] = [];
    for (const { file, imports } of everyImport) {
      for (const specifier of imports.all) {
        if (!specifier.startsWith(".")) continue;
        if (resolveSource(file, specifier) === undefined) {
          unresolved.push(`${file} → ${specifier}`);
        }
      }
    }
    expect(unresolved).toEqual([]);
  });

  it("imports no package, no Node built-in and no server or browser module", () => {
    const violations: string[] = [];
    for (const { file, imports } of everyImport) {
      for (const specifier of imports.all) {
        if (!specifier.startsWith(".")) {
          violations.push(`${file} → ${specifier} (package or built-in)`);
          continue;
        }
        if (/(^|\/)(lib|gui|ui)\//u.test(specifier)) {
          violations.push(`${file} → ${specifier} (outside the window VM)`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("loads no module that uses a global the VM does not have", () => {
    const forbidden = [
      "globalThis",
      "Intl",
      "Proxy",
      "Reflect",
      "Store",
      "process",
      "require",
      "Buffer",
      "__dirname",
      "__filename",
    ] as const;
    /**
     * No DOM and no browser globals: the host's contract is the only seam. These
     * are matched where code reaches into them, because the dashboard contract
     * itself has fields named `window` — a quota window and a range window — that
     * are not the browser object.
     */
    const domGlobals = ["document", "window", "navigator"] as const;
    const violations: string[] = [];
    for (const { file, source } of loaded) {
      const code = stripComments(source);
      /**
       * A quoted string is not a global: the dashboard's own fixed messages name
       * the words its readers see ("Writes require application/json"), and a
       * message reaching into `require` is a sentence, not a call.
       */
      const withoutStrings = code.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gu, '""');
      for (const name of forbidden) {
        if (new RegExp(`\\b${name}\\b`, "u").test(withoutStrings)) {
          violations.push(`${file} → ${name}`);
        }
      }
      for (const name of domGlobals) {
        if (new RegExp(`\\b${name}\\s*[.[(]`, "u").test(code)) violations.push(`${file} → ${name}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
