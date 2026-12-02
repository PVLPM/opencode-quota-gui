import { describe, expect, it } from "vitest";
import type { UsageLink, UsagePoint } from "../src/contracts/usage.js";
import {
  buildUsageChartGrid,
  isFiveHourSessionRow,
  isWeeklyWindowRow,
  usageMonthSpanText,
  usageSessionLabel,
  usageSessionSpans,
  usageSessionSpanText,
  usageStepNoun,
  usageStepText,
  usageWeekSpans,
  usageWeekSpanText,
} from "../src/ui/usage-step-grid.js";

/**
 * Step grids: a clock step on a window of a day or less, then one five-hour
 * session, one week or one calendar month — the finest step that still leaves
 * room to paint a mark at this plot's width. Sibling windows supply the recorded
 * epochs; without one, the calendar does.
 */

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const START = Date.UTC(2026, 11, 1);
const WEEK_AXIS = { startMs: START, endMs: START + 7 * DAY_MS };
const MONTH_AXIS = { startMs: START, endMs: START + 31 * DAY_MS };
/** The shipped chart plot, in chart units (the layout renders one unit per pixel). */
const PLOT_WIDTH = 850;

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

/** Two weekly epochs, the first closed by the provider's own reset. */
const WEEKLY_SIBLING = {
  points: [
    point(START + 9 * HOUR_MS, START + 10 * HOUR_MS, START + 7 * DAY_MS),
    point(START + 8 * DAY_MS, START + 8 * DAY_MS + HOUR_MS, START + 14 * DAY_MS),
  ],
  links: [{ kind: "boundary", boundary: "reset", atMs: START + 7 * DAY_MS }] as UsageLink[],
};

describe("window row keys", () => {
  it("recognises the provider's own five-hour and weekly row keys, never a label", () => {
    expect(isFiveHourSessionRow("five_hour")).toBe(true);
    expect(isFiveHourSessionRow("window:five_hour")).toBe(true);
    expect(isFiveHourSessionRow("named:Gemini Models five_hour")).toBe(true);
    expect(isFiveHourSessionRow("window:weekly")).toBe(false);
    expect(isFiveHourSessionRow("named:Vibe budget")).toBe(false);
    // A window that merely starts the same way is not the five-hour window.
    expect(isFiveHourSessionRow("window:five_hourly")).toBe(false);

    expect(isWeeklyWindowRow("week")).toBe(true);
    expect(isWeeklyWindowRow("window:week")).toBe(true);
    expect(isWeeklyWindowRow("window:weekly")).toBe(true);
    expect(isWeeklyWindowRow("named:Fable weekly")).toBe(true);
    expect(isWeeklyWindowRow("window:five_hour")).toBe(false);
    expect(isWeeklyWindowRow("named:Vibe month")).toBe(false);
  });
});

describe("recorded epochs", () => {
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

  it("reads a weekly sibling in weekly epochs, seven days at most", () => {
    expect(usageWeekSpans({ source: WEEKLY_SIBLING, axis: MONTH_AXIS })).toEqual([
      { startMs: START + 9 * HOUR_MS, endMs: START + 7 * DAY_MS },
      { startMs: START + 7 * DAY_MS, endMs: START + 14 * DAY_MS },
    ]);
  });
});

