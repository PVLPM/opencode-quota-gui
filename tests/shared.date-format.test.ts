import { describe, expect, it } from "vitest";
import { nextZonedUnitStart, startOfZonedUnit } from "../src/contracts/time-zone.js";
import { utcOffsetTable } from "../src/gui/time-zone.js";
import {
  formatBucketTick,
  formatClock,
  formatClockMinute,
  formatClockRange,
  formatDateOnly,
  formatDay,
  formatTimeOnly,
  formatTimestamp,
  formatTimestampMinutes,
  nextZonedUnitStart as nextZonedUnitStartFromOffset,
  offsetFromSpans,
  offsetFromSpansBeyond,
  startOfZonedUnit as startOfZonedUnitFromOffset,
  type ZonedUnit,
} from "../src/shared/date-format.js";
import * as legacyFormat from "../src/ui/format.js";
import { formatClockRange as legacyClockRange } from "../src/ui/temporal-format.js";

/**
 * Parity with the v1.4.0 dashboard's own formatters.
 *
 * The Psychoscript window has no `Intl`, so its dates are arithmetic over the
 * offset table a payload carries rather than a `toLocale*` call. `src/ui/format.ts`
 * and `src/ui/temporal-format.ts` are unchanged since v1.4.0 (`74e8fcfd`, `git diff`
 * on both is empty), so they are the reference here: the same instant must print
 * the same string on both sides, in every zone and on both sides of a DST change.
 *
 * Node has `Intl`, so the reference side runs for real. Each zone's table is
 * built by the host's own `utcOffsetTable`, which is what a payload carries, so
 * this covers the server half and the window half together.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const ZONES = [
  "Europe/London",
  "America/New_York",
  "Australia/Lord_Howe",
  "Asia/Kolkata",
  "UTC",
] as const;

/** The span the tables cover, and the years those transitions live in. */
const SPAN_START_MS = Date.UTC(2025, 0, 1);
const SPAN_END_MS = Date.UTC(2026, 11, 31);

/**
 * Instants worth comparing: every transition in the span and the hours either
 * side of it, plus a spread across it so a plain day and a plain night are
 * covered too.
 */
function probeInstants(spans: readonly { fromMs: number }[]): number[] {
  const instants: number[] = [SPAN_START_MS, SPAN_END_MS];
  // The first entry is the table's own margin, not a transition.
  for (const span of spans.slice(1)) {
    for (const delta of [-DAY_MS, -HOUR_MS, -1000, 0, 1000, HOUR_MS, DAY_MS]) {
      instants.push(span.fromMs + delta);
    }
  }
  for (let step = 0; step < 40; step += 1) {
    instants.push(SPAN_START_MS + step * 7 * DAY_MS + step * 1111 * 1000);
  }
  return instants;
}

describe("the window's dates are v1.4.0's dates", () => {
  for (const zone of ZONES) {
    it(`prints the same strings in ${zone}`, () => {
      const table = utcOffsetTable([SPAN_START_MS, SPAN_END_MS], zone);
      const offsetAt = offsetFromSpans(table);

      for (const ms of probeInstants(table)) {
        expect(formatTimestamp(ms, offsetAt), `formatTimestamp ${ms}`).toBe(
          legacyFormat.formatTimestamp(ms, zone),
        );
        expect(formatTimestampMinutes(ms, offsetAt), `formatTimestampMinutes ${ms}`).toBe(
          legacyFormat.formatTimestampMinutes(ms, zone),
        );
        expect(formatDateOnly(ms, offsetAt), `formatDateOnly ${ms}`).toBe(
          legacyFormat.formatDateOnly(ms, zone),
        );
        expect(formatTimeOnly(ms, offsetAt), `formatTimeOnly ${ms}`).toBe(
          legacyFormat.formatTimeOnly(ms, zone),
        );
        expect(formatClock(ms, offsetAt), `formatClock ${ms}`).toBe(
          legacyFormat.formatClock(ms, zone),
        );
        expect(formatDay(ms, offsetAt), `formatDay ${ms}`).toBe(legacyFormat.formatDay(ms, zone));
        for (const unit of ["hour", "day"] as const) {
          expect(formatBucketTick(ms, unit, offsetAt), `formatBucketTick ${unit} ${ms}`).toBe(
            legacyFormat.formatBucketTick(ms, unit, zone),
          );
        }
      }
    });
  }

  it("keeps the absent-instant placeholder", () => {
    const offsetAt = offsetFromSpans(utcOffsetTable([SPAN_START_MS], "UTC"));
    expect(formatTimestamp(undefined, offsetAt)).toBe(
      legacyFormat.formatTimestamp(undefined, "UTC"),
    );
    expect(formatDateOnly(Number.NaN, offsetAt)).toBe(
      legacyFormat.formatDateOnly(Number.NaN, "UTC"),
    );
    expect(formatTimeOnly(undefined, offsetAt)).toBe(legacyFormat.formatTimeOnly(undefined, "UTC"));
  });
});

