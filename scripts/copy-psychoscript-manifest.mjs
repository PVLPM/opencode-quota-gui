import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Ships the Psychoscript manifest beside the built entry.
 *
 * The folder's version is the package's version, so it is written here instead
 * of being kept in two places: the manifest the host reads can never drift from
 * package.json.
 */
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const source = path.join(repoRoot, "src", "psychoscript", "plugin.toml");
const target = path.join(repoRoot, "dist", "gui-psychoscript", "plugin.toml");
const VERSION_LINE = /^version\s*=\s*"[^"]*"$/m;

const { version } = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
const manifest = await readFile(source, "utf8");
if (!VERSION_LINE.test(manifest)) {
  throw new Error("src/psychoscript/plugin.toml must declare its version");
}

await mkdir(path.dirname(target), { recursive: true });
await writeFile(target, manifest.replace(VERSION_LINE, `version = "${version}"`));
console.log(`Psychoscript manifest: dist/gui-psychoscript/plugin.toml (version ${version})`);
