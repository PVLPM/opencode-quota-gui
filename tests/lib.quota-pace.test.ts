/**
 * The pace of a quota percentage row: the share of its window already elapsed
 * when the window's evidence is trustworthy. Pure values in, percent out.
 */
import { describe, expect, it } from "vitest";
import type {
  AccountingResultType,
  FixedWindowProjectionEvidence,
  QuotaPercentEntry,
  QuotaToastEntry,
} from "../src/lib/entries.js";
import { pacePercentOf } from "../src/lib/quota-pace.js";

const NOW = Date.UTC(2026, 9, 18, 12, 0, 0);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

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

const WINDOW_START = NOW - 2 * HOUR_MS;
const WINDOW_END = NOW + 2 * HOUR_MS;

function fixedWindow(
  overrides: Partial<FixedWindowProjectionEvidence> = {},
): FixedWindowProjectionEvidence {
  return {
    kind: "fixed_window",
    startedAtIso: iso(WINDOW_START),
    observedAtIso: iso(NOW - HOUR_MS),
    endsAtIso: iso(WINDOW_END),
    fullReset: true,
    ...overrides,
  };
}

describe("quota pace evidence", () => {
  it("reads the elapsed share from valid fixed-window evidence, even without a fixed typed length", () => {
    // A month typed window has no fixed length, so the observed fixed window is
    // the only trustworthy span.
    const entry = percentEntry({
      resetTimeIso: iso(WINDOW_END),
      fixedWindow: fixedWindow(),
      semantic: { metric: { kind: "window", window: "month" }, prominence: "primary" },
    });
    expect(pacePercentOf(entry, NOW)).toBeCloseTo(50);
    expect(pacePercentOf(entry, NOW + HOUR_MS)).toBeCloseTo(75);

    // The mark needs the instant inside the window, strictly.
    expect(pacePercentOf(entry, WINDOW_START)).toBeUndefined();
    expect(pacePercentOf(entry, WINDOW_END)).toBeUndefined();
    expect(pacePercentOf(entry, WINDOW_END + 1)).toBeUndefined();
  });

  it("keeps valid fixed-window evidence authoritative when now is before its start", () => {
    // The typed week length would have made now elapsed, but the valid evidence
    // says this window has not started; no guessed fallback may overrule it.
    const futureStart = NOW + HOUR_MS;
    const futureEnd = NOW + 2 * DAY_MS;
    const entry = percentEntry({
      resetTimeIso: iso(futureEnd),
      fixedWindow: fixedWindow({
        startedAtIso: iso(futureStart),
        observedAtIso: iso(futureStart + MINUTE_MS),
        endsAtIso: iso(futureEnd),
      }),
      semantic: { metric: { kind: "window", window: "week" }, prominence: "primary" },
    });
    expect(pacePercentOf(entry, NOW)).toBeUndefined();
  });

  it("falls back to the typed window's fixed length when no valid fixed window is present", () => {
    const cases = [
      ["hour", iso(NOW + 15 * MINUTE_MS), 75],
      ["five_hour", iso(NOW + 2 * HOUR_MS), 60],
      ["day", iso(NOW + 6 * HOUR_MS), 75],
      ["week", iso(NOW + DAY_MS), 600 / 7],
    ] as const;
    for (const [window, resetTimeIso, expected] of cases) {
      const entry = percentEntry({
        resetTimeIso,
        semantic: { metric: { kind: "window", window }, prominence: "primary" },
      });
      expect(pacePercentOf(entry, NOW), window).toBeCloseTo(expected);
    }

    // An invalid fixed window is not evidence, so the typed fallback reads.
    const mismatched = percentEntry({
      resetTimeIso: iso(NOW + 2 * HOUR_MS),
      fixedWindow: fixedWindow({ endsAtIso: iso(NOW + 3 * HOUR_MS) }),
      semantic: { metric: { kind: "window", window: "five_hour" }, prominence: "primary" },
    });
    expect(pacePercentOf(mismatched, NOW)).toBeCloseTo(60);
  });

  it("does not guess a length for windows without a fixed one", () => {
    for (const window of ["month", "year", "rpm", "mcp", "code_review"] as const) {
      const entry = percentEntry({
        resetTimeIso: iso(NOW + DAY_MS),
        semantic: { metric: { kind: "window", window }, prominence: "primary" },
      });
      expect(pacePercentOf(entry, NOW), window).toBeUndefined();
    }
  });

  it("hides the mark without a percentage, a future reset or a typed window", () => {
    const withReset = { resetTimeIso: iso(NOW + 2 * HOUR_MS) };
    expect(pacePercentOf(percentEntry({ resetTimeIso: undefined }), NOW)).toBeUndefined();
    expect(pacePercentOf(percentEntry({ resetTimeIso: "not-a-date" }), NOW)).toBeUndefined();
    expect(
      pacePercentOf(
        percentEntry({
          resetTimeIso: iso(NOW),
          semantic: { metric: { kind: "window", window: "week" }, prominence: "primary" },
        }),
        NOW,
      ),
    ).toBeUndefined();
    expect(pacePercentOf(percentEntry({ resetTimeIso: iso(NOW - 1) }), NOW)).toBeUndefined();
    // Before a fallback window's derived start.
    expect(
      pacePercentOf(
        percentEntry({
          resetTimeIso: iso(NOW + 8 * DAY_MS),
          semantic: { metric: { kind: "window", window: "week" }, prominence: "primary" },
        }),
        NOW,
      ),
    ).toBeUndefined();

    for (const metric of [
      { kind: "aggregate" as const },
      { kind: "component" as const, component: "cash_balance" as const },
      { kind: "named" as const, name: "Budget" },
    ]) {
      expect(
        pacePercentOf(
          percentEntry({
            ...withReset,
            semantic: { metric, prominence: "primary" },
          }),
          NOW,
        ),
      ).toBeUndefined();
    }

    const valueEntry = {
      kind: "value",
      name: "Balance",
      value: "$10",
      resetTimeIso: withReset.resetTimeIso,
      accounting: TEST_ACCOUNTING,
    } satisfies QuotaToastEntry;
    expect(pacePercentOf(valueEntry, NOW)).toBeUndefined();

    expect(
      pacePercentOf(percentEntry({ ...withReset, percentRemaining: Number.NaN }), NOW),
    ).toBeUndefined();
    expect(pacePercentOf(percentEntry(withReset), Number.NaN)).toBeUndefined();
    expect(pacePercentOf(percentEntry(withReset), Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});
