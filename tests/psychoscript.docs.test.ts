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
 * - A claim about a value the code formats is bound to the format string, so a
 *   pill described as `Cache 24%` fails if the code stops drawing a share.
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
    const contributions = source("src/psychoscript/ui/contributions.ts");
    // The claim, the format string behind it, and the two tone thresholds.
    expect(readme).toContain("`Cache 24%`");
    expect(contributions).toMatch(/`Cache \$\{formatPercent\(share\)\}`/u);
    expect(contributions).toMatch(/share >= 90/u);
    expect(contributions).toMatch(/share < 50/u);
    expect(readme).toContain("90% or more is a hit");
    expect(readme).toContain("under 50% is a miss");
  });

  it("describes the panel tabs the code ships", () => {
    const state = source("src/psychoscript/ui/state.ts");
    // Every tab the strip offers is named in the README, in one sentence.
    for (const tab of ["Quota", "Usage", "Analytics", "Models", "Settings"]) {
      expect(readme).toContain(tab);
    }
    expect(state).toContain(
      'export const PANEL_TABS = ["quota", "usage", "analytics", "models", "settings"] as const;',
    );
  });

  it("names the header strip and the settings page it ships", () => {
    expect(readme).toContain("Header quota strip");
    expect(source("src/psychoscript/ui/session-header.ts")).toContain(
      "export function renderSessionHeader",
    );
    expect(readme).toContain("Quota & analytics");
    expect(source("src/psychoscript/ui/settings-page.ts")).toContain(
      "export function renderSettingsPage",
    );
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

  it("keeps the peer range it states the same one the manifest declares", () => {
    const pkg = JSON.parse(source("package.json")) as {
      peerDependencies: Record<string, string>;
    };
    const peer = pkg.peerDependencies["@opencode/plugin"];
    expect(readme).toContain(`\`${peer}\``);
  });
});

describe("the README's charts", () => {
  it("claims none for the panel, and keeps them to the browser dashboard", () => {
    // The panel draws lists, rings and rows. The only charts left in this tree
    // are the deprecated browser dashboard's, so every mention of one is below
    // that section's heading.
    const dashboard = readme.indexOf("## Optional browser dashboard");
    expect(dashboard).toBeGreaterThan(0);
    // The disclaimer is the one mention allowed above the dashboard's heading;
    // what the rule forbids is a chart presented as something the panel draws.
    const before = readme.slice(0, dashboard).replace("There are no charts in this GUI", "");
    expect(before).not.toMatch(/\bchart/iu);
    expect(readme.slice(0, dashboard)).toContain("There are no charts in this GUI");
  });
});
