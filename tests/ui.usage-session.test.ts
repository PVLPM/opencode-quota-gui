import { describe, expect, it } from "vitest";
import type { UsageLink, UsagePoint } from "../src/contracts/usage.js";
import {
  buildUsageChartGrid,
  isFiveHourSessionRow,
  usageSessionLabel,
  usageSessionSpans,
  usageSessionSpanText,
} from "../src/ui/usage-session.js";

/**
 * Session steps: a long window steps by the card's own five-hour sessions when
 * it reports them, and by the fixed five-hour clock when it does not. A stretch
 * with no session keeps no step, so it can carry no mark.
 */

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const START = Date.UTC(2026, 11, 1);
const WEEK_AXIS = { startMs: START, endMs: START + 7 * DAY_MS };

function point(startMs: number, endMs: number, resetAtMs?: number): UsagePoint {
  return {
    startMs,
    endMs,
    remainingPercent: 90,
    sampleCount: 1,
    source: "opencode-poll",
    ...(resetAtMs === undefined ? {} : { resetAtMs }),
  };
}

/** Three sessions on two days, with an idle day between the second and third. */
const SIBLING = {
  points: [
    point(START + 5 * 60_000, START + 20 * 60_000, START + 5 * HOUR_MS),
    point(START + 40 * 60_000, START + 55 * 60_000, START + 5 * HOUR_MS),
    point(
      START + 5 * HOUR_MS + 10 * 60_000,
      START + 5 * HOUR_MS + 20 * 60_000,
      START + 10 * HOUR_MS,
    ),
    point(
      START + 3 * DAY_MS + 10 * 60_000,
      START + 3 * DAY_MS + 20 * 60_000,
      START + 3 * DAY_MS + 5 * HOUR_MS,
    ),
  ],
  links: [
    { kind: "observed" },
    { kind: "boundary", boundary: "reset", atMs: START + 5 * HOUR_MS },
    { kind: "boundary", boundary: "reset", atMs: START + 3 * DAY_MS },
  ] as UsageLink[],
};

describe("five-hour session rows", () => {
  it("recognises the provider's own row keys, never a display label", () => {
    expect(isFiveHourSessionRow("five_hour")).toBe(true);
    expect(isFiveHourSessionRow("window:five_hour")).toBe(true);
    expect(isFiveHourSessionRow("named:Gemini Models five_hour")).toBe(true);
    expect(isFiveHourSessionRow("window:weekly")).toBe(false);
    expect(isFiveHourSessionRow("named:Vibe budget")).toBe(false);
    expect(isFiveHourSessionRow("named:Fable weekly")).toBe(false);
    // A window that merely starts the same way is not the five-hour window.
    expect(isFiveHourSessionRow("window:five_hourly")).toBe(false);
  });
});

describe("usage session spans", () => {
  it("copies one session per epoch from the sibling's own resets", () => {
    const spans = usageSessionSpans({ source: SIBLING, axis: WEEK_AXIS });

    // A run opens one session at its first reading — nothing recorded says the
    // session began earlier — then one per proven reset. The idle day between
    // the second and the third is covered by none.
    expect(spans).toEqual([
      { startMs: START + 5 * 60_000, endMs: START + 5 * HOUR_MS },
      { startMs: START + 5 * HOUR_MS, endMs: START + 10 * HOUR_MS },
      { startMs: START + 3 * DAY_MS, endMs: START + 3 * DAY_MS + 5 * HOUR_MS },
    ]);
  });

  it("caps a session at five hours when the provider names no reset", () => {
    const spans = usageSessionSpans({
      source: { points: [point(START + 20 * 60_000, START + 30 * 60_000)], links: [] },
      axis: WEEK_AXIS,
    });

    expect(spans).toEqual([
      { startMs: START + 20 * 60_000, endMs: START + 5 * HOUR_MS + 20 * 60_000 },
    ]);
  });

  it("never lets two sessions overlap when the next one opens inside five hours", () => {
    const spans = usageSessionSpans({
      source: {
        points: [
          point(START, START + 10 * 60_000),
          point(START + 2 * HOUR_MS, START + 2 * HOUR_MS + 10 * 60_000),
        ],
        links: [{ kind: "boundary", boundary: "replenished" }],
      },
      axis: WEEK_AXIS,
    });

    // A boundary without a fixed instant opens the next epoch at its first
    // reading, and the earlier session stops there instead of running past it.
    expect(spans).toEqual([
      { startMs: START, endMs: START + 2 * HOUR_MS },
      { startMs: START + 2 * HOUR_MS, endMs: START + 2 * HOUR_MS + 5 * HOUR_MS },
    ]);
  });

  it("clips a session to the axis it is drawn in", () => {
    // The provider ended this session before the axis begins: nothing is left.
    expect(
      usageSessionSpans({
        source: {
          points: [point(START - 2 * HOUR_MS, START - HOUR_MS, START - HOUR_MS)],
          links: [],
        },
        axis: { startMs: START + HOUR_MS, endMs: WEEK_AXIS.endMs },
      }),
    ).toEqual([]);
    // A session still running when the axis opens starts where the axis does.
    expect(
      usageSessionSpans({
        source: { points: [point(START - 2 * HOUR_MS, START - HOUR_MS)], links: [] },
        axis: { startMs: START - HOUR_MS, endMs: WEEK_AXIS.endMs },
      }),
    ).toEqual([{ startMs: START - HOUR_MS, endMs: START + 3 * HOUR_MS }]);
  });
});

