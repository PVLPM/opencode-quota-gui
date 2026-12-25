/**
 * The provider-card pace projection and its additive DTO contract: one shared
 * elapsed-share value per percent row, carried only when the window is known.
 */
import { describe, expect, it } from "vitest";
import type { ProviderCard, QuotaCardRow, QuotaSnapshot } from "../src/contracts/dashboard.js";
import { isQuotaSnapshot } from "../src/contracts/dto-guards.js";
import { buildProviderCards, type ProviderCardPreferences } from "../src/gui/provider-cards.js";
import type {
  AccountingResultType,
  FixedWindowProjectionEvidence,
  QuotaPercentEntry,
  QuotaToastEntry,
} from "../src/lib/entries.js";
import { DashboardError, parseQuotaSnapshot } from "../src/ui/dashboard-client.js";
import { paceMarkerPercent } from "../src/ui/quota-semantics.js";

const NOW = Date.UTC(2026, 9, 18, 12, 0, 0);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const SUMMARY: ProviderCardPreferences = { accountingDetail: "summary" };

const TEST_ACCOUNTING = {
  resultType: "quota" satisfies AccountingResultType,
  acquisitionMethod: "remote_api" as const,
  ownership: "maintained" as const,
  authority: "provider_reported" as const,
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function percentEntry(overrides: Partial<QuotaPercentEntry> = {}): QuotaPercentEntry {
  return {
    kind: "percent",
    name: "Window",
    percentRemaining: 50,
    accounting: TEST_ACCOUNTING,
    semantic: { metric: { kind: "window", window: "five_hour" }, prominence: "primary" },
    ...overrides,
  };
}

function rowsFor(entries: QuotaToastEntry[], nowMs = NOW): QuotaCardRow[] {
  return (
    buildProviderCards({
      probes: [{ providerId: "synthetic", result: { attempted: true, entries, errors: [] } }],
      preferences: SUMMARY,
      nowMs,
    })[0]?.rows ?? []
  );
}

describe("provider card pace projection", () => {
  it("maps elapsed-window pace onto percent rows from fixed evidence or typed length", () => {
    const fixedEnd = NOW + 2 * HOUR_MS;
    const fixed: FixedWindowProjectionEvidence = {
      kind: "fixed_window",
      startedAtIso: iso(NOW - 2 * HOUR_MS),
      observedAtIso: iso(NOW - HOUR_MS),
      endsAtIso: iso(fixedEnd),
      fullReset: true,
    };
    const rows = rowsFor([
      percentEntry({
        resetTimeIso: iso(fixedEnd),
        fixedWindow: fixed,
        semantic: { metric: { kind: "window", window: "year" }, prominence: "primary" },
      }),
      percentEntry({
        name: "Weekly",
        resetTimeIso: iso(NOW + DAY_MS),
        semantic: { metric: { kind: "window", window: "week" }, prominence: "primary" },
      }),
      percentEntry({
        name: "Monthly",
        resetTimeIso: iso(Date.UTC(2026, 10, 1, 0, 0, 0)),
        semantic: { metric: { kind: "window", window: "month" }, prominence: "primary" },
      }),
    ]);
    expect(rows[0]?.pacePercent).toBeCloseTo(50);
    expect(rows[1]?.pacePercent).toBeCloseTo(600 / 7);
    expect(rows[2]?.pacePercent).toBeCloseTo(
      ((NOW - Date.UTC(2026, 9, 1)) / (Date.UTC(2026, 10, 1) - Date.UTC(2026, 9, 1))) * 100,
    );
  });

  it("omits pace on rows without a percentage, known window or future reset", () => {
    const rows = rowsFor([
      percentEntry({
        name: "Yearly",
        resetTimeIso: iso(NOW + DAY_MS),
        semantic: { metric: { kind: "window", window: "year" }, prominence: "primary" },
      }),
      percentEntry({ name: "No reset", resetTimeIso: undefined }),
      percentEntry({
        name: "Expired",
        resetTimeIso: iso(NOW - HOUR_MS),
        semantic: { metric: { kind: "window", window: "week" }, prominence: "primary" },
      }),
      percentEntry({
        name: "Named",
        resetTimeIso: iso(NOW + HOUR_MS),
        semantic: { metric: { kind: "named", name: "Budget" }, prominence: "primary" },
      }),
      {
        kind: "value",
        name: "Balance",
        value: "$10",
        resetTimeIso: iso(NOW + 2 * HOUR_MS),
        accounting: TEST_ACCOUNTING,
      },
    ]);
    for (const row of rows) expect(row).not.toHaveProperty("pacePercent");
  });
});

describe("quota row pace DTO contract", () => {
  const row: QuotaCardRow = {
    rowId: "synthetic:card#window:five_hour|quota:percent" as QuotaCardRow["rowId"],
    label: "5h",
    kind: "percent",
    resultType: "quota",
    percentRemaining: 62,
    percentUsed: 38,
    pacePercent: 25,
  };

  const card: ProviderCard = {
    cardId: "synthetic:card" as ProviderCard["cardId"],
    providerId: "synthetic",
    providerLabel: "Synthetic",
    labelSource: "provider",
    rows: [row],
    errors: [],
  };

  function snapshotWithRow(overrides: Partial<QuotaCardRow> = {}): QuotaSnapshot {
    return {
      generatedAtMs: NOW,
      stale: false,
      timeZone: "UTC",
      providers: {
        cards: [{ ...card, rows: [{ ...row, ...overrides }] }],
        enabledProviders: "auto",
        polledAtMs: NOW,
      },
    };
  }

  it("accepts an absent or valid pace percent and rejects malformed values", () => {
    expect(isQuotaSnapshot(snapshotWithRow())).toBe(true);
    const { pacePercent: _omitted, ...withoutPace } = row;
    expect(
      isQuotaSnapshot({
        ...snapshotWithRow(),
        providers: { ...snapshotWithRow().providers, cards: [{ ...card, rows: [withoutPace] }] },
      }),
    ).toBe(true);

    const malformed = [
      { pacePercent: "25" as unknown as number },
      { pacePercent: Number.NaN },
      { pacePercent: -1 },
      { pacePercent: 101 },
    ];
    for (const override of malformed) {
      expect(isQuotaSnapshot(snapshotWithRow(override)), JSON.stringify(override)).toBe(false);
    }
  });

  it("carries the pace field through the browser snapshot decoder and rejects out-of-range values", () => {
    const parsed = parseQuotaSnapshot(snapshotWithRow() as never);
    expect(parsed.providers.cards[0]?.rows[0]?.pacePercent).toBe(25);

    const { pacePercent: _omitted, ...withoutPace } = row;
    const absent = parseQuotaSnapshot({
      ...snapshotWithRow(),
      providers: { ...snapshotWithRow().providers, cards: [{ ...card, rows: [withoutPace] }] },
    } as never);
    expect(absent.providers.cards[0]?.rows[0]).not.toHaveProperty("pacePercent");

    expect(() => parseQuotaSnapshot(snapshotWithRow({ pacePercent: 120 }) as never)).toThrow(
      DashboardError,
    );
    expect(() => parseQuotaSnapshot(snapshotWithRow({ pacePercent: -5 }) as never)).toThrow(
      DashboardError,
    );
  });

  it("orients the mark to the percent mode's bar", () => {
    expect(paceMarkerPercent(25, "used")).toBe(25);
    expect(paceMarkerPercent(25, "remaining")).toBe(75);
    expect(paceMarkerPercent(-5, "used")).toBe(0);
    expect(paceMarkerPercent(120, "remaining")).toBe(0);
    expect(paceMarkerPercent(120, "used")).toBe(100);
    expect(paceMarkerPercent(Number.NaN, "used")).toBeUndefined();
  });
});
