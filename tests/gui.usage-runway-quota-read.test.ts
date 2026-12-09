import { describe, expect, it } from "vitest";
import type { QuotaSnapshot } from "../src/contracts/dashboard.js";
import { createGuiLogger } from "../src/gui/log.js";
import { createSnapshotService, type SnapshotSource } from "../src/gui/snapshot-service.js";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const logger = createGuiLogger({ sink: () => {} });

function quotaSnapshot(): QuotaSnapshot {
  return {
    generatedAtMs: NOW,
    stale: false,
    timeZone: "UTC",
    providers: { cards: [], enabledCards: "auto", enabledProviders: "auto", polledAtMs: NOW },
  } as unknown as QuotaSnapshot;
}

/**
 * Usage's runway borrows the shared quota payload with an ordinary (passive)
 * read. On the server that read must join the host's primed quota cycle or be
 * served from the snapshot cache; it never starts a provider cycle of its own.
 */
describe("the Usage runway quota read on a cold host", () => {
  it("joins the primed cycle and then reads the cache, never a cycle of its own", async () => {
    const cycles: { refresh: boolean }[] = [];
    let settle: ((snapshot: QuotaSnapshot) => void) | undefined;
    const source: SnapshotSource = {
      home: async () => {
        throw new Error("unused");
      },
      project: async () => {
        throw new Error("unused");
      },
      session: async () => {
        throw new Error("unused");
      },
      quota: (input) => {
        cycles.push({ refresh: input?.refresh === true });
        return new Promise<QuotaSnapshot>((resolve) => {
          settle = resolve;
        });
      },
    };
    const service = createSnapshotService({
      source,
      analyticsIntervalMs: 600_000,
      quotaIntervalMs: 600_000,
      now: () => NOW,
      logger,
    });
    // Exactly what the host does at startup (lifecycle.ts): a host-lifetime
    // quota viewer and one priming read.
    const viewer = service.addScopedViewer("quota");
    const primed = service.quota();

    // A cold /usage navigation arrives while no quota snapshot is cached yet.
    const usageRead = service.quota();
    expect(cycles).toEqual([{ refresh: false }]);

    settle?.(quotaSnapshot());
    await Promise.all([primed, usageRead]);

    // A later Usage mount is served from the cache.
    await service.quota();
    expect(cycles).toEqual([{ refresh: false }]);

    viewer.release();
    service.close();
  });
});
