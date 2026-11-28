#!/usr/bin/env node
/**
 * Synthetic GUI smoke (P7; plan P7 step 2; spec §12 R43/R49/R51).
 *
 * Starts the built dashboard (`dist/gui` server + read source + settings store)
 * over a fully synthetic fixture: an invented SQLite database in this process's
 * own temp root, invented projects/sessions/messages, two invented provider
 * accounts with a provider-reported currency row, and one fabricated
 * known-brand (`openai`) provider-scope card for quota header presentation.
 * Before any dist module loads,
 * the process points `OPENCODE_DB`, `OPENCODE_CONFIG_DIR`, and the XDG
 * data/cache/state/config dirs at that fixture root, so no real OpenCode
 * profile, config, database, credential, or provider API is read. The
 * environment is restored and the temp root removed on close; `close()` is
 * idempotent, so signal shutdown and test teardown can both call it.
 *
 * Usage: `node scripts/smoke-gui.mjs [--port <n>]` after `pnpm run build`.
 * `--port 0` binds an ephemeral port (tests). No fallback port is ever tried.
 */
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildSyntheticProviderProbes,
  SYNTHETIC_ANTIGRAVITY_CLI_PROVIDER_ID,
  SYNTHETIC_ANTIGRAVITY_CLI_PROVIDER_LABEL,
  SYNTHETIC_MISTRAL_PROVIDER_ID,
  SYNTHETIC_MISTRAL_PROVIDER_LABEL,
  SYNTHETIC_OPENAI_PROVIDER_ID,
  SYNTHETIC_OPENAI_PROVIDER_LABEL,
  SYNTHETIC_PROVIDER_ID,
  SYNTHETIC_PROVIDER_LABEL,
  seedSyntheticFixture,
} from "./fixtures/synthetic-gui-dashboard.mjs";
import {
  buildSyntheticUsageActivity,
  buildSyntheticUsageSnapshot,
} from "./fixtures/synthetic-usage.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const DIST_MODULES = {
  server: join(REPO_ROOT, "dist", "gui", "server.js"),
  snapshots: join(REPO_ROOT, "dist", "gui", "snapshot-service.js"),
  sources: join(REPO_ROOT, "dist", "gui", "sources.js"),
  config: join(REPO_ROOT, "dist", "gui", "config.js"),
  types: join(REPO_ROOT, "dist", "lib", "types.js"),
  identity: join(REPO_ROOT, "dist", "contracts", "identity.js"),
  quotaIdentity: join(REPO_ROOT, "dist", "lib", "quota-identity.js"),
};

/** Every path-bearing env var the fixture pins before dist modules load. */
const ENV_KEYS = [
  "OPENCODE_DB",
  "OPENCODE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
];

function removeFixtureRoot(root) {
  return rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function assertBuiltDist() {
  const missing = Object.entries(DIST_MODULES)
    .filter(([, path]) => !existsSync(path))
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new Error(
      `the built dashboard modules are missing (${missing.join(", ")}); run "pnpm run build" first`,
    );
  }
}

async function importDistModules() {
  assertBuiltDist();
  const [server, snapshots, sources, config, types, identity, quotaIdentity] = await Promise.all([
    import(pathToFileURL(DIST_MODULES.server).href),
    import(pathToFileURL(DIST_MODULES.snapshots).href),
    import(pathToFileURL(DIST_MODULES.sources).href),
    import(pathToFileURL(DIST_MODULES.config).href),
    import(pathToFileURL(DIST_MODULES.types).href),
    import(pathToFileURL(DIST_MODULES.identity).href),
    import(pathToFileURL(DIST_MODULES.quotaIdentity).href),
  ]);
  return { server, snapshots, sources, config, types, identity, quotaIdentity };
}

/**
 * Starts the built dashboard over a fresh synthetic fixture and returns
 * `{ url, close }`. `close()` is idempotent and removes only the temp root this
 * call created after restoring the previous environment. `antigravityWindows`
 * selects the Antigravity card's three- or four-window account, because that
 * provider's ring membership depends on how many windows the account reports.
 */