describe("the temporal range is v1.4.0's range", () => {
  it("prints every minute-of-day pair the same way", () => {
    // v1.4.0 passed no locale, so its own range formatter followed the platform;
    // `en-GB` is the locale every other date in this dashboard is pinned to, and
    // the window renders that one because it cannot localize at all.
    const options = { locale: "en-GB" };
    const minutes = [0, 1, 59, 60, 545, 720, 900, 1384, 1439, 1440];
    for (const start of minutes) {
      for (const end of minutes) {
        expect(formatClockRange(start, end), `${start}–${end}`).toBe(
          legacyClockRange(start, end, options),
        );
      }
    }
    // A range's hour is unpadded where a chart tick's is, because v1.4.0 asked
    // ICU for `numeric` here and two digits there.
    expect(formatClockMinute(545)).toBe("9:05");
    expect(formatClockMinute(0)).toBe("0:00");
    expect(formatClockMinute(1440)).toBe("24:00");
    expect(formatClock(SPAN_START_MS, () => 0)).toBe("00:00");
  });

  it("calls a whole local day `all day`", () => {
    expect(formatClockRange(0, 1440)).toBe(legacyClockRange(0, 1440));
    expect(formatClockRange(0, 1440)).toBe("all day");
    expect(formatClockRange(545, 1384)).toBe("9:05–23:04");
  });
});

describe("the zoned unit boundaries are the contract's own", () => {
  const UNITS: readonly ZonedUnit[] = ["hour", "day", "week", "month"];

  for (const zone of ZONES) {
    it(`agrees on every boundary in ${zone}`, () => {
      const table = utcOffsetTable([SPAN_START_MS, SPAN_END_MS], zone);
      const offsetAt = offsetFromSpans(table);

      for (const ms of probeInstants(table)) {
        for (const unit of UNITS) {
          expect(startOfZonedUnitFromOffset(ms, unit, offsetAt), `start ${unit} ${ms}`).toBe(
            startOfZonedUnit(ms, unit, zone),
          );
          const fromOffset = nextZonedUnitStartFromOffset(ms, unit, offsetAt);
          expect(fromOffset, `next ${unit} ${ms}`).toBe(nextZonedUnitStart(ms, unit, zone));
          // A boundary is inside its own unit: stepping from it must move.
          expect(fromOffset).toBeGreaterThan(ms);
        }
      }
    });
  }

  it("keeps the de-duplicated hour of a fall-back day", () => {
    // Europe/London falls back at 2025-10-26T02:00 local: 01:00–02:00 happens
    // twice, and each pass is its own hour start.
    const zone = "Europe/London";
    const table = utcOffsetTable([Date.UTC(2025, 9, 26), Date.UTC(2025, 9, 27)], zone);
    const offsetAt = offsetFromSpans(table);
    // 01:30 BST is inside the hour that happens twice: its first pass starts at
    // 00:00Z and the second at 01:00Z, and both read `01:00` locally.
    const first = startOfZonedUnitFromOffset(Date.UTC(2025, 9, 26, 0, 30), "hour", offsetAt);
    const second = nextZonedUnitStartFromOffset(first, "hour", offsetAt);

    expect(second - first).toBe(HOUR_MS);
    expect(formatClock(first, offsetAt)).toBe(formatClock(second, offsetAt));
    expect(offsetAt(second) - offsetAt(first)).toBe(-HOUR_MS / 1000);
  });
});

