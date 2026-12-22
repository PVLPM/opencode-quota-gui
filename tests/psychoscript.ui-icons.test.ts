/**
 * Every icon name `src/psychoscript/ui/**` asks the host to draw.
 *
 * The host's `Icon` takes a bare string — its `IconName` is `string` — and a
 * name the installed catalog does not have is drawn as the plus glyph without a
 * word of complaint. That is how a whole window shipped with a plus where its
 * range control, its two action buttons, every error row and the composer pill
 * used to draw. Nothing in the build can catch it, so this reads the UI's own
 * sources and checks each icon slot against the catalog the host resolves it
 * with.
 *
 * A slot is `icon: …` or `ui.icon(…)`. Its names come from the expression the
 * slot holds: a literal, a local constant, the branches of a conditional, or
 * the values of the record a tab's icons are read from. A slot whose value is
 * not knowable here — a provider's `logoKey`, which names one of the plugin's
 * own `icons/*.svg` files rather than a catalog entry — is skipped, never
 * guessed at.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { iconNames, isIconName } from "@opencode/ui/icons/catalog";
import { describe, expect, it } from "vitest";

const UI_DIR = fileURLToPath(new URL("../src/psychoscript/ui", import.meta.url));

/** The files a render can name an icon in. */
const SOURCES = readdirSync(UI_DIR)
  .filter((name) => name.endsWith(".ts"))
  .sort();

/**
 * The files known to draw an icon. A scan that stopped resolving one of them
 * would still pass the unknown-name check, because it would have nothing left
 * to name: each of these must yield at least one slot.
 */
const ICON_DRAWING_FILES = [
  "cache-pill.ts",
  "contributions.ts",
  "session-header.ts",
  "settings-page.ts",
];

/** One place a render names an icon, with the names that slot can hold. */
interface IconSlot {
  readonly file: string;
  readonly line: number;
  readonly names: readonly string[];
}

const QUOTES = new Set(['"', "'", "`"]);
const OPENERS = new Set(["(", "[", "{"]);
const CLOSERS = new Set([")", "]", "}"]);

/**
 * The expression that starts at `start`: up to a `;`, a `,` or a line end that
 * sits outside every bracket and every string.
 */
function expressionAt(text: string, start: number): string {
  let depth = 0;
  let quote: string | undefined;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== undefined) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (QUOTES.has(char)) {
      quote = char;
      continue;
    }
    if (OPENERS.has(char)) depth += 1;
    else if (CLOSERS.has(char)) {
      if (depth === 0) return text.slice(start, index);
      depth -= 1;
    } else if (depth === 0 && (char === ";" || char === ",")) return text.slice(start, index);
  }
  return text.slice(start);
}

/** Where a character sits at bracket depth zero, outside every string. */
function topLevelIndex(expression: string, wanted: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index];
    if (quote !== undefined) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (QUOTES.has(char)) quote = char;
    else if (OPENERS.has(char)) depth += 1;
    else if (CLOSERS.has(char)) depth -= 1;
    else if (depth === 0 && char === wanted) return index;
  }
  return -1;
}

/**
 * The names an expression can stand for, read from the declarations the file
 * makes: the literal it is, the values of the record it builds, the branches of
 * a conditional, or — through `Object.freeze` — the same one call deeper.
 *
 * Anything else (a provider's `logoKey`, a member access, a call to a function
 * this file does not write) resolves to nothing, so a slot that is not knowable
 * here is skipped rather than guessed at.
 */