export async function startSyntheticDashboard(options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  // The analytics worker reads its own live clock, so fixture rows are seeded
  // relative to the wall clock to fall inside the requested range windows.
  // Provider synthesis keeps the caller-provided clock (deterministic probes).
  const fixtureNowMs = options.fixtureNowMs ?? Date.now();
  const root = await mkdtemp(join(tmpdir(), "opencode-quota-gui-smoke-"));
  const previousEnv = new Map();

  function restoreEnvironment() {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  async function removeOwnRoot() {
    try {
      await removeFixtureRoot(root);
    } catch {
      // Best effort: the OS temp cleaner owns anything a locked file prevents.
    }
  }

  let dashboard;

  try {
    const fixture = seedSyntheticFixture(root, fixtureNowMs);
    for (const key of ENV_KEYS) previousEnv.set(key, process.env[key]);
    process.env.OPENCODE_DB = fixture.dbPath;
    process.env.OPENCODE_CONFIG_DIR = fixture.configDir;
    process.env.XDG_CONFIG_HOME = join(root, "xdg-config");
    process.env.XDG_DATA_HOME = join(root, "xdg-data");
    process.env.XDG_CACHE_HOME = join(root, "xdg-cache");
    process.env.XDG_STATE_HOME = join(root, "xdg-state");

    const modules = await importDistModules();
    const settings = modules.config.createGuiSettingsStore({
      configDir: fixture.configDir,
      workspaceRoot: fixture.workspaceRoot,
    });
    const source = modules.sources.createDashboardReadSource({
      // Unused: provider results are injected below, so no credential or
      // provider implementation is ever touched (R51).
      client: {},
      workspaceRoot: fixture.workspaceRoot,
      configDir: fixture.configDir,
      now: () => nowMs,
      collectProviderResults: () =>
        Promise.resolve(
          buildSyntheticProviderProbes(nowMs, {
            ...(options.antigravityWindows === undefined
              ? {}
              : { antigravityWindows: options.antigravityWindows }),
          }),
        ),
      providerLabel: (providerId) => {
        if (providerId === SYNTHETIC_PROVIDER_ID) return SYNTHETIC_PROVIDER_LABEL;
        if (providerId === SYNTHETIC_OPENAI_PROVIDER_ID) return SYNTHETIC_OPENAI_PROVIDER_LABEL;
        if (providerId === SYNTHETIC_MISTRAL_PROVIDER_ID) return SYNTHETIC_MISTRAL_PROVIDER_LABEL;
        if (providerId === SYNTHETIC_ANTIGRAVITY_CLI_PROVIDER_ID)
          return SYNTHETIC_ANTIGRAVITY_CLI_PROVIDER_LABEL;
        return providerId;
      },
    });
    // Usage history is synthetic and deterministic: the smoke never reads real
    // observation history, and the read stays local (no provider request).
    // One synthetic window shares the OpenAI quota row's identity, so the
    // Usage chart draws that row's runway projection.
    const runwayCardId = modules.quotaIdentity.buildProviderScopeCardId(
      SYNTHETIC_OPENAI_PROVIDER_ID,
    );
    const runwayEntry = buildSyntheticProviderProbes(nowMs).find(
      (probe) => probe.providerId === SYNTHETIC_OPENAI_PROVIDER_ID,
    )?.result.entries[0];
    const runwayLink =
      runwayEntry === undefined
        ? undefined
        : {
            accountKey: runwayCardId,
            rowId: modules.identity.rowIdForEntry(runwayCardId, runwayEntry),
          };
    source.usage = async (input) =>
      buildSyntheticUsageSnapshot({ range: input.range, nowMs, runwayLink });
    // The recorded-activity enrichment is its own read (D13), so the smoke
    // serves it from the same synthetic data instead of a second quasi-source.
    source.usageActivity = async (input) =>
      buildSyntheticUsageActivity({ range: input.range, nowMs, runwayLink });
    const port = options.port ?? modules.types.DEFAULT_DASHBOARD_PORT;
    // Mirror the lifecycle-owned runtime: one shared snapshot service per host,
    // handed to the HTTP transport rather than constructed inside it.
    const snapshots = modules.snapshots.createSnapshotService({ source });
    let handle;
    try {
      handle = await modules.server.createDashboardServer({ port, snapshots, settings });
    } catch (error) {
      snapshots.close();
      try {
        await source.close?.();
      } catch {
        // The bind failure remains the reported error.
      }
      throw error;
    }
    dashboard = { handle, snapshots, source };
  } catch (error) {
    restoreEnvironment();
    await removeOwnRoot();
    throw error;
  }

  let closing;
  function close() {
    if (closing === undefined) {
      closing = (async () => {
        let closeFailure;
        try {
          await dashboard.handle.close();
        } catch (error) {
          closeFailure = error;
        }
        dashboard.snapshots.close();
        try {
          await dashboard.source.close?.();
        } catch {
          // The smoke owns no long-lived resource beyond the fixture root.
        }
        restoreEnvironment();
        await removeOwnRoot();
        if (closeFailure !== undefined) throw closeFailure;
      })();
    }
    return closing;
  }

  return { url: dashboard.handle.url, close };
}

/**
 * Minimal parser: `--port <n>` only. `0` is accepted for tests; an occupied
 * port is a terminal failure, never a fallback.
 */
function parseCliArgs(argv) {
  const parsed = { port: undefined, error: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const inlineValue = arg.startsWith("--port=") ? arg.slice("--port=".length) : undefined;
    const inline = inlineValue !== undefined;
    if (arg !== "--port" && !inline) {
      parsed.error = `unknown argument: ${arg}`;
      return parsed;
    }
    const value = Number(inline ? inlineValue : argv[index + 1]);
    if (!inline) index += 1;
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      parsed.error = "invalid --port value; expected an integer between 0 and 65535";
      return parsed;
    }
    parsed.port = value;
  }
  return parsed;
}

async function runCli() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.error !== undefined) {
    process.stderr.write(`smoke-gui: ${parsed.error}\n`);
    process.exitCode = 1;
    return;
  }

  let dashboard;
  try {
    dashboard =
      parsed.port === undefined
        ? await startSyntheticDashboard()
        : await startSyntheticDashboard({ port: parsed.port });
  } catch (error) {
    const code = error === null || error === undefined ? undefined : error.code;
    if (code === "unavailable") {
      process.stderr.write(
        `smoke-gui: 127.0.0.1:${error.port} is already in use; no fallback port is attempted\n`,
      );
    } else {
      process.stderr.write(
        'smoke-gui: could not start the synthetic dashboard (run "pnpm run build" first)\n',
      );
    }
    process.exitCode = 1;
    return;
  }

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    dashboard.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // The only stdout contract: the ready URL and one synthetic-data notice.
  process.stdout.write(`synthetic dashboard ready at ${dashboard.url}\n`);
  process.stdout.write(
    "synthetic fixture data only; no real OpenCode config, database, or provider API is read\n",
  );
}

const invokedAsScript =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedAsScript) {
  runCli().catch(() => {
    process.stderr.write("smoke-gui: unexpected failure\n");
    process.exitCode = 1;
  });
}
