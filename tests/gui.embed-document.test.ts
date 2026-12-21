import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The built page the panel embeds, as an artifact.
 *
 * The host is handed one HTML document as a string (`Embeds.CreateAsync({ html
 * })`), so "one document" is a property of the build, not of the caller: the
 * page's own skeleton must not be wrapped around the built page, or the embed
 * carries two doctypes and two `#root` elements. This test reads the artifact
 * the build writes and the source that holds the marker.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const documentFile = path.join(repoRoot, "dist/ui-embed/dashboard.html");
const skeletonFile = path.join(repoRoot, "src/psychoscript/embed/document.ts");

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

  it("carries the dashboard's own bundle, not just a frame", () => {
    const document = builtDocument();
    // The embed entry imports the bridge, whose listener name is in the bundle.
    expect(document).toContain("opencode:message");
    expect(document).toContain("<style>");
    // Provider marks travel as data URIs: an embed has no `/assets` to fetch.
    expect(document).toContain("data:image/svg+xml;base64,");
    expect(document).toContain("/assets/providers/generic.svg");
    // KaTeX's stylesheet and fonts are omitted: the dashboard draws no math.
    expect(document.toLowerCase()).not.toContain("katex");
    expect(document).not.toMatch(/\/assets\/[A-Za-z0-9_-]+\.(?:woff2?|ttf)/u);
  });

  it("keeps the plugin's skeleton free of a second document", () => {
    // `document.ts` is what the build replaces wholesale, so a tag in it would
    // be a second document around the page it inlines.
    const skeleton = readFileSync(skeletonFile, "utf8");
    expect(skeleton.toLowerCase()).not.toContain("<!doctype");
    expect(skeleton).not.toContain("<html");
    expect(skeleton).not.toContain('id="root"');
    expect(skeleton).toContain("<!--quota-embed-assets-->");
  });
});
