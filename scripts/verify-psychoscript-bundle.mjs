import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Verifies the built Psychoscript GUI folder.
 *
 * Run after `pnpm run build`. OpenCode Desktop loads the folder itself rather
 * than through a bundler or Node's module loader, so the artifact has a contract
 * the server bundle does not: a manifest the host parses and keys by its id, one
 * CommonJS entry whose requires are the modules the host provides, no builtin or
 * runtime feature the VM lacks, and a size the host caps. The checks below read
 * the real `dist` output and fail loudly, one message per broken rule.
 *
 * The entry has to be a real program, not merely a file that parses: it clears a
 * size floor, it requires the host's own plugin library, and it assigns
 * `module.exports` something other than an empty value. A build that emitted a
 * truncated or stubbed entry loads as a plugin the host can never call, so each
 * of those is a rule of its own.
 *
 * The entry is scanned as code, not as text: string bodies, template bodies,
 * comments and regex-literal bodies are blanked before the forbidden snippets
 * are looked for, because a provider label or an error message may legitimately
 * contain "Intl" while the VM never evaluates it. The same scan validates every
 * `require(`: the host's VM resolves only a quoted module name, so an indirect
 * `require(variable)` is a broken artifact even though no module name appears in
 * the text.
 *
 * The folder's `icons/` shadows the host's own icon catalog by file name, so a
 * mark named after an icon the window draws would replace that icon everywhere
 * this plugin asks for it. Both name sets are read from the tree: the files the
 * folder ships, and the names the window's own sources pass to `ui.icon` or an
 * `icon:` property. A provider's logo key is passed as a variable and is meant
 * to be one of the shipped marks, so it is not read as an app icon.
 *
 * `package.json`'s `./gui-experimental` export has to resolve to exactly this
 * folder's `plugin.toml`: the host classifies the resolved file, so any other
 * `plugin.toml` — or a `.js`/`.cjs` target — silently loads the wrong thing.
 *
 * `node scripts/verify-psychoscript-bundle.mjs [folder] [package.json]` verifies
 * another tree instead of this one: the folder defaults to `dist/gui-psychoscript`
 * under the manifest's own root, and the manifest defaults to this repository's
 * `package.json`. `tests/psychoscript.bundle-gate.test.ts` builds one bad
 * artifact per rule in a temporary folder and passes it here, which is what keeps
 * a rule below from rotting into a check no test exercises.
 */

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const OUT_DIR = "dist/gui-psychoscript";
const MANIFEST_FILE = "plugin.toml";
const ENTRY_FILE = "init.js";
const EXPECTED_CONTRACT = "1.21";
const REQUIRED_MANIFEST_KEYS = ["id", "name", "version", "contract", "capabilities"];
/** The host's own manifest schema, whose `properties` are the only keys it allows. */
const HOST_SCHEMA_FILE = path.join(
  "node_modules",
  "@opencode",
  "plugin",
  "gui-experimental",
  "plugin.schema.json",
);
/**
 * The only modules the host's VM provides to a window entry. Anything else is
 * either a bundling mistake or a Node builtin the VM cannot resolve.
 */
const ALLOWED_REQUIRES = ["@opencode/plugin", "@opencode/ui", "@rune/signal"];
/** The module the entry cannot register a window without. */
const PLUGIN_MODULE = "@opencode/plugin";
/** The size floor a real entry clears; a smaller one is truncated or a stub. */
const MIN_ENTRY_BYTES = 1024;
/** The assignment the host's CommonJS loader reads. */
const EXPORT_ASSIGNMENT = /\bmodule\s*\.\s*exports\s*=/u;
/** An assignment that resolves to nothing: an empty object or no value at all. */
const EMPTY_EXPORT_ASSIGNMENT =
  /\bmodule\s*\.\s*exports\s*=\s*(?:\{\s*\}|undefined|null)\s*(?:[;,]|$)/mu;