describe("usage chart grids", () => {
  it("keeps clock steps on a window of a day or less", () => {
    const fiveHours = buildUsageChartGrid({
      axis: { startMs: START, endMs: START + 5 * HOUR_MS },
      plotWidth: 850,
      timeZone: "UTC",
    });
    expect(fiveHours.kind).toBe("time");
    expect(fiveHours.lengthMs).toBe(15 * 60_000);

    const day = buildUsageChartGrid({
      axis: { startMs: START, endMs: START + DAY_MS },
      plotWidth: 850,
      timeZone: "UTC",
      sessions: SIBLING,
    });
    // A day of axis is read in hours even where the card reports 5h sessions.
    expect(day.kind).toBe("time");
    expect(day.lengthMs).toBe(HOUR_MS);
  });

  it("keeps clock steps on a five-hour window even over a long range", () => {
    const grid = buildUsageChartGrid({
      axis: WEEK_AXIS,
      plotWidth: 850,
      timeZone: "UTC",
      clockOnly: true,
      sessions: SIBLING,
    });

    expect(grid.kind).toBe("time");
    expect(grid.lengthMs).toBe(6 * HOUR_MS);
  });

  it("steps by the sibling's sessions on a long window", () => {
    const grid = buildUsageChartGrid({
      axis: WEEK_AXIS,
      plotWidth: 850,
      timeZone: "UTC",
      sessions: SIBLING,
    });

    expect(grid.kind).toBe("session");
    expect(grid.lengthMs).toBe(5 * HOUR_MS);
    expect(grid.spans.map((span) => span.startMs)).toEqual([
      START + 5 * 60_000,
      START + 5 * HOUR_MS,
      START + 3 * DAY_MS,
    ]);
  });

  it("falls back to fixed five-hour steps from local midnight without a sibling", () => {
    const grid = buildUsageChartGrid({
      axis: WEEK_AXIS,
      plotWidth: 850,
      timeZone: "UTC",
      sessions: { points: [], links: [] },
    });

    expect(grid.kind).toBe("session");
    expect(grid.spans[0]).toEqual({
      startMs: START,
      endMs: START + 5 * HOUR_MS,
    });
    // Five hours does not divide a day, so the day ends with the shorter step
    // the clock allows instead of a step that runs past midnight.
    const firstDay = grid.spans.filter((span) => span.startMs < START + DAY_MS);
    expect(firstDay.map((span) => (span.endMs - span.startMs) / HOUR_MS)).toEqual([5, 5, 5, 5, 4]);
    expect(firstDay.at(-1)?.endMs).toBe(START + DAY_MS);
  });
});

describe("usage session labels", () => {
  it("names the window a session step comes from", () => {
    expect(usageSessionLabel(5 * HOUR_MS)).toBe("5h session");
  });

  it("prints a session's own span, with its real clocks", () => {
    expect(
      usageSessionSpanText({ startMs: START + 9 * HOUR_MS, endMs: START + 14 * HOUR_MS }, "UTC"),
    ).toBe("1 Dec 09:00–14:00");
    // A session that ran past midnight names the day it ended on.
    expect(
      usageSessionSpanText(
        { startMs: START + 22 * HOUR_MS, endMs: START + DAY_MS + 3 * HOUR_MS },
        "UTC",
      ),
    ).toBe("1 Dec 22:00–2 Dec 03:00");
  });
});
