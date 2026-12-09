import { describe, expect, it } from "vitest";
import {
  buildUsageTimeStepSpans,
  chooseUsageTimeStepMs,
  usageTimeStepLengthText,
  usageTimeStepSpanText,
} from "../src/ui/usage-time-step.js";

/**
 * Adaptive time steps: the step a plot draws is chosen from its visible span and
 * its own pixel width, and it is aligned to the chart's time zone — never to the
 * machine's, never to the clock.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The window chart's own plot width, one SVG unit per CSS pixel. */
const PLOT_WIDTH = 850;

function choose(spanMs: number, plotWidth = PLOT_WIDTH): number {
  return chooseUsageTimeStepMs({ spanMs, plotWidth });
}

function spans(axis: { startMs: number; endMs: number }, durationMs: number, timeZone = "UTC") {
  return buildUsageTimeStepSpans({ axis, durationMs, timeZone });
}

describe("usage time step selection", () => {
  it("chooses the smallest legible step for the span, as documented", () => {
    // The table in `usage-time-step.ts`: one line per window the view draws.
    expect(choose(32 * MINUTE_MS)).toBe(MINUTE_MS);
    expect(choose(5 * HOUR_MS)).toBe(15 * MINUTE_MS);
    expect(choose(24 * HOUR_MS)).toBe(HOUR_MS);
    expect(choose(7 * DAY_MS)).toBe(6 * HOUR_MS);
    expect(choose(30 * DAY_MS)).toBe(DAY_MS);
    expect(choose(120 * DAY_MS)).toBe(7 * DAY_MS);
  });

  it("coarsens the step when the plot is too narrow to separate its marks", () => {
    // Twenty quarter-hour steps fit an 850-unit plot; on a 120-pixel card each
    // one would be six units wide, narrower than a mark and the line between two
    // marks, so the same span steps by the half hour instead.
    expect(choose(5 * HOUR_MS, 120)).toBe(30 * MINUTE_MS);
    expect(choose(5 * HOUR_MS, 60)).toBe(HOUR_MS);
    // A width the layout has not measured yet cannot narrow the choice.
    expect(choose(5 * HOUR_MS, 0)).toBe(15 * MINUTE_MS);
  });

  it("never draws more than the readable number of steps", () => {
    for (const spanMs of [1 * DAY_MS, 7 * DAY_MS, 30 * DAY_MS, 120 * DAY_MS, 800 * DAY_MS]) {
      expect(spanMs / choose(spanMs)).toBeLessThanOrEqual(32);
    }
    // An axis no rung can sparsen falls back to the coarsest rung: fewer marks
    // than the span needs is honest, an unbounded number of them is not.
    expect(choose(10_000 * DAY_MS)).toBe(30 * DAY_MS);
  });

  it("is deterministic for one axis", () => {
    const axis = { startMs: Date.UTC(2026, 10, 20, 7, 13), endMs: Date.UTC(2026, 10, 27, 7, 13) };
    expect(spans(axis, 6 * HOUR_MS)).toEqual(spans(axis, 6 * HOUR_MS));
  });
});

