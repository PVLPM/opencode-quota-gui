/**
 * The one file the panel embeds, read from this package's own build output.
 *
 * `dist/ui-embed/dashboard.html` is written by `scripts/build-embed-html.mjs`
 * from the embed build of the dashboard (`vite.ui.embed.config.mjs`, run by
 * `scripts/build-identity.mjs`): the page's script and stylesheet inlined, every
 * provider mark travelling as a data URI, and a `<meta>` naming the build that
 * produced it.
 *
 * Nothing here takes a path. The target is a constant resolved from the package
 * root — the same shape the dashboard server uses for its own assets
 * (`src/gui/server.ts:350`) — and it is checked twice against that root, once as
 * written and once after `realpath`, so neither a traversal segment nor a
 * symlink out of the package can name another file (`src/gui/server.ts:401-426`).
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BUILD_IDENTITY, type BuildIdentity } from "../contracts/build-identity.js";
import type { EmbedDocumentPayload } from "../contracts/embed-document.js";

/**
 * The package root, from this module's own location.
 *
 * This module compiles to `dist/gui/embed-document.js`, so two levels up is the
 * installed package — the same root `src/gui/server.ts:350` resolves `dist/ui`
 * from.
 */
const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The one document this plugin embeds, relative to the package root. */
const DOCUMENT_RELATIVE_PATH = "dist/ui-embed/dashboard.html";

/** The `<meta>` the build writes into that document, naming the build. */
const BUILD_META_NAME = "opencode-quota-embed-build";

/**
 * `scripts/build-embed-html.mjs` writes `version|build` into that meta; this
 * half reads it back and refuses a document that does not name the build it is
 * running in, so a page left behind by another build is never handed to the
 * host.
 */
const BUILD_META = new RegExp(`<meta name="${BUILD_META_NAME}" content="([^"]*)"`, "u");

/** The build a built document names, or nothing when it names none. */
export function documentBuild(document: string): string | undefined {
  return BUILD_META.exec(document)?.[1];
}

/** Refuses a path that is not inside `root`, as written or after resolution. */
function inside(root: string, target: string): boolean {
  const within = relative(root, target);
  return !within.startsWith("..") && !isAbsolute(within);
}

/**
 * Reads the built embed document and reports the build it belongs to.
 *
 * A failure is a plain `Error`: the RPC handler maps it onto the dashboard's
 * `internal` code, whose message is fixed, so neither this package's layout nor
 * a filesystem detail reaches the page or the log.
 *
 * `expected` is this build's own identity; it is a parameter only so a test can
 * name the identity the artifact on disk was written with, and it defaults to
 * the compiled one everywhere else.
 */
export async function readEmbedDocument(
  expected: BuildIdentity = BUILD_IDENTITY,
): Promise<EmbedDocumentPayload> {
  let root: string;
  try {
    root = await realpath(resolve(PACKAGE_ROOT));
  } catch {
    throw new Error("This plugin's package root is not readable");
  }
  const target = resolve(root, DOCUMENT_RELATIVE_PATH);
  if (!inside(root, target)) {
    throw new Error("The embedded dashboard is not inside this package");
  }
  let realTarget: string;
  try {
    realTarget = await realpath(target);
  } catch {
    throw new Error("The embedded dashboard was not built into this package");
  }
  if (!inside(root, realTarget)) {
    throw new Error("The embedded dashboard resolves outside this package");
  }
  let isFile = false;
  try {
    isFile = (await stat(realTarget)).isFile();
  } catch {
    // Falls through to the same refusal a non-file gets.
  }
  if (!isFile) {
    throw new Error("The embedded dashboard is not a file");
  }
  const document = await readFile(realTarget, "utf8");
  if (documentBuild(document) !== `${expected.version}|${expected.build}`) {
    throw new Error("The embedded dashboard was not built by this package");
  }
  return { document, identity: BUILD_IDENTITY };
}
