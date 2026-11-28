#!/usr/bin/env node
/**
 * Multi-process write behaviour of the SQLite Analytics store.
 *
 * Every writer is a separate OS process with its own store, sharing one
 * `analytics.sqlite`. All writers hold the same synthetic index (as OpenCode
 * processes reading one source database do) and checkpoint small appended
 * deltas, either in strict alternation (`--mode alternate`, the worst case for
 * revision fencing) or on independent jittered timers (`--mode free`, lock
 * contention). Each writer reports per-write duration, whether the write was a
 * whole-index rewrite, failures, and the WAL size it saw afterwards.
 *
 *   node|bun scripts/benchmark-analytics-contention.mjs [--dist-root <dir>]
 *     [--rows 253113] [--writers 2] [--rounds 20] [--delta 40]
 *     [--mode alternate|free] [--interval-ms 250] [--json-out <file.json>]
 *
 * The data is synthetic; no real OpenCode history is read. The temporary
 * database is removed afterwards unless KEEP_CONTENTION_DB=1 is set.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { processWriteBytes } from "./analytics-benchmark-storage.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = resolve(scriptPath, "..", "..");
const NOW = Date.parse("2026-10-19T12:00:00.000Z");

function parseArgs(argv) {
  const options = {
    distRoot: repoRoot,
    rows: 253_113,
    writers: 2,
    rounds: 20,
    delta: 40,
    mode: "alternate",
    intervalMs: 250,
    jsonOut: undefined,
    child: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    const take = () => {
      index += 1;
      return value;
    };
    if (argument === "--dist-root") options.distRoot = resolve(take());
    else if (argument === "--rows") options.rows = Number(take());
    else if (argument === "--writers") options.writers = Number(take());
    else if (argument === "--rounds") options.rounds = Number(take());
    else if (argument === "--delta") options.delta = Number(take());
    else if (argument === "--mode") options.mode = take();
    else if (argument === "--interval-ms") options.intervalMs = Number(take());
    else if (argument === "--json-out") options.jsonOut = resolve(take());
    else if (argument === "--child") options.child = JSON.parse(take());
    else throw new Error(`unknown argument ${argument}`);
  }
  if (options.mode !== "alternate" && options.mode !== "free") throw new Error("bad --mode");
  if (options.jsonOut !== undefined && !options.jsonOut.endsWith(".json")) {
    throw new Error("--json-out must end in .json");
  }
  return options;
}

async function loadModules(distRoot) {
  const state = await import(pathToFileURL(join(distRoot, "dist/gui/analytics-state.js")).href);
  const store = await import(pathToFileURL(join(distRoot, "dist/gui/analytics-store.js")).href);
  return { ...state, ...store };
}

/** Deterministic index: every writer builds the identical state. */
function buildState(modules, rows) {
  const state = {
    sessions: {},
    projects: { p0: { id: "p0", name: "P0", directories: ["/p0"], worktrees: ["/p0"] } },
    fingerprints: [],
    fingerprintIndex: new Map(),
    occurrences: new Map(),
    extent: { sinceMs: NOW - 210 * 86_400_000, untilMs: NOW },
    frontierAtMs: NOW,
    sourceCursorAtMs: NOW,
    lastFullRepairAtMs: NOW,
  };
  const delta = modules.createAnalyticsPersistDelta();
  const add = (index) => {
    const sessionID = `ses_${index % 2_282}`;
    state.sessions[sessionID] ??= { id: sessionID, projectID: "p0", title: `S${index % 2_282}` };
    const atMs = NOW - (rows - index) * 60_000;
    const row = {
      sessionID,
      messageID: `msg_${index.toString(36).padStart(8, "0")}`,
      createdAtMs: atMs - 900,
      completedAtMs: atMs,
      tokens: {
        input: 1_000 + (index % 997),
        output: 50 + (index % 89),
        reasoning: index % 7,
        cacheRead: 20_000 + (index % 4_093),
        cacheWrite: index % 211,
      },
      providerID: index % 3 === 0 ? "anthropic" : "openai",
      modelID: index % 3 === 0 ? "claude-sonnet-4" : "gpt-5",
      cost: (index % 1_000) / 10_000,
    };
    const key = modules.fingerprintOf(row);
    let fingerprintIndex = state.fingerprintIndex.get(key);
    if (fingerprintIndex === undefined) {
      fingerprintIndex = state.fingerprints.length;
      state.fingerprints.push(modules.compactFingerprintOf(row));
      state.fingerprintIndex.set(key, fingerprintIndex);
    }
    state.occurrences.set(row.messageID, {
      fingerprintIndex,
      sessionID,
      messageID: row.messageID,
      updatedAtMs: atMs,
    });
    delta.markChanged(row.messageID);
  };
  for (let index = 0; index < rows; index += 1) add(index);
  return { state, delta, add };
}

function walBytes(path) {
  try {
    return statSync(`${path}-wal`).size;
  } catch {
    return 0;
  }
}