/**
 * Features this plugin's window VM does not have. `Intl`, `Reflect`, `Symbol`
 * and `globalThis` are absent, the VM proxies every host object, so
 * `Proxy(`/`Reflect.` would be a second, incompatible layer, and `eval(`/
 * `Function(` would re-enter the host with code the scan never saw. Each is
 * matched against the entry's code only — the bundle is free to print or carry
 * those names as data — and `Intl`/`Reflect` are matched as bare words so an
 * indirection (`var k = Intl`) is caught as well as a use.
 *
 * Locale formatting is absent for the same reason and is now a rule of its own.
 * A locale-aware call *is* an `Intl` formatter at runtime, so the window dies on
 * the first date or count it formats rather than on a missing name, and the
 * three names below are the three shapes that reach one: the accessor
 * (`toLocale`, covering `toLocaleString`, `toLocaleDateString` and their
 * siblings), the formatter taken off the global (`Intl.`), and a formatter built
 * or passed by name (`DateTimeFormat`). The last two overlap the bare `Intl`
 * rule above on purpose: a build that reaches for either should say which shape
 * it reached for, not only that the global is missing.
 */
const FORBIDDEN_ENTRY_PATTERNS = [
  { name: "Intl", pattern: /\bIntl\b/u },
  { name: "Intl.", pattern: /\bIntl\s*\./u },
  { name: "toLocale", pattern: /\btoLocale\w*/u },
  { name: "DateTimeFormat", pattern: /\bDateTimeFormat\b/u },
  { name: "Reflect", pattern: /\bReflect\b/u },
  { name: "Symbol(", pattern: /\bSymbol\s*\(/u },
  { name: "globalThis", pattern: /\bglobalThis\b/u },
  { name: "Proxy(", pattern: /\bProxy\s*\(/u },
  { name: "eval(", pattern: /\beval\s*\(/u },
  { name: "Function(", pattern: /\bFunction\s*\(/u },
];
/** A private class member, which the VM's parser does not know. */
const PRIVATE_MEMBER = /#[A-Za-z_$]/u;
/** The Node prefix a window entry can never resolve, so `node:` needs its own message. */
const NODE_BUILTIN_PREFIX = "node:";
/** The host's published caps for one plugin folder. */
const MAX_FILES = 512;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

// --- the tree under verification --------------------------------------------
const targetArgument = process.argv[2];
const manifestArgument = process.argv[3];
const packageJsonPath =
  manifestArgument === undefined
    ? path.join(repoRoot, "package.json")
    : path.resolve(manifestArgument);
const packageRoot = path.dirname(packageJsonPath);
const outDir =
  targetArgument === undefined ? path.join(packageRoot, OUT_DIR) : path.resolve(targetArgument);
const folder = relativeLabel(outDir, packageRoot);
const manifestFile = `${folder}/${MANIFEST_FILE}`;
const entryFile = `${folder}/${ENTRY_FILE}`;

const problems = [];

/** The folder as a message names it: package-relative when it sits inside it. */
function relativeLabel(directory, root) {
  const relative = path.relative(root, directory).split(path.sep).join("/");
  return relative === "" ? "." : relative;
}

function readPackageJson() {
  try {
    return JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch (error) {
    console.error(
      `Run "pnpm run build" first: ${packageJsonPath} is unreadable (${error.message}).`,
    );
    process.exit(1);
  }
}

/**
 * The keys the host's own schema allows. `additionalProperties: false` there
 * means an unknown key is a manifest the host rejects, so the set is read from
 * the schema rather than restated here: a contract bump that adds a key must not
 * make this gate wrong.
 */
function readHostSchemaKeys() {
  const schemaPath = path.join(repoRoot, HOST_SCHEMA_FILE);
  try {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    return new Set(Object.keys(schema.properties ?? {}));
  } catch (error) {
    console.error(`Run "pnpm install" first: ${schemaPath} is unreadable (${error.message}).`);
    process.exit(1);
  }
}

/**
 * The manifest is a flat TOML document: string keys and arrays of strings. This
 * parser accepts exactly that and rejects anything else, so a manifest the host
 * would read differently cannot pass.
 */
function parseManifest(text) {
  const manifest = {};
  const lines = text.split(/\r?\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/u.exec(line);
    if (match === null) {
      throw new Error(`line ${index + 1} is not key = value: ${line}`);
    }
    const [, key, rawValue] = match;
    if (Object.hasOwn(manifest, key)) {
      throw new Error(`line ${index + 1} repeats ${key}`);
    }
    manifest[key] = parseManifestValue(rawValue, index + 1);
  }
  return manifest;
}

function parseManifestValue(rawValue, lineNumber) {
  const text = rawValue.trim();
  if (text.startsWith("[")) {
    if (!text.endsWith("]")) throw new Error(`line ${lineNumber} has an unclosed array`);
    const body = text.slice(1, -1).trim();
    if (body === "") return [];
    return body.split(",").map((entry) => {
      const value = entry.trim();
      if (!value.startsWith('"') || !value.endsWith('"')) {
        throw new Error(`line ${lineNumber} has a non-string array entry: ${value}`);
      }
      return value.slice(1, -1);
    });
  }
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) {
    throw new Error(`line ${lineNumber} is not a string value: ${text}`);
  }
  return text.slice(1, -1);
}

/** The index just past the string that opens at `start`, or the text's end. */
function stringEnd(text, start, quote) {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text[index] === quote) return index + 1;
    index += 1;
  }
  return text.length;
}

/**
 * The characters a `/` can follow and still open a regex literal: an expression
 * cannot end with any of them, so the slash starts an operand rather than a
 * division.
 */
const REGEX_PRECEDERS = new Set(["=", "(", ",", ":", "[", "!", "&", "|", "?", "{", ";"]);

/**
 * The index just past the regex literal that opens at `start`, or -1 when the
 * slash does not open one after all.
 *
 * A class body is skipped as a unit, because `[/]` is a slash a literal may
 * contain, and an escape pair is skipped as one character. A literal cannot run
 * past a newline, so reaching one means this was a division and the caller
 * leaves the slash alone.
 */
function regexEnd(text, start) {
  let index = start + 1;
  let inClass = false;
  while (index < text.length) {
    const character = text[index];
    if (character === "\n") return -1;
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "[") {
      inClass = true;
      index += 1;
      continue;
    }
    if (character === "]") {
      inClass = false;
      index += 1;
      continue;
    }
    if (character === "/" && !inClass) {
      index += 1;
      while (index < text.length && /[a-z]/iu.test(text[index])) index += 1;
      return index;
    }
    index += 1;
  }
  return -1;
}

function isIdentifierCharacter(character) {
  return character !== undefined && /[\w$]/u.test(character);
}

const REQUIRE_TOKEN = "require";

/**
 * The entry split into what the VM executes and what it only carries.
 *
 * `code` keeps every position — a blanked token becomes a space — so a `require(`
 * that survives belongs to code, and a module name can still be read back from
 * the original text at the same index. `requires` records each `require(…)` call
 * the code makes: a quoted module name is one the VM can resolve, anything else
 * (`require(variable)`, `require(name + ".js")`) is recorded as non-literal.
 *
 * A template literal is data too, except its `${…}` holes, which are code and
 * are scanned as such: a require cannot hide in interpolation. A regex literal
 * is data as well, and it is the one place a quote is not a delimiter — `/["']/`
 * would otherwise blank the code after it — so the scan reads a literal whole and
 * blanks its body.
 */
function scanEntry(text) {
  const code = [...text];
  const calls = [];
  /**
   * The last significant code character, the identifier being read, and the one
   * that just ended. A regex can follow `return` as well as an operator, and that
   * is a token, not a character, so the scanner has to keep the word.
   */
  let previous;
  let identifier = "";
  let endedIdentifier = "";

  const endIdentifier = () => {
    if (identifier === "") return;
    endedIdentifier = identifier;
    identifier = "";
  };

  const blank = (from, to) => {
    for (let at = from; at < to && at < code.length; at += 1) {
      if (code[at] !== "\n") code[at] = " ";
    }
  };

  /** Records the `require(` that starts at `start` when it is a call. */
  const readRequire = (start) => {
    // Whitespace between the name and the parenthesis is still a call, and a
    // spaced `require ("node:fs")` must not slip past the allowlist.
    const open = /^\s*\(\s*/u.exec(text.slice(start + REQUIRE_TOKEN.length));
    if (open === null) return; // `typeof require` is not a call
    const argumentStart = start + REQUIRE_TOKEN.length + open[0].length;
    const quote = text[argumentStart];
    const close = quote === '"' || quote === "'" ? text.indexOf(quote, argumentStart + 1) : -1;
    const name = close === -1 ? "" : text.slice(argumentStart + 1, close);
    const literal = close !== -1 && !name.includes("\\") && /^\s*\)/u.test(text.slice(close + 1));
    calls.push(literal ? { module: name, literal: true } : { module: null, literal: false });
  };

  /**
   * Scans code from `from`. Inside a template hole it stops at the brace that
   * closes it, so the hole is scanned as code and the rest of the template
   * stays data.
   */
  const scan = (from, stopAtBrace) => {
    let at = from;
    while (at < text.length) {
      const character = text[at];
      if (stopAtBrace && character === "}") {
        previous = "}";
        identifier = "";
        endedIdentifier = "";
        return at + 1;
      }
      if (stopAtBrace && character === "{") {
        previous = "{";
        identifier = "";
        endedIdentifier = "";
        at = scan(at + 1, true);
        continue;
      }
      if (character === "/" && text[at + 1] === "/") {
        const newline = text.indexOf("\n", at);
        const stop = newline === -1 ? text.length : newline;
        blank(at, stop);
        at = stop;
        continue;
      }
      if (character === "/" && text[at + 1] === "*") {
        const close = text.indexOf("*/", at + 2);
        const stop = close === -1 ? text.length : close + 2;
        blank(at, stop);
        at = stop;
        continue;
      }
      if (character === "/" && (REGEX_PRECEDERS.has(previous) || endedIdentifier === "return")) {
        const stop = regexEnd(text, at);
        if (stop !== -1) {
          blank(at + 1, stop - 1);
          previous = "/";
          identifier = "";
          endedIdentifier = "";
          at = stop;
          continue;
        }
      }
      if (character === '"' || character === "'") {
        const stop = stringEnd(text, at, character);
        blank(at + 1, stop - 1);
        previous = character;
        identifier = "";
        endedIdentifier = "";
        at = stop;
        continue;
      }
      if (character === "`") {
        at += 1;
        while (at < text.length && text[at] !== "`") {
          if (text[at] === "\\") {
            blank(at, at + 2);
            at += 2;
            continue;
          }
          if (text[at] === "$" && text[at + 1] === "{") {
            at = scan(at + 2, true);
            continue;
          }
          blank(at, at + 1);
          at += 1;
        }
        previous = "`";
        identifier = "";
        endedIdentifier = "";
        at += 1;
        continue;
      }
      if (text.startsWith(REQUIRE_TOKEN, at) && !isIdentifierCharacter(text[at - 1])) {
        readRequire(at);
        previous = "e";
        identifier = "";
        endedIdentifier = "";
        at += REQUIRE_TOKEN.length;
        continue;
      }
      if (isIdentifierCharacter(character)) {
        identifier += character;
        previous = character;
        at += 1;
        continue;
      }
      if (/\s/u.test(character)) {
        endIdentifier();
        at += 1;
        continue;
      }
      endIdentifier();
      endedIdentifier = "";
      previous = character;
      at += 1;
    }
    return at;
  };

  scan(0, false);
  return { code: code.join(""), requires: calls };
}

function listFiles(dir, prefix = "") {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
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
 * The icon names the plugin folder ships, by file name.
 *
 * The host resolves a plugin's own icon from this directory, so the file name is
 * the name it shadows.
 */
function shippedIconNames(directory) {
  return listFiles(directory)
    .filter((file) => file.startsWith("icons/") && file.toLowerCase().endsWith(".svg"))
    .map((file) => path.posix.basename(file, path.posix.extname(file)));
}

/**
 * The icon names the window's own code draws.
 *
 * `IconName` is `string` in the host's typings (`opencode.d.ts:349`), so there is
 * no catalog type to check against; the names that matter are the literals the
 * sources pass to `ui.icon(...)` and to an `icon:` property, plus the constants
 * they bind and pass indirectly (`ui.icon(open ? OPEN_GLYPH : CLOSED_GLYPH, …)`).
 */
function appIconNames() {
  const sources = path.join(repoRoot, "src", "psychoscript");
  if (!existsSync(sources)) return [];
  const names = new Set();
  for (const file of listFiles(sources).filter((entry) => entry.endsWith(".ts"))) {
    const text = readFileSync(path.join(sources, file), "utf8");
    const constants = new Map();
    for (const match of text.matchAll(/\b(?:const|let)\s+([A-Za-z0-9_$]+)\s*=\s*"([^"]+)"/gu)) {
      constants.set(match[1], match[2]);
    }
    for (const match of text.matchAll(/(?:\bicon\s*:\s*|ui\.icon\(\s*)"([^"]+)"/gu)) {
      names.add(match[1]);
    }
    for (const match of text.matchAll(/ui\.icon\(\s*([^,]+),/gu)) {
      for (const identifier of match[1].matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/gu)) {
        const value = constants.get(identifier[0]);
        if (value !== undefined) names.add(value);
      }
    }
  }
  return [...names].sort();
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

const packageJson = readPackageJson();
// Every check below reads the same folder, and one broken rule must not hide
// another: each block guards only on the input it needs, never on `problems`.
const outDirExists = statSync(outDir, { throwIfNoEntry: false })?.isDirectory() === true;
if (!outDirExists) {
  problems.push(`${folder} does not exist; run "pnpm run build" first`);
}
const files = outDirExists ? listFiles(outDir) : [];

// --- the manifest -----------------------------------------------------------
let manifest;
if (outDirExists) {
  const manifestPath = path.join(outDir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    problems.push(`${manifestFile} is missing`);
  } else {
    try {
      manifest = parseManifest(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      problems.push(`${manifestFile} does not parse: ${error.message}`);
    }
  }
}

if (manifest !== undefined) {
  const allowedKeys = readHostSchemaKeys();
  const unknown = Object.keys(manifest).filter((key) => !allowedKeys.has(key));
  if (unknown.length > 0) {
    problems.push(
      `${manifestFile} declares ${unknown.join(", ")}, which the host schema does not allow; it declares additionalProperties: false and allows ${[...allowedKeys].join(", ")}`,
    );
  }
  if (manifest.version !== packageJson.version) {
    problems.push(
      `${manifestFile} version is ${String(manifest.version)}, but package.json is ${String(packageJson.version)}`,
    );
  }
  // The host keys the plugin by its manifest id, so an id the package does not
  // share installs the plugin under a name the server side never answers to.
  if (manifest.id !== packageJson.name) {
    problems.push(
      `${manifestFile} id is ${String(manifest.id)}, but the package is ${String(packageJson.name)}; the host keys the plugin by that id`,
    );
  }
  // The schema's own default is `init.js`, which is the file the build writes; a
  // manifest that names another one asks the host for a file that is not there.
  if (manifest.entry !== undefined && manifest.entry !== ENTRY_FILE) {
    problems.push(
      `${manifestFile} names entry ${String(manifest.entry)}, but the build writes ${ENTRY_FILE} and the schema's default is ${ENTRY_FILE}`,
    );
  }
  for (const key of REQUIRED_MANIFEST_KEYS) {
    const value = manifest[key];
    const present = Array.isArray(value)
      ? value.length > 0
      : typeof value === "string" && value !== "";
    if (!present) problems.push(`${manifestFile} has no ${key}`);
  }
  if (manifest.contract !== EXPECTED_CONTRACT) {
    problems.push(
      `${manifestFile} contract is ${String(manifest.contract)}, expected ${EXPECTED_CONTRACT}`,
    );
  }
}

// --- the entry --------------------------------------------------------------
let entryText;
let requires = [];
if (outDirExists) {
  const scripts = files.filter((file) => {
    const extension = path.extname(file);
    return extension === ".js" || extension === ".cjs";
  });
  if (!files.includes(ENTRY_FILE)) {
    problems.push(`${entryFile} is missing`);
  } else if (scripts.length !== 1 || scripts[0] !== ENTRY_FILE) {
    problems.push(
      `${folder} must hold one CommonJS entry named ${ENTRY_FILE}; it holds ${scripts.length} script files (${scripts.join(", ")})`,
    );
  } else {
    entryText = readFileSync(path.join(outDir, ENTRY_FILE), "utf8");
    const entry = scanEntry(entryText);
    requires = [
      ...new Set(entry.requires.filter((call) => call.literal).map((call) => call.module)),
    ].sort();
    // A file that parses is not an entry: the host calls what the build wrote,
    // and a truncated or stubbed one registers nothing it can ever call.
    const bytes = Buffer.byteLength(entryText, "utf8");
    if (bytes <= MIN_ENTRY_BYTES) {
      problems.push(
        `${entryFile} is ${formatBytes(bytes)}; a real entry is more than ${MIN_ENTRY_BYTES} bytes of code, so this one is truncated or a stub`,
      );
    }
    if (!requires.includes(PLUGIN_MODULE)) {
      problems.push(
        `${entryFile} never requires ${PLUGIN_MODULE}, so it cannot register a window with the host`,
      );
    }
    if (!EXPORT_ASSIGNMENT.test(entry.code)) {
      problems.push(
        `${entryFile} never assigns module.exports, so the host's CommonJS loader receives no definition`,
      );
    } else if (EMPTY_EXPORT_ASSIGNMENT.test(entry.code)) {
      problems.push(
        `${entryFile} assigns module.exports no value (an empty object, null or undefined), so the host's loader registers nothing`,
      );
    }
    // The VM resolves a quoted name; an indirect call is a call it cannot make,
    // and naming the module in a variable is how that escapes a name allowlist.
    const indirect = entry.requires.filter((call) => !call.literal).length;
    if (indirect > 0) {
      problems.push(
        `${entryFile} calls require() ${indirect === 1 ? "once" : `${indirect} times`} with something other than a quoted module name; the window VM resolves only literal requires`,
      );
    }
    const unexpected = requires.filter((name) => !ALLOWED_REQUIRES.includes(name));
    if (unexpected.length > 0) {
      problems.push(
        `${entryFile} requires modules the host does not provide: ${unexpected.join(", ")} (allowed: ${ALLOWED_REQUIRES.join(", ")})`,
      );
    }
    const builtins = unexpected.filter((name) => name.startsWith(NODE_BUILTIN_PREFIX));
    if (builtins.length > 0) {
      problems.push(
        `${entryFile} requires the Node builtins ${builtins.join(", ")}; the window VM has no Node builtins`,
      );
    }
    for (const { name, pattern } of FORBIDDEN_ENTRY_PATTERNS) {
      if (pattern.test(entry.code)) {
        problems.push(`${entryFile} contains ${name} in its code, which the window VM lacks`);
      }
    }
    if (PRIVATE_MEMBER.test(entry.code)) {
      problems.push(
        `${entryFile} uses a private class member (#name) in its code, which the window VM lacks`,
      );
    }
  }

  // --- the folder the host reads -------------------------------------------
  const sized = files.map((file) => ({ file, bytes: statSync(path.join(outDir, file)).size }));
  if (files.length > MAX_FILES) {
    problems.push(`${folder} holds ${files.length} files; the host cap is ${MAX_FILES}`);
  }
  const oversized = sized.filter((entry) => entry.bytes > MAX_FILE_BYTES);
  for (const entry of oversized) {
    problems.push(
      `${folder}/${entry.file} is ${formatBytes(entry.bytes)}; the host cap is ${formatBytes(MAX_FILE_BYTES)} per file`,
    );
  }
  const totalBytes = sized.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes > MAX_TOTAL_BYTES) {
    problems.push(
      `${folder} holds ${formatBytes(totalBytes)}; the host cap is ${formatBytes(MAX_TOTAL_BYTES)}`,
    );
  }

  // --- the icons that would shadow the host's catalog ------------------------
  // A plugin's own icon wins over the host's by file name, so a provider mark
  // named after an app icon draws that mark wherever the window asks for the
  // icon. The app names are read from the shipped sources rather than kept
  // here, so an icon a view starts drawing joins the rule by itself.
  const appIcons = new Set(appIconNames());
  const shippedIcons = shippedIconNames(outDir);
  for (const name of shippedIcons) {
    if (!appIcons.has(name)) continue;
    problems.push(
      `${folder}/icons/${name}.svg shadows the "${name}" icon the window draws, and a plugin icon overrides the host's catalog, so every ui.icon("${name}") would render the mark`,
    );
  }
}

// --- the package export -----------------------------------------------------
// The host classifies the resolved file, so the export has to name this
// package's own manifest: any other `plugin.toml` on disk loads another plugin.
const EXPECTED_EXPORT = `${OUT_DIR}/${MANIFEST_FILE}`;
const exportTarget = packageJson.exports?.["./gui-experimental"];
const exportPath = typeof exportTarget === "string" ? exportTarget : exportTarget?.default;
if (typeof exportPath !== "string") {
  problems.push('package.json exports["./gui-experimental"] is missing');
} else {
  const resolved = path.posix.normalize(exportPath.replace(/^\.\//u, ""));
  if (resolved !== EXPECTED_EXPORT) {
    problems.push(
      `package.json exports["./gui-experimental"] resolves to ${resolved}; it must resolve to ${EXPECTED_EXPORT}, this package's own manifest`,
    );
  } else if (!existsSync(path.join(packageRoot, resolved))) {
    problems.push(
      `package.json exports["./gui-experimental"] resolves to ${resolved}, which is not built`,
    );
  }
}

if (problems.length > 0) {
  console.error("The Psychoscript bundle does not satisfy the host contract:");
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}

const bytes = files.reduce((sum, file) => sum + statSync(path.join(outDir, file)).size, 0);
/**
 * The entry's own size, printed on every run.
 *
 * It is the number that moves when a dependency is pulled into the window half —
 * a locale table, a chart library, a second copy of a catalog — and the folder
 * total hides it behind the icons. A jump from one `pnpm verify` to the next is
 * meant to be visible in the log, not only in a failing host cap.
 */
const entryBytes = statSync(path.join(outDir, ENTRY_FILE)).size;
console.log(
  `Psychoscript bundle verified: ${folder} (${files.length} files, ${formatBytes(bytes)}); ${ENTRY_FILE} is ${formatBytes(entryBytes)}; ${MANIFEST_FILE} declares ${String(manifest.id)} v${String(manifest.version)} contract ${String(manifest.contract)} with capabilities ${(manifest.capabilities ?? []).join(", ")}.`,
);
console.log(
  `${ENTRY_FILE} is one CommonJS entry requiring ${requires.length === 0 ? "nothing" : requires.join(", ")}; every require is a quoted module name the host provides, its code has no ${FORBIDDEN_ENTRY_PATTERNS.map(({ name }) => name).join(", ")} and no private class member, and the folder is inside the host caps (${MAX_FILES} files, ${formatBytes(MAX_FILE_BYTES)} per file, ${formatBytes(MAX_TOTAL_BYTES)} total).`,
);
console.log(
  `Export: package.json "./gui-experimental" resolves to ${EXPECTED_EXPORT}, this package's own manifest, which is what the host classifies as a Psychoscript GUI.`,
);
console.log(
  `Icons: none of the ${shippedIconNames(outDir).length} shipped marks shares a name with an icon the window draws, so the folder shadows none of the host's catalog.`,
);