describe("step grid ladder", () => {
  it("keeps clock steps on a window of a day or less", () => {
    const fiveHours = buildUsageChartGrid({
      axis: { startMs: START, endMs: START + 5 * HOUR_MS },
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
    });
    expect(fiveHours.kind).toBe("time");
    expect(fiveHours.lengthMs).toBe(15 * 60_000);

    const day = buildUsageChartGrid({
      axis: { startMs: START, endMs: START + DAY_MS },
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
      sessions: SIBLING,
      weeks: WEEKLY_SIBLING,
    });
    // A day of axis is read in hours even where the card reports sessions.
    expect(day.kind).toBe("time");
    expect(day.lengthMs).toBe(HOUR_MS);
  });

  it("keeps clock steps on a five-hour window even over a long range", () => {
    const grid = buildUsageChartGrid({
      axis: WEEK_AXIS,
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
      clockOnly: true,
      sessions: SIBLING,
      weeks: WEEKLY_SIBLING,
    });

    expect(grid.kind).toBe("time");
    expect(grid.lengthMs).toBe(6 * HOUR_MS);
  });

  it("steps a week by the sibling's sessions, where a session gets its room", () => {
    const grid = buildUsageChartGrid({
      axis: WEEK_AXIS,
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
      sessions: SIBLING,
    });

    // 850 units over a week leaves 25 units per session: room for a mark.
    expect(grid.kind).toBe("session");
    expect(grid.lengthMs).toBe(5 * HOUR_MS);
    expect(grid.spans.map((span) => span.startMs)).toEqual([
      START + 5 * 60_000,
      START + 5 * HOUR_MS,
      START + 3 * DAY_MS,
    ]);
  });

  it("steps a month by weeks once sessions no longer fit, from the calendar", () => {
    const grid = buildUsageChartGrid({
      axis: MONTH_AXIS,
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
    });

    // 850 units over 31 days gives a session 5.7 units and a week 192: sessions
    // would touch, weeks do not, so the plot steps by week.
    expect(grid.kind).toBe("week");
    expect(grid.lengthMs).toBe(7 * DAY_MS);
    // Weeks open on Monday 00:00 in the chart's own zone; the first is clipped to
    // the axis, and the last ends where the axis does.
    expect(grid.spans[0]).toEqual({
      startMs: START,
      endMs: Date.UTC(2026, 11, 7),
    });
    expect(grid.spans.at(-1)?.endMs).toBe(MONTH_AXIS.endMs);
    expect(grid.spans).toHaveLength(5);
  });

  it("steps a month by the sibling's own weekly epochs when it has one", () => {
    const grid = buildUsageChartGrid({
      axis: MONTH_AXIS,
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
      weeks: WEEKLY_SIBLING,
    });

    expect(grid.kind).toBe("week");
    expect(grid.spans).toEqual([
      { startMs: START + 9 * HOUR_MS, endMs: START + 7 * DAY_MS },
      { startMs: START + 7 * DAY_MS, endMs: START + 14 * DAY_MS },
    ]);
  });

  it("steps a year by weeks and two years by months", () => {
    const year = buildUsageChartGrid({
      axis: { startMs: START, endMs: START + 365 * DAY_MS },
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
    });
    // 16 units a week is still more than twice a painted mark.
    expect(year.kind).toBe("week");
    expect(year.spans.length).toBeGreaterThan(50);

    const twoYears = buildUsageChartGrid({
      axis: { startMs: START, endMs: START + 730 * DAY_MS },
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
    });
    // 8 units a week would crowd the marks, so the history reads in months.
    expect(twoYears.kind).toBe("month");
    expect(twoYears.lengthMs).toBe(30 * DAY_MS);
    expect(twoYears.spans[0]).toEqual({ startMs: START, endMs: Date.UTC(2027, 0, 1) });
    expect(twoYears.spans.at(-1)?.endMs).toBe(START + 730 * DAY_MS);
  });

  it("steps a week by weeks on a card too narrow to paint a session mark", () => {
    // The same week, half the width: a session would paint 4.4 units, so the
    // ladder takes the next rung instead of drawing marks that touch.
    const grid = buildUsageChartGrid({
      axis: WEEK_AXIS,
      plotWidth: 300,
      timeZone: "UTC",
      sessions: SIBLING,
    });

    expect(grid.kind).toBe("week");
  });

  it("assumes the shipped plot width until the card has measured itself", () => {
    const measured = buildUsageChartGrid({
      axis: MONTH_AXIS,
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
    });
    const unmeasured = buildUsageChartGrid({
      axis: MONTH_AXIS,
      plotWidth: 0,
      timeZone: "UTC",
    });

    expect(unmeasured.kind).toBe(measured.kind);
    expect(unmeasured.spans).toEqual(measured.spans);
  });

  it("falls back to fixed five-hour steps from local midnight without a sibling", () => {
    const grid = buildUsageChartGrid({
      axis: WEEK_AXIS,
      plotWidth: PLOT_WIDTH,
      timeZone: "UTC",
      sessions: { points: [], links: [] },
    });

    expect(grid.kind).toBe("session");
    expect(grid.spans[0]).toEqual({ startMs: START, endMs: START + 5 * HOUR_MS });
    // Five hours does not divide a day, so the day ends with the shorter step
    // the clock allows instead of a step that runs past midnight.
    const firstDay = grid.spans.filter((span) => span.startMs < START + DAY_MS);
    expect(firstDay.map((span) => (span.endMs - span.startMs) / HOUR_MS)).toEqual([5, 5, 5, 5, 4]);
    expect(firstDay.at(-1)?.endMs).toBe(START + DAY_MS);
  });
});

describe("step labels", () => {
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

  it("prints a week's days, and both months when it crosses one", () => {
    // A full Monday-first week: 1–7 December, its half-open end excluded.
    expect(usageWeekSpanText({ startMs: START, endMs: START + 7 * DAY_MS }, "UTC")).toBe("1–7 Dec");
    // A week that straddles a month boundary names both months.
    expect(usageWeekSpanText({ startMs: START - DAY_MS, endMs: START + 6 * DAY_MS }, "UTC")).toBe(
      "30 Nov–6 Dec",
    );
  });

  it("prints a month step as its calendar month", () => {
    expect(usageMonthSpanText({ startMs: START, endMs: Date.UTC(2027, 0, 1) }, "UTC")).toBe(
      "Dec 2026",
    );
  });

  it("names a step in one line, short for the tooltip and long for a reader", () => {
    const session = { startMs: START + 5 * HOUR_MS, endMs: START + 10 * HOUR_MS };
    expect(usageStepText("session", session, "UTC", 5 * HOUR_MS)).toBe(
      "5h session · 1 Dec 05:00–10:00",
    );
    expect(usageStepText("session", session, "UTC", 5 * HOUR_MS, "long")).toBe(
      "5h session, 1 Dec 05:00–10:00",
    );

    const week = { startMs: START, endMs: START + 7 * DAY_MS };
    expect(usageStepText("week", week, "UTC", 7 * DAY_MS)).toBe("Week · 1–7 Dec");
    expect(usageStepText("week", week, "UTC", 7 * DAY_MS, "long")).toBe("Week, 1–7 Dec");

    const month = { startMs: START, endMs: Date.UTC(2027, 0, 1) };
    expect(usageStepText("month", month, "UTC", 30 * DAY_MS)).toBe("Month · Dec 2026");
    expect(usageStepText("month", month, "UTC", 30 * DAY_MS, "long")).toBe("Month, Dec 2026");

    // A clock step keeps its own form, length included.
    const clock = { startMs: START, endMs: START + 6 * HOUR_MS };
    expect(usageStepText("time", clock, "UTC", 6 * HOUR_MS)).toBe("1 Dec 00:00 · 6 h");
  });

  it("names what one dot stands for", () => {
    expect(usageStepNoun("session", 5 * HOUR_MS)).toBe("5h session");
    expect(usageStepNoun("week", 7 * DAY_MS)).toBe("week");
    expect(usageStepNoun("month", 30 * DAY_MS)).toBe("month");
    expect(usageStepNoun("time", 6 * HOUR_MS)).toBe("6 hours");
  });
});
