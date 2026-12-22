import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The README's version claims against the files that own the facts.
 *
 * The README used to describe the GUI as a future major release, so nothing
 * bound its version sentences to the package it was in. These checks read the
 * minimum host from the `@opencode/plugin` peer range, the plugin contract from
 * the Psychoscript manifest, and the shipped version from package.json, then
 * require the README to state each one.
 */

const ROOT = new URL("../", import.meta.url);
const readme = readFileSync(new URL("README.md", ROOT), "utf8");
const pkg = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")) as {
  version: string;
  peerDependencies?: Record<string, string>;
};
const manifest = readFileSync(new URL("src/psychoscript/plugin.toml", ROOT), "utf8");

describe("the README's version claims", () => {
  it("states the minimum Desktop version the peer range requires", () => {
    const peer = pkg.peerDependencies?.["@opencode/plugin"] ?? "";
    const minimum = /(\d+\.\d+\.\d+)/u.exec(peer)?.[1];
    expect(minimum).toBe("2.6.4");
    expect(readme).toContain(`OpenCode Desktop ${minimum} or newer`);
  });

  it("states the plugin contract the Psychoscript manifest declares", () => {
    const contract = /^contract\s*=\s*"([^"]+)"/mu.exec(manifest)?.[1];
    expect(contract).toBeDefined();
    expect(readme).toContain(`plugin contract ${contract}`);
  });

  it("names the version this package ships, not a future one", () => {
    expect(readme).toContain(`**${pkg.version}**`);
    expect(readme).not.toContain("next major release");
    expect(readme).not.toMatch(/\*\*2\.x\*\*/u);
  });
});

describe("the README's charts", () => {
  it("names the Analytics range chart the panel draws, and the module that draws it", () => {
    // The panel is the embedded 1.4.0 dashboard, whose Analytics view draws
    // the range's stacked token chart (`src/ui/views/home.tsx`). The sentence
    // is read from the Psychoscript panel section alone; the deprecated browser
    // dashboard describes its own charts under its own heading.
    const panel = readme.slice(
      readme.indexOf("## Psychoscript panel"),
      readme.indexOf("## Optional browser dashboard"),
    );
    expect(panel).toContain("stacked token chart");
    expect(existsSync(fileURLToPath(new URL("src/ui/views/home.tsx", ROOT)))).toBe(true);
  });
});