function createResolver(text: string): (expression: string) => string[] {
  const initializers = new Map<string, string>();
  for (const match of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=/gu)) {
    const from = (match.index ?? 0) + match[0].length;
    initializers.set(match[1], expressionAt(text, from));
  }
  const resolved = new Map<string, string[]>();
  const resolving = new Set<string>();

  function names(expression: string): string[] {
    const trimmed = expression.trim();
    const literal = /^"([^"]*)"$/u.exec(trimmed);
    if (literal !== null) return [literal[1]];
    const identifier = /^([A-Za-z_$][\w$]*)$/u.exec(trimmed);
    if (identifier !== null) return namesOfConstant(identifier[1]);
    // A record read by a key: every value it holds is a name it can pass.
    const element = /^([A-Za-z_$][\w$]*)\s*\[/u.exec(trimmed);
    if (element !== null) return namesOfConstant(element[1]);
    const conditional = topLevelIndex(trimmed, "?");
    if (conditional !== -1) {
      const colon = topLevelIndex(trimmed.slice(conditional + 1), ":");
      if (colon === -1) return [];
      return [
        ...names(trimmed.slice(conditional + 1, conditional + 1 + colon)),
        ...names(trimmed.slice(conditional + 1 + colon + 1)),
      ];
    }
    // A call is worth one step: `Object.freeze({ … })` wraps the record itself.
    const call = /^[A-Za-z_$][\w$.]*\s*\(/u.exec(trimmed);
    if (call !== null) return names(trimmed.slice(call[0].length).replace(/\)\s*$/u, ""));
    if (trimmed.startsWith("{")) return objectValues(trimmed);
    return [];
  }

  function objectValues(expression: string): string[] {
    const names_: string[] = [];
    const body = expression.slice(1, -1);
    let cursor = 0;
    for (const match of body.matchAll(/(?:^|[,{])\s*[A-Za-z_$"'][\w$"']*\s*:\s*/gu)) {
      const from = (match.index ?? 0) + match[0].length;
      if (from < cursor) continue;
      const value = expressionAt(body, from);
      cursor = from + value.length;
      names_.push(...names(value));
    }
    return names_;
  }

  function namesOfConstant(name: string): string[] {
    const known = resolved.get(name);
    if (known !== undefined) return known;
    const initializer = initializers.get(name);
    if (initializer === undefined || resolving.has(name)) return [];
    resolving.add(name);
    const names_ = names(initializer);
    resolving.delete(name);
    resolved.set(name, names_);
    return names_;
  }

  // Every declaration is read once up front: a slot names a constant it does
  // not otherwise mention, so resolution cannot wait until one is looked up.
  for (const name of initializers.keys()) namesOfConstant(name);
  return names;
}

/** Every icon slot in one file, with the names each can hold. */
function slotsOf(file: string, text: string): IconSlot[] {
  const names = createResolver(text);
  const slots: IconSlot[] = [];
  const lineAt = (index: number) => text.slice(0, index).split("\n").length;
  const record = (index: number, found: string[]) => {
    if (found.length > 0) slots.push({ file, line: lineAt(index), names: found });
  };
  // `icon: …` — a settings page, a panel, a button, a pill, a segmented item.
  for (const match of text.matchAll(/\bicon:\s*/gu)) {
    const from = (match.index ?? 0) + match[0].length;
    record(match.index ?? 0, names(expressionAt(text, from)));
  }
  // `ui.icon(name, …)` — the node that draws one.
  for (const match of text.matchAll(/\bui\.icon\(\s*/gu)) {
    const from = (match.index ?? 0) + match[0].length;
    record(match.index ?? 0, names(expressionAt(text, from)));
  }
  return slots;
}

describe("the icons the Psychoscript UI draws", () => {
  it("names only icons the installed catalog has", () => {
    // The catalog was read, not guessed at: these are the names it exports.
    expect(iconNames().length).toBeGreaterThan(100);

    const slotsByFile = new Map(
      SOURCES.map((file) => [file, slotsOf(file, readFileSync(`${UI_DIR}/${file}`, "utf8"))]),
    );
    // A scan that resolved nothing would pass this test for the wrong reason.
    // Every file that is known to draw an icon has to yield a slot.
    for (const file of ICON_DRAWING_FILES) {
      expect(slotsByFile.get(file)?.length ?? 0, file).toBeGreaterThan(0);
    }

    const slots = [...slotsByFile.values()].flat();

    const unknown = slots.flatMap((slot) =>
      slot.names
        .filter((name) => !isIconName(name))
        .map((name) => `${slot.file}:${slot.line} names "${name}"`),
    );
    expect(unknown).toEqual([]);
  });
});
