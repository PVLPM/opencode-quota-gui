/**
 * The existing quota cycle must carry genuine measurement identity out of the
 * snapshot without adding DTO fields: provider observation time when supplied,
 * otherwise the provider result's propagated fetch timestamp.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import type { CardId, RowId } from "../src/contracts/identity.js";
import { rowIdForEntry } from "../src/contracts/identity.js";
import { buildProviderScopeCardId } from "../src/gui/identity.js";
import { quotaObservationCycle } from "../src/gui/quota-observation.js";
import { createDashboardReadSource } from "../src/gui/sources.js";
import { updateBillingAccountLinks } from "../src/lib/billing-account-links.js";
import type { QuotaProvider } from "../src/lib/entries.js";
import { markQuotaResultMeasuredAt } from "../src/lib/quota-state.js";
import { DEFAULT_CONFIG, type QuotaToastConfig } from "../src/lib/types.js";
import {
  openUsageStore,
  type UsageSeriesMetadata,
  type UsageStore,
} from "../src/lib/usage-store.js";

const BASE = Date.parse("2026-03-01T00:00:00.000Z");
const ACCOUNTING = {
  resultType: "quota",
  acquisitionMethod: "remote_api",
  ownership: "maintained",
  authority: "provider_reported",
} as const;

function config(): QuotaToastConfig {
  return { ...DEFAULT_CONFIG, enabledProviders: ["alpha"] };
}

const provider = {
  id: "alpha",
  cachePolicy: { kind: "account-neutral" },
  isAvailable: async () => true,
  fetch: async () => ({ attempted: true, entries: [], errors: [] }),
} as unknown as QuotaProvider;

async function cycleFor(observedAtIso?: string) {
  const entry = {
    accounting: { ...ACCOUNTING, ...(observedAtIso !== undefined ? { observedAtIso } : {}) },
    semantic: { metric: { kind: "window", window: "five_hour" }, prominence: "primary" },
    name: "5h",
    percentRemaining: 70,
  };
  const result = markQuotaResultMeasuredAt({ attempted: true, entries: [entry], errors: [] }, BASE);
  const source = createDashboardReadSource({
    client: {} as never,
    workspaceRoot: process.cwd(),
    loadConfig: async () => config(),
    providers: [provider],
    collectProviderResults: async () => [{ providerId: "alpha", result }],
  });
  const snapshot = await source.quota();
  return quotaObservationCycle(snapshot);
}

describe("quota cycle measurement identity", () => {
  it("maps the provider result fetch timestamp to the card", async () => {
    const cycle = await cycleFor();
    expect(cycle?.providerIds).toEqual(["alpha"]);
    expect(cycle?.intervalMs).toBe(DEFAULT_CONFIG.minIntervalMs);
    expect(cycle?.attemptedAtMs).toBeTypeOf("number");
    expect(cycle?.measuredAtByCard.get(buildProviderScopeCardId("alpha"))).toBe(BASE);
  });

  it("prefers a provider-supplied accounting observation time", async () => {
    const observedAt = new Date(BASE - 5_000).toISOString();
    const cycle = await cycleFor(observedAt);
    expect(cycle?.measuredAtByCard.get(buildProviderScopeCardId("alpha"))).toBe(BASE - 5_000);
  });

  it("carries reset precision and percent-row capacity outside the DTO", async () => {
    const entry = {
      accounting: ACCOUNTING,
      semantic: {
        metric: { kind: "window" as const, window: "five_hour" as const },
        prominence: "primary" as const,
      },
      name: "5h",
      percentRemaining: 70,
      resetTimeIso: new Date(BASE + 60 * 60_000).toISOString(),
      resetPrecision: "estimated" as const,
      basis: {
        limit: {
          quantity: { decimal: "100", unit: { kind: "count" as const, unit: "request" as const } },
          authority: "provider_reported" as const,
        },
      },
    };
    const result = markQuotaResultMeasuredAt(
      { attempted: true, entries: [entry], errors: [] },
      BASE,
    );
    const source = createDashboardReadSource({
      client: {} as never,
      workspaceRoot: process.cwd(),
      loadConfig: async () => config(),
      providers: [provider],
      collectProviderResults: async () => [{ providerId: "alpha", result }],
    });
    const snapshot = await source.quota();
    const cycle = quotaObservationCycle(snapshot);
    const cardId = buildProviderScopeCardId("alpha");
    const rowId = rowIdForEntry(cardId, entry);
    expect(cycle?.resetPrecisionByRow?.get(rowId)).toBe("estimated");
    expect(cycle?.capacityKeyByRow?.get(rowId)).toContain(
      'limit:100:{"kind":"count","unit":"request"}',
    );
    // The projected row still carries no provider-specific evidence fields.
    const row = snapshot.providers.cards[0]?.rows[0];
    expect(row).not.toHaveProperty("resetPrecision");
    expect(row).not.toHaveProperty("basis");
  });
});

describe("usage presentation links", () => {
  it("reads the persisted billing links before the first quota cycle", async () => {
    const root = await mkdtemp(join(tmpdir(), "ocq-usage-source-links-"));
    try {
      vi.stubEnv("XDG_STATE_HOME", root);
      const storePath = join(root, "usage-history.sqlite");
      const shown = `alpha:${"a".repeat(64)}` as CardId;
      const duplicate = `alpha:${"b".repeat(64)}` as CardId;
      const shownRow = `${shown}#named:Vibe budget|budget:percent` as RowId;
      const duplicateRow = `${duplicate}#named:Vibe budget|budget:percent` as RowId;
      const atMs = BASE - 60_000;
      const series = (cardId: CardId, rowId: RowId): UsageSeriesMetadata => ({
        rowId,
        cardId,
        rowKey: rowId.split("#")[1] ?? "row",
        providerId: "alpha",
        providerLabel: "Alpha",
        label: "Vibe",
        metricJson: JSON.stringify({ kind: "named", name: "Vibe budget" }),
        measurement: "provider-observed",
        source: "opencode-poll",
      });
      const store: UsageStore = await openUsageStore(storePath);
      try {
        store.recordCycle({
          collectorRunId: "run-1",
          collectorSessionId: "session-1",
          intervalMs: 60_000,
          observedCards: [
            { cardId: shown, providerId: "alpha", atMs },
            { cardId: duplicate, providerId: "alpha", atMs },
          ],
          providerIds: ["alpha"],
          samples: [
            { series: series(shown, shownRow), remainingPercent: 57.5, measuredAtMs: atMs },
            { series: series(duplicate, duplicateRow), remainingPercent: 57.5, measuredAtMs: atMs },
          ],
          interruptions: [],
          nowMs: atMs,
        });
      } finally {
        store.close();
      }
      await updateBillingAccountLinks(
        () => ({ links: new Map([[duplicate, shown]]), value: undefined }),
        join(root, "opencode", "opencode-quota-gui", "billing-account-links.json"),
      );

      const source = createDashboardReadSource({
        client: {} as never,
        workspaceRoot: process.cwd(),
        loadConfig: async () => config(),
        providers: [provider],
        collectProviderResults: async () => [],
        usageStorePath: storePath,
      });
      if (!source.usage) throw new Error("expected a usage read");
      // No quota read at all: the first cycle has not run, so only the link knows.
      const snapshot = await source.usage({ range: "lifetime" });
      expect(snapshot.accounts.map((account) => account.accountKey)).toEqual([shown]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
