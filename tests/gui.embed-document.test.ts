import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOST_MAX_INLINE_HTML_BYTES } from "../scripts/build-embed-html.mjs";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";
import { documentProtocol } from "../src/contracts/embed-document.js";
import { documentBuild, readEmbedDocument } from "../src/gui/embed-document.js";

/**
 * The built page the panel embeds, as an artifact.
 *
 * The host is handed one HTML document as a string (`Embeds.CreateAsync({ html
 * })`), so "one document" is a property of the build, not of the caller: the
 * page's own skeleton must not be wrapped around the built page, or the embed
 * carries two doctypes and two `#root` elements. This test reads the artifact
 * the build writes, and checks it against the host limits the build asserts.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const documentFile = path.join(repoRoot, "dist/ui-embed/dashboard.html");
const logoDir = path.join(repoRoot, "src/ui/assets/provider-logos");

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function builtDocument(): string {
  if (!existsSync(documentFile)) {
    throw new Error(
      'Run "pnpm run build" first: dist/ui-embed/dashboard.html does not exist. The artifact test reads real build output.',
    );
  }
  return readFileSync(documentFile, "utf8");
}

describe("the embedded page", () => {
  it("is exactly one document", () => {
    const document = builtDocument();

    expect(count(document.toLowerCase(), "<!doctype")).toBe(1);
    expect(count(document, 'id="root"')).toBe(1);
    expect(count(document.toLowerCase(), "<html")).toBe(1);
    expect(count(document.toLowerCase(), "<body")).toBe(1);
    // One bootstrap script, inlined: the page has no origin to load one from.
    expect(count(document, '<script type="module">')).toBe(1);
    expect(document).not.toContain('rel="stylesheet"');
    expect(document).not.toContain('<script type="module" src=');
  });

  it("stays under the host's inline HTML cap", () => {
    // The same constant the build asserts against (`embeds/machine.rs:22`).
    expect(Buffer.byteLength(builtDocument(), "utf8")).toBeLessThanOrEqual(
      HOST_MAX_INLINE_HTML_BYTES,
    );
  });

  it("names the build that wrote it", () => {
    const document = builtDocument();
    const meta = /<meta name="opencode-quota-embed-build" content="([^"]+)">/u.exec(document);

    // `version|build`, the two bounded literals `BuildIdentity` carries.
    expect(meta?.[1]).toMatch(/^[^|]+\|[^|]+$/u);
  });

  it("states the bridge protocol the window half checks", () => {
    // The window refuses a document that speaks another protocol before it
    // creates the embed: both halves must read the same number here.
    expect(documentProtocol(builtDocument())).toBe(EMBED_BRIDGE_PROTOCOL);
  });

  it("carries the dashboard's own bundle, not just a frame", () => {
    const document = builtDocument();
    // The embed entry imports the bridge, whose listener name is in the bundle.
    expect(document).toContain("opencode:message");
    expect(document).toContain("<style>");
    // Provider marks travel as data URIs: an embed has no `/assets` to fetch,
    // and every mark the package ships is carried exactly as its file reads.
    const marks = readdirSync(logoDir, { withFileTypes: true }).filter(
      (entry) => entry.isFile() && entry.name.endsWith(".svg"),
    );
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) {
      const bytes = readFileSync(path.join(logoDir, mark.name));
      expect(document).toContain(`data:image/svg+xml;base64,${bytes.toString("base64")}`);
    }
    // KaTeX's stylesheet and fonts are omitted: the dashboard draws no math.
    expect(document.toLowerCase()).not.toContain("katex");
    expect(document).not.toMatch(/\/assets\/[A-Za-z0-9_-]+\.(?:woff2?|ttf)/u);
  });

  it("is served only under the build it names", async () => {
    const document = builtDocument();
    const named = documentBuild(document);
    expect(named).toBeDefined();
    const [version, build] = (named as string).split("|");

    const payload = await readEmbedDocument({ version: version as string, build: build as string });
    expect(payload.document).toBe(document);
    // The identity reported is the one the caller named, not whatever build
    // this test process compiled with: the artifact is checked against itself.
    expect(payload.identity).toEqual({ version, build });

    // A document left behind by another build is refused, never handed on.
    await expect(
      readEmbedDocument({ version: version as string, build: "0000000" }),
    ).rejects.toThrow(/not built by this package/u);
  });

  it("selects the library palette by the app's scheme", () => {
    const document = builtDocument();
    // The generated sheet (`scripts/build-embed-theme.mjs`) is in the document;
    // the minifier may drop the selector's quotes, so both spellings pass.
    expect(document).toMatch(/data-color-scheme=(?:"?light"?)/u);
    expect(document).toMatch(/data-color-scheme=(?:"?dark"?)/u);
  });
});
