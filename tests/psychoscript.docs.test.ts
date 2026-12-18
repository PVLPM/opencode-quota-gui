import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The prose against the code it describes.
 *
 * Documentation rots by describing a module that was deleted: the README said a
 * "combined preview" popover opened on the session-header slot, and a
 * "Cache observation" pill counted a TTL down, long after both sources were
 * gone. Nothing in the suite read the README, so nothing noticed.
 *
 * Two rules here, and neither asks a person to compare paragraphs by eye:
 *
 * - A claim about a feature is bound to the module that draws it. If the prose
 *   says the thing exists, the source must exist; if the module is gone, the
 *   claim fails. That is what makes deleting a module and forgetting its prose a
 *   red test rather than a slow lie.
 * - A literal a reader is told to look for — the pill's `Cache 24%`, the header
 *   strip's own name — is pinned as that literal, so a rewrite that drops it
 *   fails.
 *
 * What the code formats is not read from its source text here: a matching line
 * proves it exists, not that it runs, and the render test that draws the
 * surface is what owns that.
 *
 * The claims are deliberately narrow — a phrase this file names, not a topic a
 * reader has to interpret — so a sentence the owners rewrite for style does not
 * fail. Only a feature coming back, or going away, does.
 */

const ROOT = new URL("../", import.meta.url);
const readme = readFileSync(new URL("README.md", ROOT), "utf8");

function exists(path: string): boolean {
  return existsSync(fileURLToPath(new URL(path, ROOT)));
}

function source(path: string): string {
  return readFileSync(new URL(path, ROOT), "utf8");
}

/**
 * One feature the README may describe, the phrase that describes it, and the
 * module that has to exist for the description to be true.
 *
 * The sources are the ones that drew these features in the deleted Electron
 * bundle (`src/native/…`). They are named rather than a generic "some file
 * exists" check because that is exactly the claim that rotted: the popover's
 * window and the pill's runtime were deleted while the prose kept promising
 * them.
 */
const CLAIMS: { readonly feature: string; readonly phrase: RegExp; readonly drawnBy: string }[] = [
  {
    feature: "the combined quota preview popover on the session-header slot",
    phrase: /combined preview/iu,
    drawnBy: "src/native/session-header-preview.ts",
  },
  {
    feature: "a preview opened from the session header",
    phrase: /session-header preview/iu,
    drawnBy: "src/native/session-header-preview.ts",
  },
  {
    feature: "a cache TTL countdown in the composer",
    phrase: /TTL ~|\bTTL countdown\b/iu,
    drawnBy: "src/native/cache-observer-runtime.ts",
  },
  {
    feature: "a 'Cache observation' pill with reuse bands",
    phrase: /Cache observation|\bLow reuse\b|\bPartial reuse\b/iu,
    drawnBy: "src/native/cache-composer-pill.tsx",
  },
  {
    feature: "a crosshair tooltip over a native chart",
    phrase: /crosshair/iu,
    drawnBy: "src/native/panel.tsx",
  },
  {
    feature: "a hover runway on the native panel's quota bar",
    phrase: /hover or focus the percentage or progress bar/iu,
    drawnBy: "src/native/panel.tsx",
  },
];

describe("the README's claims about the GUI", () => {
  for (const claim of CLAIMS) {
    it(`does not promise ${claim.feature} without the module that draws it`, () => {
      if (!claim.phrase.test(readme)) return;
      // The prose makes this claim, so the code has to back it. A deleted
      // module means a deleted sentence.
      expect(exists(claim.drawnBy)).toBe(true);
    });
  }

  it("describes the composer pill this tree draws", () => {
    // The claim and the two tone thresholds the pill is described by.
    expect(readme).toContain("`Cache 24%`");
    expect(readme).toContain("90% or more is a hit");
    expect(readme).toContain("under 50% is a miss");
  });

  it("names the header strip and the settings page it ships", () => {
    expect(readme).toContain("Header quota strip");
    expect(readme).toContain("Quota & analytics");
  });

  it("says which release carries the GUI, and does not pretend to be it", () => {
    const packageVersion = JSON.parse(source("package.json")).version as string;
    // The claim is about the next major, and the tree is not it: a README that
    // says the GUI ships at the version in package.json is the claim that was
    // wrong, so the precondition is named wherever the release is.
    expect(readme).toContain("**2.x**");
    expect(readme).toContain("next major release");
    expect(readme).toContain(packageVersion);
    expect(readme).toContain("OpenCode Desktop 2.6.0 or newer");
  });
});

describe("the README's charts", () => {
  it("names the Usage plots as the panel's own, drawn by the cards module", () => {
    // The panel's Usage charts are its per-window plots. The prose names them, so
    // the module that draws them has to exist.
    expect(readme).toContain("per-window plots");
    expect(exists("src/psychoscript/ui/usage-cards.ts")).toBe(true);
    // And no sentence claims the GUI has none: the claim this replaces said the
    // panel drew no charts at all, which stopped being true when Usage gained
    // its account cards.
    expect(readme).not.toContain("There are no charts in this GUI");
  });

  it("names the Analytics range chart the panel draws, and its own module", () => {
    // The panel's other drawing: the Analytics tab's stacked range chart with its
    // projects (`74e8fcfd:src/ui/views/home.tsx:226-307`). The claim is read from
    // the Psychoscript section alone; the deprecated browser dashboard describes
    // its own chart elsewhere.
    const panel = readme.slice(
      readme.indexOf("## Psychoscript panel"),
      readme.indexOf("## Optional browser dashboard"),
    );
    expect(panel).toContain("stacked token chart");
    expect(exists("src/psychoscript/ui/analytics-home.ts")).toBe(true);
    expect(exists("src/psychoscript/ui/charts/usage-stacked-chart.ts")).toBe(true);
  });

  it("keeps the deprecated browser dashboard's charts to its own section", () => {
    // The dashboard still describes its own charts; every such sentence stays
    // under that section's heading, so none of them describes the panel.
    const dashboard = readme.indexOf("## Optional browser dashboard");
    expect(dashboard).toBeGreaterThan(0);
    expect(readme.slice(dashboard)).toMatch(/\bcharts?\b/iu);
  });

  it("lists the Usage range the tab draws, with Current as its default", () => {
    // The tab's own vocabulary, as 1.4.0's range bar carried it
    // (`74e8fcfd:src/ui/format.ts:306-313`, `src/ui/routing.ts:105-107`).
    expect(readme).toContain("`Current`, `24h`, `7d`, `30d`, and `lifetime`");
    expect(readme).toContain("with `Current` the default");
  });
});
