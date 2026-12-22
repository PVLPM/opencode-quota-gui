import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveBuildIdentity } from "../scripts/build-identity.mjs";

/**
 * The Psychoscript build's half of the build identity.
 *
 * `scripts/build-identity.mjs` resolves one identity and hands it to both Vite
 * builds through `OPENCODE_QUOTA_BUILD_IDENTITY` (`scripts/build-identity.mjs:100-118`).
 * The browser UI has always substituted it (`vite.ui.config.mjs:27-30`, `:169`);
 * 1.4.0's native build did the same (`74e8fcfd:vite.native.config.mjs:5,27-29,32`).
 * The Psychoscript window's build-mismatch badge reads the literal the same
 * way, so a build that only the window config skipped would read "unknown" and
 * never warn.
 *
 * These tests execute the real config module: the identity is what the config
 * exports, not a line this file matches in its source.
 */

const IDENTITY = { version: "1.2.3", build: "abcdef012345" };

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The config as Vite would load it, with the module cache cleared between cases. */
async function psychoscriptConfig(): Promise<{
  define: Record<string, string>;
}> {
  vi.resetModules();
  const module = await import("../vite.psychoscript.config.mjs");
  return module.default as { define: Record<string, string> };
}

describe("the Psychoscript build identity", () => {
  it("substitutes the identity the build runner hands both Vite builds", async () => {
    vi.stubEnv("OPENCODE_QUOTA_BUILD_IDENTITY", JSON.stringify(IDENTITY));

    const config = await psychoscriptConfig();

    expect(config.define.__OPENCODE_QUOTA_BUILD_IDENTITY__).toBe(JSON.stringify(IDENTITY));
  });

  it("resolves the same identity as the build runner when none was handed over", async () => {
    const previous = process.env.OPENCODE_QUOTA_BUILD_IDENTITY;
    delete process.env.OPENCODE_QUOTA_BUILD_IDENTITY;
    try {
      const config = await psychoscriptConfig();
      expect(config.define.__OPENCODE_QUOTA_BUILD_IDENTITY__).toBe(
        JSON.stringify(resolveBuildIdentity(process.cwd())),
      );
    } finally {
      if (previous !== undefined) process.env.OPENCODE_QUOTA_BUILD_IDENTITY = previous;
    }
  });
});
