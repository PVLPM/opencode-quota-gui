import { describe, expect, it } from "vitest";
import type { FixedWindowProjectionEvidence, QuotaRunwayProjection } from "../src/lib/entries.js";
import {
  buildFixedWindowEvidence,
  compareQuotaRunwayUrgency,
  formatQuotaRunway,
  isFixedWindowProjectionEvidence,
  projectQuotaRunway,
} from "../src/lib/quota-exhaustion-projection.js";

const START = Date.parse("2026-09-09T00:00:00.000Z");
const OBSERVED = Date.parse("2026-09-09T01:30:00.000Z");
const RESET = Date.parse("2026-09-09T05:00:00.000Z");

function evidence(
  overrides: Partial<FixedWindowProjectionEvidence> = {},
): FixedWindowProjectionEvidence {
  return {
    kind: "fixed_window",
    startedAtIso: new Date(START).toISOString(),
    observedAtIso: new Date(OBSERVED).toISOString(),
    endsAtIso: new Date(RESET).toISOString(),
    fullReset: true,
    ...overrides,
  };
}

/** The projected level at the reset, asserting that the kind is the one that has it. */
function projectedRemaining(projection: QuotaRunwayProjection | null): number {
  if (projection?.kind !== "lasts_past_reset") {
    throw new Error(`expected lasts_past_reset, got ${JSON.stringify(projection)}`);
  }
  return projection.projectedRemainingPercent;
}

describe("shared fixed-window evidence builder", () => {
  const DURATION_MS = RESET - START;
  const RESET_ISO = new Date(RESET).toISOString();

  it("derives the window start from the known duration and reset time", () => {
    const built = buildFixedWindowEvidence({
      durationMs: DURATION_MS,
      resetTimeIso: RESET_ISO,
      observedAtMs: OBSERVED,
    });

    expect(built).toEqual(evidence());
    expect(
      projectQuotaRunway({
        percentRemaining: 55,
        fixedWindow: built,
        resetTimeIso: RESET_ISO,
        nowMs: OBSERVED,
      }),
    ).not.toBeNull();
  });

  it("returns nothing when the observation falls outside the derived window", () => {
    const base = { durationMs: DURATION_MS, resetTimeIso: RESET_ISO };

    expect(buildFixedWindowEvidence({ ...base, observedAtMs: START })).toBeUndefined();
    expect(buildFixedWindowEvidence({ ...base, observedAtMs: RESET })).toBeUndefined();
    expect(buildFixedWindowEvidence({ ...base, observedAtMs: RESET + 1 })).toBeUndefined();
  });

  it("returns nothing for missing, malformed, or non-positive inputs", () => {
    expect(
      buildFixedWindowEvidence({
        durationMs: DURATION_MS,
        resetTimeIso: undefined,
        observedAtMs: OBSERVED,
      }),
    ).toBeUndefined();
    expect(
      buildFixedWindowEvidence({
        durationMs: DURATION_MS,
        resetTimeIso: "not-a-date",
        observedAtMs: OBSERVED,
      }),
    ).toBeUndefined();
    expect(
      buildFixedWindowEvidence({ durationMs: 0, resetTimeIso: RESET_ISO, observedAtMs: OBSERVED }),
    ).toBeUndefined();
    expect(
      buildFixedWindowEvidence({
        durationMs: Number.NaN,
        resetTimeIso: RESET_ISO,
        observedAtMs: OBSERVED,
      }),
    ).toBeUndefined();
  });
});

