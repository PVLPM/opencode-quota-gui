import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { UsagePoint } from "../src/contracts/usage.js";
import { usageRunwayIndex, usageRunwayKey, usageRunwayProjection } from "../src/ui/usage-runway.js";
import { HOUR_MS, NOW, percentRow, providerCard } from "./fixtures/gui-ui-fixtures.js";

/**
 * The Usage runway is presentation-only: it reuses the already-loaded quota
 * row's projection, stays suppressed exactly when the card suppresses it, and
 * never invents an endpoint. The chart's latest measured point is the origin.
 */

const CARD_ID = "usage-card";
const ROW_ID = "usage-row";

/** Freezes every nested object, so any write to the loaded payload throws. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}
function lastPoint(endMs: number, remainingPercent = 40): UsagePoint {
  return {
    startMs: endMs - 60_000,
    endMs,
    remainingPercent,
    sampleCount: 1,
    source: "opencode-poll",
  };
}

function cardWith(runway: ReturnType<typeof percentRow>["runway"], resetAtMs = NOW + 3 * HOUR_MS) {
  return providerCard({
    cardId: CARD_ID as never,
    rows: [
      percentRow({
        rowId: ROW_ID as never,
        runway,
        resetAtIso: new Date(resetAtMs).toISOString(),
      }),
    ],
  });
}

describe("usage runway hints", () => {
  it("indexes the loaded card row by account and row, and follows card staleness", () => {
    const card = cardWith({
      kind: "before_reset",
      projectedAtIso: new Date(NOW + 2 * HOUR_MS).toISOString(),
    });
    const index = usageRunwayIndex([card]);
    expect(index.get(usageRunwayKey(CARD_ID, ROW_ID))).toEqual({
      kind: "before_reset",
      projectedAtMs: NOW + 2 * HOUR_MS,
      resetAtMs: NOW + 3 * HOUR_MS,
    });
    expect(usageRunwayIndex([{ ...card, stale: true }]).size).toBe(0);
    expect(usageRunwayIndex([card], { stale: true }).size).toBe(0);
    expect(usageRunwayIndex(undefined).size).toBe(0);
  });

  it("projects an exhaustion before the reset from the latest measured point", () => {
    expect(
      usageRunwayProjection({
        last: lastPoint(NOW),
        hint: {
          kind: "before_reset",
          projectedAtMs: NOW + 2 * HOUR_MS,
          resetAtMs: NOW + 3 * HOUR_MS,
        },
        axis: { startMs: NOW - HOUR_MS, endMs: NOW },
        range: "current",
        nowMs: NOW,
      }),
    ).toEqual({ endMs: NOW + 2 * HOUR_MS, toRemainingPercent: 0 });
  });

  it("draws only a projection that already fits a non-current range", () => {
    const hint = {
      kind: "before_reset" as const,
      projectedAtMs: NOW + 2 * HOUR_MS,
      resetAtMs: NOW + 3 * HOUR_MS,
    };
    expect(
      usageRunwayProjection({
        last: lastPoint(NOW),
        hint,
        axis: { startMs: NOW - 7 * 24 * HOUR_MS, endMs: NOW },
        range: "7d",
        nowMs: NOW,
      }),
    ).toBeUndefined();
    expect(
      usageRunwayProjection({
        last: lastPoint(NOW),
        hint,
        axis: { startMs: NOW - 7 * 24 * HOUR_MS, endMs: NOW + 3 * HOUR_MS },
        range: "7d",
        nowMs: NOW,
      }),
    ).toEqual({ endMs: NOW + 2 * HOUR_MS, toRemainingPercent: 0 });
  });

  it("continues the last reading to the reset for lasts-past-reset rows", () => {
    expect(
      usageRunwayProjection({
        last: lastPoint(NOW, 53),
        hint: {
          kind: "lasts_past_reset",
          resetAtMs: NOW + 3 * HOUR_MS,
          projectedRemainingPercent: 27.69,
        },
        axis: { startMs: NOW - HOUR_MS, endMs: NOW + 3 * HOUR_MS },
        range: "current",
        nowMs: NOW,
      }),
      // The endpoint is the card's own forecast, carried through unchanged: the
      // chart never derives a rate, so the two surfaces cannot disagree.
    ).toEqual({ endMs: NOW + 3 * HOUR_MS, toRemainingPercent: 27.69 });
  });

  it("carries the shared projected level through the index untouched", () => {
    const card = cardWith({
      kind: "lasts_past_reset",
      projectedRemainingPercent: 27.69,
    });
    const hint = usageRunwayIndex([card]).get(usageRunwayKey(CARD_ID, ROW_ID));

    expect(hint).toEqual({
      kind: "lasts_past_reset",
      resetAtMs: NOW + 3 * HOUR_MS,
      projectedRemainingPercent: 27.69,
    });
    expect(
      usageRunwayProjection({
        last: lastPoint(NOW, 53),
        hint,
        axis: { startMs: NOW - HOUR_MS, endMs: NOW + 3 * HOUR_MS },
        range: "current",
        nowMs: NOW,
      })?.toRemainingPercent,
    ).toBe(27.69);
  });

  it("skips a lasts-past-reset row that carries no projected level", () => {
    const row = percentRow({
      rowId: ROW_ID as never,
      resetAtIso: new Date(NOW + 3 * HOUR_MS).toISOString(),
      runway: { kind: "lasts_past_reset" } as never,
    });
    const card = providerCard({ cardId: CARD_ID as never, rows: [row] });

    // A row without the shared value draws no line rather than a flat one.
    expect(usageRunwayIndex([card]).size).toBe(0);
  });

  it("hides a past projection, a passed reset and an absent point", () => {
    const axis = { startMs: NOW - HOUR_MS, endMs: NOW + 4 * HOUR_MS };
    expect(
      usageRunwayProjection({
        last: lastPoint(NOW),
        hint: { kind: "before_reset", projectedAtMs: NOW - 60_000 },
        axis,
        range: "current",
        nowMs: NOW,
      }),
    ).toBeUndefined();
    expect(
      usageRunwayProjection({
        last: lastPoint(NOW),
        hint: {
          kind: "lasts_past_reset",
          resetAtMs: NOW - 60_000,
          projectedRemainingPercent: 30,
        },
        axis,
        range: "current",
        nowMs: NOW,
      }),
    ).toBeUndefined();
    expect(
      usageRunwayProjection({
        last: undefined,
        hint: {
          kind: "lasts_past_reset",
          resetAtMs: NOW + HOUR_MS,
          projectedRemainingPercent: 30,
        },
        axis,
        range: "current",
        nowMs: NOW,
      }),
    ).toBeUndefined();
  });

  it("derives its hint without writing to the loaded card", () => {
    const row = percentRow({
      rowId: ROW_ID as never,
      resetAtIso: new Date(NOW + 3 * HOUR_MS).toISOString(),
      runway: { kind: "before_reset", projectedAtIso: new Date(NOW + 2 * HOUR_MS).toISOString() },
    });
    const card = deepFreeze(providerCard({ cardId: CARD_ID as never, rows: [row] }));

    // A frozen card proves the projection only reads: any annotation would throw.
    const index = usageRunwayIndex([card]);

    expect(index.size).toBe(1);
    expect(index.get(usageRunwayKey(CARD_ID, ROW_ID))).not.toBe(row.runway);
    expect(row.runway).toEqual({
      kind: "before_reset",
      projectedAtIso: new Date(NOW + 2 * HOUR_MS).toISOString(),
    });
  });

  it("stays presentation-only: the module imports types and nothing that stores", () => {
    const source = readFileSync(new URL("../src/ui/usage-runway.ts", import.meta.url), "utf8");

    // No value import means no store, no RPC and no persistence module here.
    expect(source).not.toMatch(/^import\s+(?!type\b)/mu);
    for (const token of ["localStorage", "saveSettings", "rpc", "store"]) {
      expect(source, token).not.toContain(token);
    }
  });
});