describe("a payload's offset table", () => {
  it("reads the entry in force, and the nearest one outside the table", () => {
    const offsetAt = offsetFromSpans([
      { fromMs: 1000, offsetSeconds: 3600 },
      { fromMs: 5000, offsetSeconds: 0 },
    ]);

    // Before the table: the first entry, the closest claim the payload can make.
    expect(offsetAt(0)).toBe(3600);
    expect(offsetAt(999)).toBe(3600);
    expect(offsetAt(1000)).toBe(3600);
    expect(offsetAt(4999)).toBe(3600);
    // The transition instant itself already reads the new offset.
    expect(offsetAt(5000)).toBe(0);
    expect(offsetAt(9_999_999)).toBe(0);
  });

  it("reads an empty table as UTC rather than inventing a zone", () => {
    expect(offsetFromSpans([])(Date.UTC(2026, 6, 1))).toBe(0);
  });

  it("reads the second table past the instant the first one stops", () => {
    // Two answers from one server: the first dates the axis it plots, the second
    // the reset a week later. Up to the split the first is exact; past it the
    // first would clamp to its last entry, and the second names the transition.
    const usage = [
      { fromMs: 0, offsetSeconds: 0 },
      { fromMs: 4_000, offsetSeconds: 3600 },
    ];
    const quota = [
      { fromMs: 0, offsetSeconds: 3600 },
      { fromMs: 6_000, offsetSeconds: 7200 },
    ];
    const offsetAt = offsetFromSpansBeyond(usage, quota, 5_000);

    expect(offsetAt(4_500)).toBe(3600);
    // The split instant itself still belongs to the first table.
    expect(offsetAt(5_000)).toBe(3600);
    // Past it the second table is read, its own transitions included: the usage
    // table would still clamp to 3600 here.
    expect(offsetAt(5_999)).toBe(3600);
    expect(offsetAt(6_000)).toBe(7200);
    expect(offsetAt(9_999)).toBe(7200);
  });

  it("keeps the first table's clamp before the second table's build range starts", () => {
    // The quota answer was polled more than the table margin after the usage
    // answer was generated, so its table opens weeks after the split. The entry it
    // opens with is that poll minus two days — a margin, not a reading — and it
    // says nothing about 11 March, which Europe/London still reads as GMT.
    const usage = [{ fromMs: Date.UTC(2026, 2, 8, 12, 0), offsetSeconds: 0 }];
    const beyond = [{ fromMs: Date.UTC(2026, 2, 29, 12, 0), offsetSeconds: 3600 }];
    const offsetAt = offsetFromSpansBeyond(usage, beyond, Date.UTC(2026, 2, 10, 12, 0));

    expect(offsetAt(Date.UTC(2026, 2, 11, 0, 30))).toBe(0);
    expect(offsetAt(Date.UTC(2026, 2, 29, 12, 0) - 1)).toBe(0);
    // From the entry the second table actually opens on, it dates the instant.
    expect(offsetAt(Date.UTC(2026, 2, 29, 12, 0))).toBe(3600);
  });

  it("hands over at the second table's opening entry, not at the split", () => {
    const usage = [{ fromMs: 0, offsetSeconds: 0 }];
    const beyond = [
      { fromMs: 6_000, offsetSeconds: 3600 },
      { fromMs: 9_000, offsetSeconds: 7200 },
    ];
    const offsetAt = offsetFromSpansBeyond(usage, beyond, 5_000);

    // Past the split but before the second table's own range: the first table's
    // clamp, which is what this read before the second table existed.
    expect(offsetAt(5_001)).toBe(0);
    expect(offsetAt(5_999)).toBe(0);
    // From the table's opening entry on, the second table dates it.
    expect(offsetAt(6_000)).toBe(3600);
    expect(offsetAt(9_000)).toBe(7200);
  });
});
