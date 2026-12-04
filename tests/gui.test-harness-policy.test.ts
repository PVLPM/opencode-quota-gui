import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * A test file that starts a private Vite server compiles the whole UI tree
 * again in its own `beforeAll`, and the suite runs one file per available core.
 * Enough of those at once starve each other's compile until a setup hook
 * expires, which is a slow, flaky failure in a file that never asserted
 * anything.
 *
 * Component and UI tests therefore run in the Vitest projects in
 * `vitest.config.ts`, which compile once per worker. The files below are the
 * deliberate exceptions, each with the reason it cannot move.
 */
const PRIVATE_VITE_SERVER_ALLOWED = new Map([
  [
    "tests/gui.ui-states.test.ts",
    "one file renders the same components through both the server and the universal compiler, and one of its checks drives both rigs",
  ],
  [
    "tests/gui.vite-cache-isolation.test.ts",
    "it is the test of `createIsolatedViteServer`, which `gui.ui-states` still calls",
  ],
]);

const PRIVATE_VITE_SERVER = /\b(?:createIsolatedViteServer|createServer)\s*\(/u;

function testFiles(): string[] {
  return readdirSync(path.join(repoRoot, "tests"), { recursive: true, encoding: "utf8" })
    .filter((entry) => entry.endsWith(".test.ts"))
    .map((entry) => `tests/${entry.replaceAll("\\", "/")}`)
    .sort();
}

function filesStartingAPrivateServer(): string[] {
  return testFiles().filter((file) =>
    PRIVATE_VITE_SERVER.test(readFileSync(path.join(repoRoot, file), "utf8")),
  );
}

describe("test harness policy", () => {
  it("starts a private Vite server only in a justified file", () => {
    const offenders = filesStartingAPrivateServer().filter(
      (file) => !PRIVATE_VITE_SERVER_ALLOWED.has(file),
    );
    expect(
      offenders,
      "run this test in a Vitest project instead: a private Vite server per file starves the suite",
    ).toEqual([]);
  });

  it("lists only files that still need a private server", () => {
    expect(filesStartingAPrivateServer()).toEqual([...PRIVATE_VITE_SERVER_ALLOWED.keys()].sort());
  });

  it("gives every allowed file a one-line reason", () => {
    for (const [file, reason] of PRIVATE_VITE_SERVER_ALLOWED) {
      expect(reason.length, `${file} needs a reason`).toBeGreaterThan(0);
      expect(reason, `${file}'s reason is one line`).not.toContain("\n");
    }
  });

  it("never caps the worker count to survive a slow compile", () => {
    const config = readFileSync(path.join(repoRoot, "vitest.config.ts"), "utf8");
    expect(config).not.toMatch(/\b(?:maxWorkers|minWorkers)\b/u);
  });
});