async function runChild(options) {
  const { id, snapshotPath, rows, rounds, deltaRows, mode, intervalMs, turnBase } = options.child;
  const modules = await loadModules(options.distRoot);
  const store = modules.createAnalyticsStore({ snapshotPath });
  const { state, delta, add } = buildState(modules, rows);
  // Every writer starts from the same committed index, like processes that
  // loaded one checkpoint.
  const loaded = await store.loadSnapshot();
  if (loaded) delta.reset();
  const writes = [];
  const bytesBefore = processWriteBytes();
  let next = rows;
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const writeOnce = async (round) => {
    for (let index = 0; index < deltaRows; index += 1) add(next + index);
    state.frontierAtMs += 1;
    const startedAt = performance.now();
    const ok = await store.saveSnapshot(state, NOW + round, delta);
    const ms = performance.now() - startedAt;
    const last = store.lastWrite();
    // Builds before the reconciling write report only `full`.
    const mode = ok ? (last?.mode ?? (last?.full ? "full" : "delta")) : null;
    writes.push({ round, ok, ms, mode, walBytes: walBytes(store.path) });
  };
  if (mode === "alternate") {
    // Writers take turns: `turn` lines arrive on stdin from the parent.
    let buffer = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line === "stop") {
          store.close();
          send({ id, writes, writeBytes: writtenSince(bytesBefore) });
          return;
        }
        const round = Number(line);
        // Every writer ingests the same appended rows, once per round.
        await writeOnce(round);
        next += deltaRows;
        send({ id, done: round });
      }
    }
  } else {
    const random = (() => {
      let seed = (turnBase + id + 1) * 2_654_435_761;
      return () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return seed / 2_147_483_648;
      };
    })();
    for (let round = 0; round < rounds; round += 1) {
      await new Promise((done) => setTimeout(done, intervalMs * (0.5 + random())));
      await writeOnce(round);
      next += deltaRows;
    }
    store.close();
    send({ id, writes, writeBytes: writtenSince(bytesBefore) });
  }
}

function writtenSince(before) {
  const after = processWriteBytes();
  return before === null || after === null ? null : after - before;
}

function summarize(writes) {
  const ok = writes.filter((write) => write.ok);
  const sorted = ok.map((write) => write.ms).sort((a, b) => a - b);
  const pick = (q) =>
    sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {
    writes: writes.length,
    failed: writes.length - ok.length,
    full: ok.filter((write) => write.mode === "full").length,
    reconcile: ok.filter((write) => write.mode === "reconcile").length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    maxMs: sorted.at(-1) ?? null,
    maxWalBytes: Math.max(0, ...writes.map((write) => write.walBytes)),
  };
}

async function runParent(options) {
  const root = mkdtempSync(join(tmpdir(), "ocq-analytics-contention-"));
  const snapshotPath = join(root, "analytics-v3.json");
  const children = [];
  try {
    // Seed the shared store once with the common starting index.
    const modules = await loadModules(options.distRoot);
    const seedStore = modules.createAnalyticsStore({ snapshotPath });
    const seeded = buildState(modules, options.rows);
    if (!(await seedStore.saveSnapshot(seeded.state, NOW, seeded.delta))) {
      throw new Error("the seed checkpoint failed");
    }
    seedStore.close();
    const runtime = process.execPath;
    for (let id = 0; id < options.writers; id += 1) {
      const child = spawn(
        runtime,
        [
          scriptPath,
          "--dist-root",
          options.distRoot,
          "--child",
          JSON.stringify({
            id,
            snapshotPath,
            rows: options.rows,
            rounds: options.rounds,
            deltaRows: options.delta,
            mode: options.mode,
            intervalMs: options.intervalMs,
            turnBase: 17,
          }),
        ],
        { stdio: ["pipe", "pipe", "inherit"] },
      );
      const messages = [];
      let waiting;
      let buffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          messages.push(JSON.parse(buffer.slice(0, newline)));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          waiting?.();
        }
      });
      let ended = false;
      const end = () => {
        ended = true;
        waiting?.();
      };
      child.on("error", end);
      const exited = new Promise((done) =>
        child.on("exit", (code) => {
          end();
          done(code);
        }),
      );
      const nextMessage = async () => {
        while (messages.length === 0) {
          // A writer that died before reporting would otherwise strand the run.
          if (ended) throw new Error("a writer process exited before reporting");
          await new Promise((done) => {
            waiting = done;
          });
        }
        waiting = undefined;
        return messages.shift();
      };
      children.push({ child, nextMessage, exited });
    }
    const startedAt = performance.now();
    if (options.mode === "alternate") {
      for (let round = 0; round < options.rounds; round += 1) {
        for (const entry of children) {
          entry.child.stdin.write(`${round}\n`);
          await entry.nextMessage();
        }
      }
      for (const entry of children) entry.child.stdin.write("stop\n");
    }
    const results = [];
    for (const entry of children) results.push(await entry.nextMessage());
    await Promise.all(children.map((entry) => entry.exited));
    const elapsedMs = performance.now() - startedAt;
    const all = results.flatMap((result) => result.writes);
    const report = {
      runtime: typeof Bun === "undefined" ? `node ${process.version}` : `bun ${Bun.version}`,
      mode: options.mode,
      rows: options.rows,
      writers: options.writers,
      rounds: options.rounds,
      deltaRows: options.delta,
      intervalMs: options.mode === "free" ? options.intervalMs : null,
      elapsedMs,
      total: summarize(all),
      perWriter: results.map((result) => ({
        id: result.id,
        writeBytes: result.writeBytes,
        ...summarize(result.writes),
      })),
      // OS-reported bytes written by all writers during the measured writes.
      writeBytes: results.every((result) => result.writeBytes !== null)
        ? results.reduce((sum, result) => sum + result.writeBytes, 0)
        : null,
      finalDatabaseBytes: statSync(join(root, "analytics.sqlite")).size,
      finalWalBytes: walBytes(join(root, "analytics.sqlite")),
    };
    const text = JSON.stringify(report, null, 2);
    if (options.jsonOut) writeFileSync(options.jsonOut, `${text}\n`);
    process.stdout.write(`${text}\n`);
  } finally {
    for (const entry of children) if (entry.child.exitCode === null) entry.child.kill();
    await Promise.all(children.map((entry) => entry.exited));
    if (!process.env.KEEP_CONTENTION_DB) rmSync(root, { recursive: true, force: true });
    else
      process.stderr.write(`kept ${root}
`);
  }
}

const options = parseArgs(process.argv.slice(2));
if (options.child) await runChild(options);
else await runParent(options);
