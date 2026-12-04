import { describe, expect, it } from "vitest";
import type { UsagePoint } from "../src/contracts/usage.js";
import { buildProviderCards } from "../src/gui/provider-cards.js";
import type { QuotaPercentEntry } from "../src/lib/entries.js";
import { buildFixedWindowEvidence } from "../src/lib/quota-exhaustion-projection.js";
import { formatRunway } from "../src/ui/format.js";
import { buildUsageStepGeometry } from "../src/ui/usage-chart-geometry.js";
import { usageRunwayIndex, usageRunwayKey, usageRunwayProjection } from "../src/ui/usage-runway.js";

/**
 * One forecast, two surfaces. The Quota card row and the Usage chart must carry
 * the same numbers, because the chart draws the card's own projection and
 * derives no rate of its own.
 */

const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;

// The owner's 5h evening: started 19:10, resets 00:10, 53% left at 22:25.
const RESET_MS = Date.parse("2026-12-05T00:10:00.000Z");
const OBSERVED_MS = Date.parse("2026-12-04T22:25:00.000Z");
const RESET_ISO = new Date(RESET_MS).toISOString();
/** The projected remaining percent at the reset: 53 − 14.46 pp/h × 1.75 h. */
const PROJECTED_AT_RESET = 27.692307692307693;

function ownerEntry(): QuotaPercentEntry {
  const fixedWindow = buildFixedWindowEvidence({
    durationMs: 5 * HOUR_MS,
    resetTimeIso: RESET_ISO,
    observedAtMs: OBSERVED_MS,
  });
  if (fixedWindow === undefined) throw new Error("expected fixed-window evidence");
  return {
    accounting: {
      resultType: "quota",
      acquisitionMethod: "remote_api",
      ownership: "maintained",
      authority: "provider_reported",
      observedAtIso: new Date(OBSERVED_MS).toISOString(),
    },
    name: "Five hour window",
    label: "5h:",
    percentRemaining: 53,
    resetTimeIso: RESET_ISO,
    fixedWindow,
  };
}

function ownerCard() {
  const [card] = buildProviderCards({
    probes: [
      { providerId: "openai", result: { attempted: true, entries: [ownerEntry()], errors: [] } },
    ],
    preferences: { accountingDetail: "summary" },
    nowMs: OBSERVED_MS,
  });
  if (card === undefined) throw new Error("expected a quota card");
  return card;
}

describe("shared runway forecast parity", () => {
  it("gives the quota row and the usage chart the same projected level", () => {
    const card = ownerCard();
    const row = card.rows[0];
    if (row?.runway?.kind !== "lasts_past_reset") {
      throw new Error(`expected lasts_past_reset, got ${JSON.stringify(row?.runway)}`);
    }

    // The Quota tab: one forecast, with the level it reaches at the reset.
    expect(row.runway.projectedRemainingPercent).toBeCloseTo(PROJECTED_AT_RESET, 6);
    expect(formatRunway(row.runway, OBSERVED_MS)).toBe("Projected to last until reset (~28% left)");

    // The Usage chart reads that same row through the shared index.
    const hint = usageRunwayIndex([card]).get(usageRunwayKey(card.cardId, row.rowId));
    const axis = { startMs: RESET_MS - 5 * HOUR_MS, endMs: RESET_MS };
    const last: UsagePoint = {
      startMs: OBSERVED_MS - MINUTE_MS,
      endMs: OBSERVED_MS,
      remainingPercent: 53,
      sampleCount: 1,
      source: "opencode-poll",
    };
    const projection = usageRunwayProjection({
      last,
      hint,
      axis,
      range: "current",
      nowMs: OBSERVED_MS,
    });

    expect(projection?.endMs).toBe(RESET_MS);
    expect(projection?.toRemainingPercent).toBe(row.runway.projectedRemainingPercent);

    // And the chart draws exactly that endpoint, falling from the reading.
    const geometry = buildUsageStepGeometry({
      axis,
      plot: { left: 0, top: 0, width: 500, height: 100, right: 500, bottom: 100 },
      mode: "remaining",
      timeZone: "UTC",
      points: [last],
      links: [],
      intervals: [],
      historyEndMs: OBSERVED_MS,
      ...(projection === undefined
        ? {}
        : {
            projection: {
              fromMs: last.endMs,
              fromRemainingPercent: 53,
              toMs: projection.endMs,
              toRemainingPercent: projection.toRemainingPercent,
            },
          }),
    });

    expect(geometry.projectionEnd).toEqual({
      x: geometry.xForMs(RESET_MS),
      y: geometry.yForPercent(row.runway.projectedRemainingPercent),
    });
    expect(geometry.projectionEnd?.y).toBeGreaterThan(geometry.yForPercent(53));
  });

  it("keeps a zero-burn window flat at the level it already has", () => {
    const entry: QuotaPercentEntry = { ...ownerEntry(), percentRemaining: 100 };
    const [card] = buildProviderCards({
      probes: [{ providerId: "openai", result: { attempted: true, entries: [entry], errors: [] } }],
      preferences: { accountingDetail: "summary" },
      nowMs: OBSERVED_MS,
    });
    const row = card?.rows[0];
    if (row?.runway?.kind !== "lasts_past_reset") {
      throw new Error(`expected lasts_past_reset, got ${JSON.stringify(row?.runway)}`);
    }

    expect(row.runway.projectedRemainingPercent).toBe(100);
    expect(formatRunway(row.runway, OBSERVED_MS)).toBe(
      "Projected to last until reset (~100% left)",
    );
  });
});