describe("fixed-window quota runway projection", () => {
  it("uses average usage since the fixed window began and formats exact typography", () => {
    const projection = projectQuotaRunway({
      percentRemaining: 55,
      fixedWindow: evidence(),
      resetTimeIso: new Date(RESET).toISOString(),
      nowMs: OBSERVED,
    });

    expect(projection).toEqual({
      kind: "before_reset",
      projectedAtIso: "2026-09-09T03:20:00.000Z",
    });
    expect(formatQuotaRunway(projection ?? undefined, OBSERVED)).toBe("≈ 1h 50m");
  });

  it("rounds a partial minute up and emits only useful spaced duration units", () => {
    expect(
      formatQuotaRunway(
        { kind: "before_reset", projectedAtIso: new Date(OBSERVED + 60_001).toISOString() },
        OBSERVED,
      ),
    ).toBe("≈ 2m");
    expect(
      formatQuotaRunway(
        { kind: "before_reset", projectedAtIso: new Date(OBSERVED + 60 * 60_000).toISOString() },
        OBSERVED,
      ),
    ).toBe("≈ 1h");
    expect(
      formatQuotaRunway(
        {
          kind: "before_reset",
          projectedAtIso: new Date(OBSERVED + (24 * 60 + 2) * 60_000).toISOString(),
        },
        OBSERVED,
      ),
    ).toBe("≈ 1d 2m");
  });

  it("keeps a window with no burn flat at its current level", () => {
    expect(
      projectQuotaRunway({
        percentRemaining: 100,
        fixedWindow: evidence(),
        resetTimeIso: new Date(RESET).toISOString(),
        nowMs: OBSERVED,
      }),
    ).toEqual({ kind: "lasts_past_reset", projectedRemainingPercent: 100 });
    expect(
      formatQuotaRunway({ kind: "lasts_past_reset", projectedRemainingPercent: 100 }, OBSERVED),
    ).toBe("lasts past reset");
  });

  it("carries the average burn to the reset when it does not exhaust first", () => {
    // 20 pp spent over 1.5 h is 13.33 pp/h; the 3.5 h left to the reset spends 46.67 pp.
    const projection = projectQuotaRunway({
      percentRemaining: 80,
      fixedWindow: evidence(),
      resetTimeIso: new Date(RESET).toISOString(),
      nowMs: OBSERVED,
    });

    expect(projectedRemaining(projection)).toBeCloseTo(80 - (20 / 1.5) * 3.5, 6);
  });

  it("projects the owner's 5h evening reading to its level at the reset", () => {
    // Started 19:10, resets 00:10, 53% left at 22:25: 47 pp over 3.25 h is
    // 14.46 pp/h, so the 1.75 h left to the reset spends 25.31 pp more.
    const start = Date.parse("2026-12-04T19:10:00.000Z");
    const observed = Date.parse("2026-12-04T22:25:00.000Z");
    const reset = Date.parse("2026-12-05T00:10:00.000Z");
    const projection = projectQuotaRunway({
      percentRemaining: 53,
      fixedWindow: {
        kind: "fixed_window",
        startedAtIso: new Date(start).toISOString(),
        observedAtIso: new Date(observed).toISOString(),
        endsAtIso: new Date(reset).toISOString(),
        fullReset: true,
      },
      resetTimeIso: new Date(reset).toISOString(),
      nowMs: observed,
    });

    const projected = projectedRemaining(projection);
    expect(projected).toBeCloseTo(27.69, 2);
    // The line drops from the reading toward the reset; it is not flat at 53%.
    expect(projected).toBeLessThan(53);
  });

  it("projects zero, never a negative, at a reset the window reaches exactly", () => {
    // 70% left with 3.5 h to run at 20 pp/h exhausts exactly at the reset.
    const projection = projectQuotaRunway({
      percentRemaining: 70,
      fixedWindow: evidence(),
      resetTimeIso: new Date(RESET).toISOString(),
      nowMs: OBSERVED,
    });

    expect(projection).toEqual({ kind: "lasts_past_reset", projectedRemainingPercent: 0 });
    // `toBe` compares with Object.is, so a negative zero would fail here.
    expect(projectedRemaining(projection)).toBe(0);
  });

  it("clamps every projection into 0..100", () => {
    const resetTimeIso = new Date(RESET).toISOString();
    for (const percentRemaining of [100, 99.999, 80, 70, 1, 0, -10, 101]) {
      const projection = projectQuotaRunway({
        percentRemaining,
        fixedWindow: evidence(),
        resetTimeIso,
        nowMs: OBSERVED,
      });
      if (projection?.kind !== "lasts_past_reset") {
        // Above 100% remaining is refused; anything else may legitimately
        // exhaust before the reset and so carry no level at it.
        expect(projection === null || projection.kind === "before_reset").toBe(true);
        continue;
      }
      expect(projection.projectedRemainingPercent).toBeGreaterThanOrEqual(0);
      expect(projection.projectedRemainingPercent).toBeLessThanOrEqual(100);
      expect(Number.isFinite(projection.projectedRemainingPercent)).toBe(true);
    }
  });

  it("treats exhausted and over-quota rows as already exhausted", () => {
    for (const percentRemaining of [0, -10]) {
      const projection = projectQuotaRunway({
        percentRemaining,
        fixedWindow: evidence(),
        resetTimeIso: new Date(RESET).toISOString(),
        nowMs: OBSERVED,
      });
      expect(projection?.kind).toBe("before_reset");
      expect(formatQuotaRunway(projection ?? undefined, OBSERVED)).toBe("≈ 0m");
    }
  });

  it("omits non-finite, over-100, missing, malformed, zero-elapsed, and stale inputs", () => {
    const resetTimeIso = new Date(RESET).toISOString();
    expect(
      projectQuotaRunway({
        percentRemaining: Number.NaN,
        fixedWindow: evidence(),
        resetTimeIso,
        nowMs: OBSERVED,
      }),
    ).toBeNull();
    expect(
      projectQuotaRunway({
        percentRemaining: 101,
        fixedWindow: evidence(),
        resetTimeIso,
        nowMs: OBSERVED,
      }),
    ).toBeNull();
    expect(projectQuotaRunway({ percentRemaining: 50, resetTimeIso, nowMs: OBSERVED })).toBeNull();
    expect(
      projectQuotaRunway({
        percentRemaining: 50,
        fixedWindow: evidence({ startedAtIso: "bad" }),
        resetTimeIso,
        nowMs: OBSERVED,
      }),
    ).toBeNull();
    expect(
      projectQuotaRunway({
        percentRemaining: 50,
        fixedWindow: evidence({ startedAtIso: new Date(OBSERVED).toISOString() }),
        resetTimeIso,
        nowMs: OBSERVED,
      }),
    ).toBeNull();
    expect(
      projectQuotaRunway({
        percentRemaining: 50,
        fixedWindow: evidence(),
        resetTimeIso,
        nowMs: RESET,
      }),
    ).toBeNull();
  });

  it("requires exact keys, a full reset, chronological timestamps, and reset agreement", () => {
    const resetTimeIso = new Date(RESET).toISOString();
    expect(isFixedWindowProjectionEvidence(evidence(), resetTimeIso)).toBe(true);
    expect(isFixedWindowProjectionEvidence({ ...evidence(), extra: true }, resetTimeIso)).toBe(
      false,
    );
    expect(isFixedWindowProjectionEvidence({ ...evidence(), fullReset: false }, resetTimeIso)).toBe(
      false,
    );
    expect(
      isFixedWindowProjectionEvidence(
        evidence({ observedAtIso: new Date(START).toISOString() }),
        resetTimeIso,
      ),
    ).toBe(false);
    expect(isFixedWindowProjectionEvidence(evidence(), "2026-09-09T06:00:00.000Z")).toBe(false);
  });

  it("orders exhausted, before-reset, shortest runway, past-reset, then unsupported", () => {
    const exhausted = {
      kind: "before_reset",
      projectedAtIso: new Date(OBSERVED - 1).toISOString(),
    } as const;
    const soon = {
      kind: "before_reset",
      projectedAtIso: new Date(OBSERVED + 60_000).toISOString(),
    } as const;
    const later = {
      kind: "before_reset",
      projectedAtIso: new Date(OBSERVED + 120_000).toISOString(),
    } as const;
    const pastReset = { kind: "lasts_past_reset", projectedRemainingPercent: 40 } as const;
    const values = [undefined, later, pastReset, soon, exhausted];
    values.sort((left, right) => compareQuotaRunwayUrgency(left, right, OBSERVED));
    expect(values).toEqual([exhausted, soon, later, pastReset, undefined]);
  });
});