describe("usage time step grid", () => {
  it("covers the axis without a gap or an overlap and keeps its step length", () => {
    const axis = { startMs: Date.UTC(2026, 10, 20, 12), endMs: Date.UTC(2026, 10, 27, 12) };
    const grid = spans(axis, 6 * HOUR_MS);

    expect(grid).toHaveLength(28);
    expect(grid[0]?.startMs).toBe(axis.startMs);
    expect(grid.at(-1)?.endMs).toBe(axis.endMs);
    for (let index = 0; index < grid.length; index += 1) {
      const span = grid[index];
      if (span === undefined) continue;
      expect(span.endMs - span.startMs).toBe(6 * HOUR_MS);
      // Adjacent steps share their boundary: one instant, one step.
      expect(grid[index + 1]?.startMs ?? axis.endMs).toBe(span.endMs);
    }
  });

  it("starts every step on a local clock boundary of the chart's zone", () => {
    const axis = { startMs: Date.UTC(2026, 10, 20, 9, 5), endMs: Date.UTC(2026, 10, 20, 14, 5) };
    const grid = spans(axis, 15 * MINUTE_MS, "Europe/Berlin");
    // Berlin is an hour ahead of UTC in November: the first boundary after
    // 10:05 local is 10:15 local, and the axis ends clipping the last step.
    expect(grid[0]).toEqual({ startMs: axis.startMs, endMs: Date.UTC(2026, 10, 20, 9, 15) });
    expect(grid.at(-1)).toEqual({ startMs: Date.UTC(2026, 10, 20, 14), endMs: axis.endMs });
    for (const span of grid.slice(1, -1)) {
      expect((span.startMs - Date.UTC(2026, 10, 20, 9)) % (15 * MINUTE_MS)).toBe(0);
    }
  });

  it("keeps a one-day step on local midnight across a DST change", () => {
    // America/New_York springs forward at 02:00 on 8 March 2026, so that local
    // day lasts 23 hours: the step stays one calendar day and shows its real
    // length instead of pretending the day is 24 hours.
    const axis = { startMs: Date.UTC(2026, 2, 7, 17), endMs: Date.UTC(2026, 2, 9, 16) };
    const grid = spans(axis, DAY_MS, "America/New_York");

    expect(grid).toHaveLength(3);
    expect(grid.map((span) => span.endMs - span.startMs)).toEqual([
      12 * HOUR_MS,
      23 * HOUR_MS,
      12 * HOUR_MS,
    ]);
    // The shortened day still opens at local midnight.
    expect(grid[1]?.startMs).toBe(Date.UTC(2026, 2, 8, 5));
    expect(
      usageTimeStepSpanText(grid[1] as { startMs: number; endMs: number }, "America/New_York"),
    ).toBe("8 Mar 00:00 · 23 h");
  });

  it("returns no step for an axis with no length", () => {
    expect(spans({ startMs: 1_000, endMs: 1_000 }, HOUR_MS)).toEqual([]);
    expect(spans({ startMs: 1_000, endMs: 500 }, HOUR_MS)).toEqual([]);
    expect(spans({ startMs: 0, endMs: HOUR_MS }, 0)).toEqual([]);
  });
});

describe("usage time step labels", () => {
  it("prints a step's length in the short form a tooltip uses", () => {
    expect(usageTimeStepLengthText(15 * MINUTE_MS)).toBe("15 min");
    expect(usageTimeStepLengthText(HOUR_MS)).toBe("1 h");
    expect(usageTimeStepLengthText(6 * HOUR_MS)).toBe("6 h");
    expect(usageTimeStepLengthText(23 * HOUR_MS)).toBe("23 h");
    expect(usageTimeStepLengthText(DAY_MS)).toBe("1 day");
    expect(usageTimeStepLengthText(7 * DAY_MS)).toBe("7 days");
  });

  it("spells the same length out for a screen reader", () => {
    expect(usageTimeStepLengthText(15 * MINUTE_MS, "long")).toBe("15 minutes");
    expect(usageTimeStepLengthText(MINUTE_MS, "long")).toBe("1 minute");
    expect(usageTimeStepLengthText(6 * HOUR_MS, "long")).toBe("6 hours");
    expect(usageTimeStepLengthText(HOUR_MS, "long")).toBe("1 hour");
    expect(usageTimeStepLengthText(DAY_MS, "long")).toBe("1 day");
    expect(usageTimeStepLengthText(7 * DAY_MS, "long")).toBe("7 days");
  });

  it("names a step by its start and its own length", () => {
    const zone = "UTC";
    const start = Date.UTC(2026, 11, 1, 18);
    // A clock step says where it began; the length says how far it reaches, so a
    // step that crosses midnight never repeats a date to be readable.
    expect(usageTimeStepSpanText({ startMs: start, endMs: start + 6 * HOUR_MS }, zone)).toBe(
      "1 Dec 18:00 · 6 h",
    );
    // A whole local day needs no clock, and a multi-day step names both ends.
    expect(
      usageTimeStepSpanText({ startMs: Date.UTC(2026, 11, 1), endMs: Date.UTC(2026, 11, 2) }, zone),
    ).toBe("1 Dec · 1 day");
    expect(
      usageTimeStepSpanText({ startMs: Date.UTC(2026, 11, 1), endMs: Date.UTC(2026, 11, 8) }, zone),
    ).toBe("1 Dec–7 Dec · 7 days");
    expect(
      usageTimeStepSpanText(
        { startMs: Date.UTC(2026, 11, 1), endMs: Date.UTC(2026, 11, 2) },
        zone,
        "long",
      ),
    ).toBe("1 Dec, 1 day");
  });
});
