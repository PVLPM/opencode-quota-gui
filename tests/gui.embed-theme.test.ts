import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildEmbedTheme, splitLibraryTheme } from "../scripts/build-embed-theme.mjs";

/**
 * The embed's fallback theme.
 *
 * `@opencode/ui` selects its OC-2 fallback palette with a `prefers-color-scheme`
 * media query, which inside an embed follows the OS rather than OpenCode. The
 * generated sheet re-answers the same declarations under the
 * `[data-color-scheme]` attribute the window half sets from `Theme.IsDark()`,
 * so what is pinned here is that the rewrite is faithful - every base
 * declaration in both schemes, the dark overrides only in dark - and that no
 * OS-based selection survives it.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("the embed's fallback theme", () => {
  it("puts both schemes under the attribute the window sets", () => {
    const css = buildEmbedTheme(repoRoot);

    expect(css).toContain(':root[data-color-scheme="light"] {');
    expect(css).toContain(':root[data-color-scheme="dark"] {');
    // In the library's own layer, so it replaces that layer's OS-based block
    // rather than outranking every component style.
    expect(css).toContain("@layer theme {");
    expect(css).not.toContain("prefers-color-scheme");
  });

  it("keeps the light palette in light and overlays the dark one in dark", () => {
    const css = buildEmbedTheme(repoRoot);
    const light = css.slice(
      css.indexOf(':root[data-color-scheme="light"]'),
      css.indexOf(':root[data-color-scheme="dark"]'),
    );
    const dark = css.slice(css.indexOf(':root[data-color-scheme="dark"]'));

    // The base block's own value: the light scheme keeps it, dark overrides it.
    expect(light).toContain("--background-base: #f8f8f8;");
    expect(dark).toContain("--background-base: #101010;");
    // A declaration the dark media block never touched is in both blocks.
    expect(light).toContain("--font-size-base: 14px;");
    expect(dark).toContain("--font-size-base: 14px;");
    // `color-scheme` follows the attribute too: last declaration wins.
    expect(light).toContain("color-scheme: light;");
    expect(dark.indexOf("color-scheme: dark;")).toBeGreaterThan(
      dark.indexOf("color-scheme: light;"),
    );
  });

  it("reads the base and dark declarations out of the library file", () => {
    const { base, dark } = splitLibraryTheme(
      ":root {\n  --a: 1;\n  @media (prefers-color-scheme: dark) {\n    --a: 2;\n  }\n}\n",
    );

    expect(base.trim()).toBe("--a: 1;");
    expect(dark).toBe("--a: 2;");
  });
});
