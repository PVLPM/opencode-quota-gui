import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isolatedGitEnv } from "./helpers/isolated-git-env.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const packageScript = fileURLToPath(
  new URL("../scripts/verify-package-contents.mjs", import.meta.url),
);
const artifactScript = fileURLToPath(
  new URL("../scripts/verify-release-artifact.mjs", import.meta.url),
);
const historyScript = fileURLToPath(new URL("../scripts/verify-v4-history.mjs", import.meta.url));
const typescriptScript = fileURLToPath(
  new URL("../scripts/verify-typescript-version.mjs", import.meta.url),
);
const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
  main: string;
  types: string;
  bin: Record<string, string>;
  exports: Record<string, Record<string, string>>;
};
const providerLogoManifest = JSON.parse(
  await readFile(new URL("../src/ui/assets/provider-logos/manifest.json", import.meta.url), "utf8"),
) as { logos: Record<string, unknown> };
const localProviderLogos = JSON.parse(
  await readFile(
    new URL("../src/ui/assets/provider-logos/local-overrides.json", import.meta.url),
    "utf8",
  ),
) as { logos: Record<string, unknown> };

function run(script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...isolatedGitEnv(), ...env },
  });
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: isolatedGitEnv() });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function requiredPackageFiles(): string[] {
  const paths = new Set([
    "LICENSE",
    "README.md",
    "package.json",
    "dist/data/modelsdev-pricing.min.json",
    // The server-only temporal policy evaluator reads this bundled snapshot
    // with node:fs at runtime (src/lib/modelsdev-temporal.ts).
    "dist/data/modelsdev-temporal.min.json",
    "dist/ui/index.html",
    "dist/ui/assets/dashboard.js",
    "dist/ui/assets/dashboard.css",
    // verify-package-contents.mjs requires the vendored provider-logo notices,
    // every logo in the shipped manifest plus the generic fallback, and the
    // local source-declared override mark plus OpenCode attribution files.
    "dist/provider-logos/NOTICE.md",
    "dist/provider-logos/UPSTREAM-MIT.txt",
    "dist/provider-logos/OPENCODE-MIT.txt",
    "dist/provider-logos/OPENCODE-NOTICE.md",
    "dist/ui/assets/providers/generic.svg",
    // The host runs the `init.js` beside the manifest, so both ship and
    // verify-package-contents requires the pair.
    "dist/gui-psychoscript/init.js",
    // The page the window half reads over the `embedDocument` RPC and hands to
    // `Embeds.CreateAsync`; without it the panel falls back to the native body.
    "dist/ui-embed/dashboard.html",
    // The OFL notice for the Inter face inlined into that document.
    "dist/ui-embed/OFL.txt",
  ]);
  for (const id of Object.keys(providerLogoManifest.logos)) {
    paths.add(`dist/ui/assets/providers/${id}.svg`);
  }
  for (const id of Object.keys(localProviderLogos.logos)) {
    paths.add(`dist/ui/assets/providers/${id}.svg`);
  }
  const add = (value: string) => paths.add(value.replace(/^\.\//, ""));

  add(pkg.main);
  add(pkg.types);
  for (const value of Object.values(pkg.bin)) add(value);
  for (const target of Object.values(pkg.exports)) {
    for (const value of Object.values(target)) add(value);
  }
  return [...paths];
}

async function writeFiles(root: string, files: string[]) {
  await Promise.all(
    files.map(async (file) => {
      const fullPath = path.join(root, file);
      await mkdir(path.dirname(fullPath), { recursive: true });
      await writeFile(fullPath, `private test fixture: ${file}\n`, "utf8");
    }),
  );
}

async function createHistoryRepo(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Release Gate Test"]);
  git(root, ["config", "user.email", "release-gate@example.invalid"]);
  await writeFile(path.join(root, "README.md"), "allowed\n", "utf8");
  await mkdir(path.join(root, "images"), { recursive: true });
  await writeFile(
    path.join(root, "images/opencode-quota-logo-dark.svg"),
    "public image fixture\n",
    "utf8",
  );
  await writeFile(
    path.join(root, ".gitignore"),
    [
      "/AGENTS.md",
      ".env",
      ".env.*",
      ".npmrc",
      "/.agents/",
      "/.codex/",
      "/docs/*",
      "/references/*",
      "/prompt-exports/",
      "/opencode-quota/",
      "/local-live-tests/",
      "opencode.json",
      "tui.json",
      "",
    ].join("\n"),
    "utf8",
  );
  git(root, ["add", "README.md", ".gitignore", "images/opencode-quota-logo-dark.svg"]);
  git(root, ["commit", "-qm", "base"]);
  return git(root, ["rev-parse", "HEAD"]);
}

describe("v4 release gates", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "opencode-quota-release-gates-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("verifies TypeScript 7 and accepts clean v4 history", async () => {
    const typescript = run(typescriptScript);
    expect(typescript.status).toBe(0);
    expect(typescript.stdout).toContain(
      "TypeScript 7.0.2 and @opencode/plugin 2.6.4 (peer >=2.6.4 <3) lock entries verified",
    );

    const historyRepo = path.join(tempDir, "clean-history");
    const base = await createHistoryRepo(historyRepo);
    const history = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });
    expect(history.status).toBe(0);
    expect(history.stdout).toContain("V4 history privacy verified");
  });

  it("keeps temp-repo git away from the repository named by a git hook's GIT_DIR", async () => {
    const hookRepo = path.join(tempDir, "hook-repo");
    await mkdir(hookRepo);
    git(hookRepo, ["init", "-q"]);
    git(hookRepo, [
      "-c",
      "user.name=Hook Repo",
      "-c",
      "user.email=hook-repo@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "hook repo head",
    ]);
    const hookRepoHead = git(hookRepo, ["rev-parse", "HEAD"]);
    const hookGitDir = path.join(hookRepo, ".git");

    vi.stubEnv("GIT_DIR", hookGitDir);
    vi.stubEnv("GIT_INDEX_FILE", path.join(hookGitDir, "index"));
    const historyRepo = path.join(tempDir, "history-under-hook");
    const base = await createHistoryRepo(historyRepo);
    const history = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });
    vi.unstubAllEnvs();

    expect(history.status).toBe(0);
    expect(git(historyRepo, ["log", "-1", "--format=%H %s"])).toBe(`${base} base`);
    expect(git(hookRepo, ["rev-parse", "HEAD"])).toBe(hookRepoHead);
    expect(git(hookRepo, ["config", "--get", "core.bare"])).toBe("false");
    expect(git(hookRepo, ["config", "--local", "--list"])).not.toContain("user.");
    expect(git(hookRepo, ["ls-files"])).toBe("");
  });

  it("accepts only the exact approved v1.1.0 release screenshots and rejects look-alikes", async () => {
    const historyRepo = path.join(tempDir, "release-screenshots");
    const base = await createHistoryRepo(historyRepo);
    const approved = [
      "images/opencode-quota-gui_analytics-1.1.0.png",
      "images/opencode-quota-gui_providers-1.1.0.png",
      "images/opencode-quota-gui_quota-1.1.0.png",
      "images/opencode-quota-gui_session-1.1.0.png",
    ];

    await writeFiles(historyRepo, approved);
    git(historyRepo, ["add", "--", ...approved]);
    git(historyRepo, ["commit", "-qm", "add public release screenshots"]);

    const accepted = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });
    expect(accepted.status).toBe(0);
    expect(accepted.stdout).toContain("V4 history privacy verified");

    const lookAlike = "images/opencode-quota-gui_analytics-1.1.0-copy.png";
    await writeFiles(historyRepo, [lookAlike]);
    git(historyRepo, ["add", "-f", "--", lookAlike]);
    git(historyRepo, ["commit", "-qm", "add unapproved screenshot look-alike"]);

    const rejected = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("Forbidden local-only files");
    expect(rejected.stderr).toContain(lookAlike);
  });

  it("accepts a forced-added root AGENTS.md in temporary commit history", async () => {
    const historyRepo = path.join(tempDir, "root-agents-history");
    const base = await createHistoryRepo(historyRepo);
    await writeFiles(historyRepo, ["AGENTS.md"]);
    git(historyRepo, ["add", "-f", "--", "AGENTS.md"]);
    git(historyRepo, ["commit", "-qm", "add public root agent instructions"]);

    const result = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("V4 history privacy verified");
  });

  it("accepts a forced-added root AGENTS.md in the current index", async () => {
    const historyRepo = path.join(tempDir, "root-agents-index");
    const base = await createHistoryRepo(historyRepo);
    await writeFiles(historyRepo, ["AGENTS.md"]);
    git(historyRepo, ["add", "-f", "--", "AGENTS.md"]);

    const result = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("V4 history privacy verified");
  });

  it("rejects every forced-added private path from temporary commit history", async () => {
    const historyRepo = path.join(tempDir, "history");
    const base = await createHistoryRepo(historyRepo);
    const forbidden = [
      "nested/AGENTS.md",
      "src/AGENTS.md",
      "src/lib/AGENTS.md",
      ".agents/AGENTS.md",
      ".codex/AGENTS.md",
      ".env.local",
      ".npmrc",
      "nested/.env",
      "nested/.env.production",
      "nested/.npmrc",
      "nested/opencode.json",
      "nested/tui.json",
      ".agents/plans/v4.md",
      ".codex/session.json",
      "docs/adr/0001-private.md",
      "docs/plans/v4.md",
      "docs/reports/v4.md",
      "docs/provider-auth-resolution.local.md",
      "docs/readme/v4-release-readiness.md",
      "references/local/opencode-1.18.2/package.json",
      "references/branches/private-plan.md",
      "prompt-exports/session.md",
      "opencode-quota/opencode.db",
      "images/private-smoke.png",
      "local-live-tests/google-agy/account.json",
      "local-live-tests/openai/account.json",
      "local-live-tests/notes.txt",
      "opencode.json",
      "tui.json",
    ];

    await writeFiles(historyRepo, forbidden);
    git(historyRepo, ["add", "-f", "--", ...forbidden]);
    git(historyRepo, ["commit", "-qm", "force add private files"]);

    const result = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Forbidden local-only files");
    for (const file of forbidden) expect(result.stderr).toContain(file);
  });

  it("rejects a forced-added private path in the current index", async () => {
    const historyRepo = path.join(tempDir, "index");
    const base = await createHistoryRepo(historyRepo);
    const forbidden = ["references/local/private-report.md", "nested/AGENTS.md"];

    await writeFiles(historyRepo, forbidden);
    git(historyRepo, ["add", "-f", "--", ...forbidden]);

    const result = run(historyScript, [], {
      V4_HISTORY_BASE: base,
      V4_HISTORY_REPO: historyRepo,
    });

    expect(result.status).toBe(1);
    for (const file of forbidden) expect(result.stderr).toContain(`index ${file}`);
  });

  it("accepts only required dist output and the three allowed root files", async () => {
    const manifestPath = path.join(tempDir, "allowed.json");
    await writeFile(
      manifestPath,
      JSON.stringify({ files: requiredPackageFiles().map((entry) => ({ path: entry })) }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("npm contents verified");
  });

  it("keeps root AGENTS.md excluded from npm package contents", async () => {
    const manifestPath = path.join(tempDir, "with-root-agents.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        files: [...requiredPackageFiles(), "AGENTS.md"].map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm package contains files outside the strict allowlist");
    expect(result.stderr).toContain("AGENTS.md");
  });

  it("rejects a package that omits the runtime temporal pricing snapshot", async () => {
    const presentPath = path.join(tempDir, "present-temporal-bundle.json");
    await writeFile(
      presentPath,
      JSON.stringify({ files: requiredPackageFiles().map((entry) => ({ path: entry })) }),
      "utf8",
    );

    const present = run(packageScript, [presentPath]);
    expect(present.status).toBe(0);
    expect(present.stdout).toContain("npm contents verified");

    const omitted = "dist/data/modelsdev-temporal.min.json";
    const missingPath = path.join(tempDir, "missing-temporal-bundle.json");
    await writeFile(
      missingPath,
      JSON.stringify({
        files: requiredPackageFiles()
          .filter((entry) => entry !== omitted)
          .map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const missing = run(packageScript, [missingPath]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("npm package is missing required release output");
    expect(missing.stderr).toContain(omitted);
  });

  it("rejects a package that omits the embedded dashboard font licence", async () => {
    const omitted = "dist/ui-embed/OFL.txt";
    const manifestPath = path.join(tempDir, "missing-ui-embed-ofl.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        files: requiredPackageFiles()
          .filter((entry) => entry !== omitted)
          .map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm package is missing required release output");
    expect(result.stderr).toContain(omitted);
  });

  it("rejects a package that omits the local OpenCode Go mark and its attribution files", async () => {
    const omitted = [
      "dist/ui/assets/providers/opencode-go-g.svg",
      "dist/provider-logos/OPENCODE-MIT.txt",
      "dist/provider-logos/OPENCODE-NOTICE.md",
    ];
    const manifestPath = path.join(tempDir, "missing-local-provider-artifacts.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        files: requiredPackageFiles()
          .filter((entry) => !omitted.includes(entry))
          .map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm package provider logo assets are incomplete");
    for (const file of omitted) expect(result.stderr).toContain(file);
  });

  it("rejects all nonessential, repository, agent, local, documentation, and logo files", async () => {
    const forbidden = [
      "AGENTS.md",
      ".agents/plans/v4.md",
      ".codex/session.json",
      "docs/adr/0001-universal-quota-source-model.md",
      "docs/provider-auth-resolution.local.md",
      "docs/readme/v4-release-readiness.md",
      "docs/plans/v4.0.0-roadmap.md",
      "references/local/opencode-1.18.2/package.json",
      "references/local/v4.0.0-consolidated-plan.md",
      "references/upstream-plugins/README.md",
      "prompt-exports/review.md",
      "opencode-quota/opencode.db",
      "tests/package-manifest.test.ts",
      "scripts/verify-release-version.mjs",
      "images/opencode-quota-logo-dark.svg",
      "images/opencode-quota-logo-light.svg",
      "images/opencode-quota_opencode-quota-sidebar.webp",
      "images/opencode-quota_opencode-quota-statusbar.webp",
      "images/opencode-quota_opencode-quota-toast.webp",
      "images/opencode-quota_opencode-quota-tokens-command.webp",
    ];
    const manifestPath = path.join(tempDir, "forbidden.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        files: [...requiredPackageFiles(), ...forbidden].map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);
    expect(result.status).toBe(1);
    for (const file of forbidden) expect(result.stderr).toContain(file);
  });

  it("rejects a package missing a required public entrypoint", async () => {
    const manifestPath = path.join(tempDir, "missing.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        files: requiredPackageFiles()
          .filter((entry) => entry !== "dist/index.js")
          .map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dist/index.js");
  });

  it("rejects a dormant TUI entry or public TUI subpath in the packed manifest", async () => {
    const forbiddenFiles = [
      "dist/tui.js",
      "dist/tui.js.map",
      "dist/tui.d.ts",
      "dist/tui.d.ts.map",
      "dist/tui-v2.jsx",
      "dist/tui-v2.jsx.map",
      "dist/tui-v2.d.ts",
      "dist/tui-v2.d.ts.map",
    ];
    const manifestPath = path.join(tempDir, "tui.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        files: [...requiredPackageFiles(), ...forbiddenFiles].map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);
    expect(result.status).toBe(1);
    for (const file of forbiddenFiles) expect(result.stderr).toContain(file);
  });

  it("rejects any source map in the packed manifest", async () => {
    const sourceMaps = ["dist/index.js.map", "dist/lib/example.d.ts.map"];
    const manifestPath = path.join(tempDir, "source-map.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        files: [...requiredPackageFiles(), ...sourceMaps].map((entry) => ({ path: entry })),
      }),
      "utf8",
    );

    const result = run(packageScript, [manifestPath]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("npm package must not include source maps");
    for (const file of sourceMaps) expect(result.stderr).toContain(file);
  });

  it("verifies one exact release tarball and rejects content tampering", async () => {
    const artifactDir = path.join(tempDir, "artifact");
    const filename = "slkiser-opencode-quota-4.0.0.tgz";
    const tarballPath = path.join(artifactDir, filename);
    const contents = Buffer.from("exact release artifact");
    await mkdir(artifactDir);
    await writeFile(tarballPath, contents);
    await writeFile(
      path.join(artifactDir, "release-artifact.json"),
      `${JSON.stringify(
        {
          version: 1,
          filename,
          sha256: createHash("sha256").update(contents).digest("hex"),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const valid = run(artifactScript, [artifactDir]);
    expect(valid.status).toBe(0);
    expect(valid.stdout).toContain("Release artifact verified");

    await writeFile(tarballPath, "tampered");
    const tampered = run(artifactScript, [artifactDir]);
    expect(tampered.status).toBe(1);
    expect(tampered.stderr).toContain("SHA-256 mismatch");
  });

  it("keeps the local release check non-recursive and the canonical verify chain linter-free", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts?: Record<string, string> };
    const scripts = manifest.scripts ?? {};

    expect(scripts.prepublishOnly).toBe("pnpm run release:check");
    expect(scripts["release:check"]).toBe("pnpm verify && pnpm run verify:release-version");
    expect(scripts.verify).not.toContain("lint:oxlint");
    expect(scripts.verify).not.toContain("knip");
    expect(scripts["lint:oxlint"]).toBe("node scripts/run-oxlint-anti-slop.mjs");
    for (const script of ["verify", "release:check", "prepublishOnly", "build"]) {
      expect(scripts[script]).not.toMatch(/npm publish|pnpm publish/u);
    }
  });

  it("keeps the manual tag-dispatch workflow free of release-event context and repository writes", async () => {
    const source = await readFile(
      new URL("../.github/workflows/publish-npm.yml", import.meta.url),
      "utf8",
    );

    for (const forbidden of [
      "github.event",
      "github.ref",
      "github.sha",
      "target_commitish",
      "default_branch",
    ]) {
      expect(source).not.toContain(forbidden);
    }
    expect(source).toContain("inputs.tag");
    expect(source).toContain("inputs.publish == true");
    expect(source).not.toMatch(/\bgit push\b/u);
    expect(source).not.toMatch(/\bpnpm version\b/u);
    expect(source).not.toContain("--lockfile-only");
    expect(source).not.toMatch(/\bdist-tag add\b/u);
  });
});
