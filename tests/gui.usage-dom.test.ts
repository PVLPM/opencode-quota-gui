import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createComponent, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSyntheticUsageActivity,
  buildSyntheticUsageSnapshot,
} from "../scripts/fixtures/synthetic-usage.mjs";
import type { DashboardDataSource, ProviderCard, QuotaSnapshot } from "../src/contracts/dashboard";
import type { RowId } from "../src/contracts/identity";
import type { UsageAccount, UsageRangeKey, UsageSnapshot } from "../src/contracts/usage";
import { formatClock, formatDay, formatPercentExact, formatTokenCount } from "../src/ui/format";
import { createQuotaQuery } from "../src/ui/quota-query";
import { UsageRoute } from "../src/ui/routes";
import { USAGE_MEASUREMENT_DOT_RADIUS } from "../src/ui/usage-chart-geometry";
import { USAGE_MONITORED_LEGEND_ID, USAGE_MONITORED_LEGEND_TEXT } from "../src/ui/usage-model";
import { UsageView } from "../src/ui/views/usage";
import { DAY_MS, HOUR_MS, percentRow, providerCard } from "./fixtures/gui-ui-fixtures";
import { findLayoutBrowser, renderLayoutDom } from "./helpers/resident-layout-browser.js";

/**
 * Usage is a Quota-area view: one card per account, every quota window stacked
 * full-width, one focusable inspection surface per chart, no attribution
 * surface at all, and the same runway projection the Quota cards show.
 */

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const SNAPSHOT = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
// Recorded activity comes from its own read (D13) and is never part of the
// chart payload.
const ACTIVITY = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });

/**
 * The owner's Vibe window as it is stored: a 30-day axis and a day and a half of
 * polling at the start of it. Forty-eight readings — every one its own value —
 * land inside the first forty chart units, so their marks sit on top of each
 * other and their rings once painted a band over the line: the plot read as a
 * thick dark stroke from the axis edge while its dots were blue.
 */
function denseVibeSnapshot(): UsageSnapshot {
  const day = 24 * HOUR_MS;
  const start = Date.UTC(2026, 11, 1);
  const readings = 48;
  const at = (index: number): number => start + (0.2 + (index / (readings - 1)) * 1.3) * day;
  const points = Array.from({ length: readings }, (_, index) => ({
    startMs: at(index),
    endMs: at(index),
    remainingPercent: 100 - (index / (readings - 1)) * 17,
    sampleCount: 1,
    source: "opencode-poll" as const,
  }));
  const intervals = points.slice(1).map((point, index) => ({
    fromPoint: index,
    toPoint: index + 1,
    startMs: points[index]?.endMs ?? start,
    endMs: point.startMs,
    previousRemainingPercent: points[index]?.remainingPercent ?? 100,
    currentRemainingPercent: point.remainingPercent,
    link: "observed" as const,
    burnPercentPoints: (points[index]?.remainingPercent ?? 100) - point.remainingPercent,
    attributedBurnPercentPoints: 0,
    unattributedBurnPercentPoints: 0,
    activity: [],
  }));
  return {
    generatedAtMs: start + 31 * day,
    range: "30d",
    timeZone: "UTC",
    span: { startMs: start, endMs: start + 31 * day },
    accounts: [
      {
        accountKey: "synthetic-mistral",
        providerId: "mistral",
        providerLabel: "Mistral Vibe",
        planLabel: "Pro",
        source: "opencode-poll",
        windows: [
          {
            rowId: "named:Vibe budget" as RowId,
            label: "Vibe",
            metric: { kind: "named", name: "Vibe budget" },
            measurement: "provider-observed",
            axis: { startMs: start, endMs: start + 31 * day },
            coverage: { observedMs: 0, sampleCount: readings },
            points,
            links: points.slice(0, -1).map(() => ({ kind: "observed" as const })),
            intervals,
            totals: {
              observedBurnPercentPoints: 17,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 17,
            },
            breakdown: [],
          },
        ],
      },
    ],
    models: [],
    imports: [],
  };
}

/**
 * A card that reports both of its windows: the five-hour window whose sessions
 * actually ran, and the weekly window polled on the same rhythm. The weekly plot
 * is read in those sessions, so its marks are one per session rather than a
 * bucket of its own, and the idle day between two sessions carries none.
 */
function sessionedSnapshot(): UsageSnapshot {
  const start = Date.UTC(2026, 11, 1);
  const at = (ms: number): number => start + ms;
  const minute = 60_000;
  const fiveHours = 5 * HOUR_MS;
  const fiveHourPoints = [
    {
      startMs: at(5 * minute),
      endMs: at(10 * minute),
      remainingPercent: 90,
      resetAtMs: at(fiveHours),
    },
    {
      startMs: at(50 * minute),
      endMs: at(55 * minute),
      remainingPercent: 84,
      resetAtMs: at(fiveHours),
    },
    {
      startMs: at(fiveHours + 10 * minute),
      endMs: at(fiveHours + 15 * minute),
      remainingPercent: 100,
      resetAtMs: at(2 * fiveHours),
    },
    {
      startMs: at(2 * fiveHours + 180 * minute),
      endMs: at(2 * fiveHours + 185 * minute),
      remainingPercent: 95,
      resetAtMs: at(2 * fiveHours),
    },
    {
      startMs: at(3 * 24 * HOUR_MS + 10 * minute),
      endMs: at(3 * 24 * HOUR_MS + 15 * minute),
      remainingPercent: 100,
      resetAtMs: at(3 * 24 * HOUR_MS + fiveHours),
    },
  ].map((point) => ({ ...point, sampleCount: 1, source: "opencode-poll" as const }));
  const fiveHour = {
    rowId: "window:five_hour" as RowId,
    label: "5h limit",
    metric: { kind: "window" as const, window: "five_hour" as const },
    measurement: "provider-observed" as const,
    axis: { startMs: at(0), endMs: at(7 * 24 * HOUR_MS) },
    coverage: { observedMs: fiveHours, sampleCount: fiveHourPoints.length },
    points: fiveHourPoints,
    links: [
      { kind: "observed" as const },
      { kind: "boundary" as const, boundary: "reset" as const, atMs: at(fiveHours) },
      { kind: "observed" as const },
      // The reset that ended the idle day, when the third session opened.
      { kind: "boundary" as const, boundary: "reset" as const, atMs: at(3 * 24 * HOUR_MS) },
    ],
    intervals: [],
    totals: {
      observedBurnPercentPoints: 0,
      attributedBurnPercentPoints: 0,
      unattributedBurnPercentPoints: 0,
    },
    breakdown: [],
  };
  const weeklyPoints = [
    { startMs: at(5 * minute), endMs: at(20 * minute), remainingPercent: 60 },
    {
      startMs: at(fiveHours + 10 * minute),
      endMs: at(fiveHours + 25 * minute),
      remainingPercent: 58,
    },
    {
      startMs: at(3 * 24 * HOUR_MS + 10 * minute),
      endMs: at(3 * 24 * HOUR_MS + 25 * minute),
      remainingPercent: 40,
    },
  ].map((point) => ({ ...point, sampleCount: 1, source: "opencode-poll" as const }));
  return {
    generatedAtMs: at(7 * 24 * HOUR_MS),
    range: "7d",
    timeZone: "UTC",
    span: { startMs: at(0), endMs: at(7 * 24 * HOUR_MS) },
    accounts: [
      {
        accountKey: "synthetic-openai",
        providerId: "openai",
        providerLabel: "OpenAI",
        planLabel: "Plus",
        source: "opencode-poll",
        windows: [
          fiveHour,
          {
            rowId: "window:weekly" as RowId,
            label: "Weekly",
            metric: { kind: "window" as const, window: "week" as const },
            measurement: "provider-observed" as const,
            axis: { startMs: at(0), endMs: at(7 * 24 * HOUR_MS) },
            coverage: { observedMs: 7 * 24 * HOUR_MS, sampleCount: weeklyPoints.length },
            points: weeklyPoints,
            links: [
              { kind: "observed" as const },
              // A weekly reset between the last two sessions.
              {
                kind: "boundary" as const,
                boundary: "reset" as const,
                atMs: at(2 * 24 * HOUR_MS + 12 * HOUR_MS),
              },
            ],
            intervals: [],
            totals: {
              observedBurnPercentPoints: 20,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 20,
            },
            breakdown: [],
          },
        ],
      },
    ],
    models: [],
    imports: [],
  };
}

/**
 * A five-hour window polled a minute apart: twelve readings land inside the
 * first twelve minutes of a five-hour axis, 2.8 chart units apart — closer than
 * a painted dot — so their marks must thin while every reading stays its own
 * step and its own inspection stop.
 */
function denseFiveHourSnapshot(): UsageSnapshot {
  const start = Date.UTC(2026, 11, 1);
  const minute = 60_000;
  const readings = 12;
  const points = Array.from({ length: readings }, (_, index) => ({
    startMs: start + index * minute,
    endMs: start + index * minute,
    remainingPercent: 100 - index * 2,
    sampleCount: 1,
    source: "opencode-poll" as const,
  }));
  return {
    generatedAtMs: start + 5 * HOUR_MS,
    range: "current",
    timeZone: "UTC",
    span: { startMs: start, endMs: start + 5 * HOUR_MS },
    accounts: [
      {
        accountKey: "synthetic-openai-work",
        providerId: "openai",
        providerLabel: "OpenAI",
        planLabel: "Plus",
        source: "opencode-poll",
        windows: [
          {
            rowId: "window:five_hour" as RowId,
            label: "5h limit",
            metric: { kind: "window", window: "five_hour" },
            measurement: "provider-observed",
            axis: { startMs: start, endMs: start + 5 * HOUR_MS },
            coverage: { observedMs: readings * minute, sampleCount: readings },
            points,
            links: points.slice(1).map(() => ({ kind: "observed" as const })),
            intervals: [],
            totals: {
              observedBurnPercentPoints: 22,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 22,
            },
            breakdown: [],
          },
        ],
      },
    ],
    models: [],
    imports: [],
  };
}

/**
 * A two-year history on one budget row, polled once a month. Sessions and weeks
 * are far too dense at that span, so its plot reads in calendar months.
 */
function lifetimeSnapshot(): UsageSnapshot {
  const start = Date.UTC(2026, 11, 1);
  const day = 24 * HOUR_MS;
  const at = (ms: number): number => start + ms;
  const readings = 25;
  const points = Array.from({ length: readings }, (_, index) => ({
    startMs: at(index * 30 * day + 3 * day),
    endMs: at(index * 30 * day + 3 * day),
    remainingPercent: 100 - index * 2,
    sampleCount: 1,
    source: "opencode-poll" as const,
  }));
  return {
    generatedAtMs: at(730 * day),
    range: "lifetime",
    timeZone: "UTC",
    span: { startMs: at(0), endMs: at(730 * day) },
    accounts: [
      {
        accountKey: "synthetic-mistral",
        providerId: "mistral",
        providerLabel: "Mistral Vibe",
        planLabel: "Pro",
        source: "opencode-poll",
        windows: [
          {
            rowId: "named:Vibe budget" as RowId,
            label: "Vibe",
            metric: { kind: "named" as const, name: "Vibe budget" },
            measurement: "provider-observed" as const,
            axis: { startMs: at(0), endMs: at(730 * day) },
            coverage: { observedMs: 730 * day, sampleCount: readings },
            points,
            links: points.slice(0, -1).map(() => ({ kind: "observed" as const })),
            intervals: [],
            totals: {
              observedBurnPercentPoints: 48,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 48,
            },
            breakdown: [],
          },
        ],
      },
    ],
    models: [],
    imports: [],
  };
}

/**
 * The Mistral billing card as the provider registers it: one vendor identity
 * (`mistral`, `Mistral Vibe`) whose Vibe allowance and Studio API budget are two
 * separate budget rows. Its window series are the fixture's own, re-keyed to the
 * registered `named` metrics so the two rows stay distinguishable.
 */
function mistralAccount(): UsageAccount {
  const [series] = SNAPSHOT.accounts[0]?.windows ?? [];
  if (series === undefined) throw new Error("the usage fixture has no window series to re-key");
  const budgetRow = (metricName: string, label: string) => ({
    ...series,
    rowId: `named:${metricName}` as RowId,
    label,
    metric: { kind: "named" as const, name: metricName },
  });
  return {
    accountKey: "synthetic-mistral",
    providerId: "mistral",
    providerLabel: "Mistral Vibe",
    source: "opencode-poll",
    windows: [budgetRow("Vibe budget", "Vibe"), budgetRow("API budget", "Studio")],
  };
}

function mount(
  mode: "used" | "remaining",
  options: {
    snapshot?: UsageSnapshot;
    cards?: Parameters<typeof UsageView>[0]["cards"];
    cardsStale?: boolean;
    activity?: Parameters<typeof UsageView>[0]["activity"] | "none";
    activityFailed?: boolean;
    activityRefreshing?: boolean;
    usageRefreshing?: boolean;
    /** Extra display preferences, e.g. a saved card order. */
    preferences?: Partial<Parameters<typeof UsageView>[0]["preferences"]>;
  } = {},
) {
  const target = document.createElement("div");
  document.body.append(target);
  const dispose = render(
    () =>
      createComponent(UsageView, {
        snapshot: options.snapshot ?? SNAPSHOT,
        preferences: { percentMode: mode, detailed: false, ...options.preferences },
        ...(options.cards === undefined ? {} : { cards: options.cards }),
        ...(options.cardsStale === undefined ? {} : { cardsStale: options.cardsStale }),
        ...(options.activity === "none" ? {} : { activity: options.activity ?? ACTIVITY }),
        ...(options.activityFailed === undefined ? {} : { activityFailed: options.activityFailed }),
        ...(options.activityRefreshing === undefined
          ? {}
          : { activityRefreshing: options.activityRefreshing }),
        ...(options.usageRefreshing === undefined
          ? {}
          : { usageRefreshing: options.usageRefreshing }),
      }),
    target,
  );
  return { target, dispose };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("Usage view DOM", () => {
  it("renders one account card and one full-width window chart per quota window", () => {
    const { target, dispose } = mount("remaining");

    expect(target.querySelectorAll("article.qg-usage-account")).toHaveLength(3);
    expect(target.querySelectorAll(".qg-usage-window")).toHaveLength(6);
    // Every window chart is a direct row of its account, never a side-by-side grid.
    for (const account of target.querySelectorAll(".qg-usage-account__windows")) {
      for (const child of account.children) {
        expect(child.classList.contains("qg-usage-window")).toBe(true);
      }
    }
    expect(target.textContent).toContain("5h limit");
    expect(target.textContent).toContain("Weekly");
    expect(target.textContent).toContain("Fable weekly");
    // The card breakdown is one merged model list: the imported sections'
    // effort rows are gone with the sections themselves.
    expect(target.textContent).not.toContain("Unknown effort");
    expect(target.textContent).toContain("claude-sonnet-4-5");

    dispose();
  });

  it("applies a saved card order at once, before the first quota poll", () => {
    const titles = (target: HTMLElement): (string | null)[] =>
      [...target.querySelectorAll("article.qg-usage-account h2")].map(
        (heading) => heading.textContent,
      );

    const plain = mount("remaining");
    // The backend order is the fallback while nothing is saved.
    expect(titles(plain.target)).toEqual(["OpenAI", "OpenAI", "Claude Agent"]);
    plain.dispose();

    const ordered = mount("remaining", {
      preferences: { cardOrder: ["synthetic-claude-agent"] },
    });
    expect(titles(ordered.target)).toEqual(["Claude Agent", "OpenAI", "OpenAI"]);
    ordered.dispose();

    // The legacy provider order feeds the same shared ordering function.
    const byProvider = mount("remaining", {
      preferences: { providerOrder: ["claude-agent"] },
    });
    expect(titles(byProvider.target)).toEqual(["Claude Agent", "OpenAI", "OpenAI"]);
    byProvider.dispose();
  });

  it("keeps a compressed run one blue line with one mark per step, and no two touch", () => {
    const { target, dispose } = mount("remaining", {
      snapshot: denseVibeSnapshot(),
      activity: "none",
    });
    const window = target.querySelector<HTMLElement>(".qg-usage-window");

    // One continuous path for the whole run, never a broken or doubled line.
    expect(window?.querySelectorAll("path.qg-usage-chart__line")).toHaveLength(1);

    // Thirty days of axis give a session less room than a painted mark, so this
    // card steps by the calendar week: the day and a half of dense polling is one
    // week, never forty-eight marks and never a bead chain of sessions.
    const chart = window?.querySelector(".qg-chart");
    expect(Number(chart?.getAttribute("data-usage-step-ms"))).toBe(7 * 24 * HOUR_MS);
    expect(chart?.getAttribute("data-usage-step-kind")).toBe("week");
    const dots = [...(window?.querySelectorAll("circle.qg-usage-chart__dot") ?? [])];
    expect(dots.length).toBeGreaterThanOrEqual(1);
    expect(dots.length).toBeLessThanOrEqual(5);
    // A step is at least twice the painted mark wide, so no two marks can touch.
    const paintedDiameter = USAGE_MEASUREMENT_DOT_RADIUS * 2 + 1;
    const spaced = dots.slice(0, -1);
    for (let index = 1; index < spaced.length; index += 1) {
      const previous = spaced[index - 1] as SVGCircleElement;
      const dot = spaced[index] as SVGCircleElement;
      expect(
        Math.hypot(
          Number(dot.getAttribute("cx")) - Number(previous.getAttribute("cx")),
          Number(dot.getAttribute("cy")) - Number(previous.getAttribute("cy")),
        ),
      ).toBeGreaterThanOrEqual(paintedDiameter);
    }
    // The newest reading still carries the balance the header prints.
    const latest = dots.at(-1);
    expect(Number(latest?.getAttribute("cx"))).toBeCloseTo(
      Number(chart?.getAttribute("data-usage-latest-x")),
    );

    dispose();
  });

  it("reads a two-year lifetime in calendar months", async () => {
    const { target, dispose } = mount("remaining", {
      snapshot: lifetimeSnapshot(),
      activity: "none",
    });
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const chart = window?.querySelector(".qg-chart");
    // Two years of axis leave a week eight units wide, less than twice a mark, so
    // the plot steps by the calendar month instead of crowding the dots.
    expect(chart?.getAttribute("data-usage-step-kind")).toBe("month");
    expect(Number(chart?.getAttribute("data-usage-step-ms"))).toBe(30 * 24 * HOUR_MS);

    const dots = [...(window?.querySelectorAll("circle.qg-usage-chart__dot") ?? [])];
    expect(dots.length).toBeLessThanOrEqual(25);
    expect(dots.length).toBeGreaterThan(20);
    // The newest reading keeps its mark, and the first month is named as a month.
    expect(Number(dots.at(-1)?.getAttribute("cx"))).toBeCloseTo(
      Number(chart?.getAttribute("data-usage-latest-x")),
    );

    const surface = window?.querySelector<HTMLElement>(".qg-chart__surface");
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await Promise.resolve();
    expect(window?.querySelector(".qg-usage-tooltip__time")?.textContent).toBe("Month · Dec 2026");
    expect(surface?.getAttribute("aria-valuetext") ?? "").toContain("Month, Dec 2026");
    // The change of allowance is the long window's own, measured month to month.
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
    expect(window?.querySelector(".qg-usage-tooltip__time")?.textContent).toBe("Month · Jan 2027");
    expect(window?.querySelector(".qg-usage-chart__tooltip")?.textContent).toContain("−2%");
    expect(
      window?.querySelector(".qg-usage-chart__plot")?.getAttribute("aria-label") ?? "",
    ).toContain("One dot per month");
    dispose();
  });

  it("steps a weekly plot by the card's own five-hour sessions", async () => {
    const { target, dispose } = mount("remaining", {
      snapshot: sessionedSnapshot(),
      activity: "none",
    });
    const windows = [...(target.querySelectorAll<HTMLElement>(".qg-usage-window") ?? [])];
    const title = (window: HTMLElement): string =>
      window.querySelector(".qg-usage-window__title")?.textContent ?? "";
    const weekly = windows.find((window) => title(window).startsWith("Weekly"));
    expect(weekly).toBeDefined();
    if (weekly === undefined) throw new Error("the weekly window was not rendered");

    const chart = weekly.querySelector(".qg-chart");
    // The weekly plot is read in the sessions the same card's five-hour window
    // actually ran, not in a bucket of the weekly window's own.
    expect(chart?.getAttribute("data-usage-step-kind")).toBe("session");
    expect(Number(chart?.getAttribute("data-usage-step-ms"))).toBe(5 * HOUR_MS);

    // Marks land on the sessions: one each, on the session's closing reading,
    // and the idle day between them carries none.
    const grid = weekly.querySelector(".qg-chart__grid-line");
    const plotLeft = Number(grid?.getAttribute("x1"));
    const plotWidth = Number(grid?.getAttribute("x2")) - plotLeft;
    // Offsets into the seven-day axis, which is the weekly window's own axis.
    const xFor = (offsetMs: number): number =>
      plotLeft + (offsetMs / (7 * 24 * HOUR_MS)) * plotWidth;
    const dots = [...(weekly.querySelectorAll("circle.qg-usage-chart__dot") ?? [])].map((dot) =>
      Number(dot.getAttribute("cx")),
    );
    expect(dots).toHaveLength(3);
    expect(dots[0]).toBeCloseTo(xFor(20 * 60_000));
    expect(dots[1]).toBeCloseTo(xFor(5 * HOUR_MS + 25 * 60_000));
    expect(dots[2]).toBeCloseTo(xFor(3 * 24 * HOUR_MS + 25 * 60_000));
    // Nothing is marked between the second session and the third: the plot says
    // what was observed, never that the allowance stood still for two days.
    expect(dots.filter((x) => x > xFor(10 * HOUR_MS) && x < xFor(3 * 24 * HOUR_MS))).toEqual([]);

    // Hovering a mark inspects the session it closes, named as a session with
    // its own clocks.
    const surface = weekly.querySelector<HTMLElement>(".qg-chart__surface");
    if (surface) {
      // happy-dom has no layout: give the surface the plot's own box.
      surface.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: plotWidth,
        bottom: 100,
        width: plotWidth,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }
    surface?.dispatchEvent(
      new PointerEvent("pointermove", { clientX: (dots[1] as number) - plotLeft, bubbles: true }),
    );
    await Promise.resolve();
    const tooltip = () => weekly.querySelector(".qg-usage-chart__tooltip");
    expect(tooltip()?.querySelector(".qg-usage-tooltip__time")?.textContent).toBe(
      "5h session · 1 Dec 05:00–10:00",
    );
    // The change is the weekly window's own, measured across the step.
    expect(tooltip()?.textContent).toContain("Change of allowance");
    expect(tooltip()?.textContent).toContain("−2%");

    // The keyboard walks sessions, not readings, and the last one names the
    // weekly reset that opened it.
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    await Promise.resolve();
    expect(tooltip()?.querySelector(".qg-usage-tooltip__time")?.textContent).toBe(
      "5h session · 1 Dec 00:05–05:00",
    );
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
    expect(tooltip()?.querySelector(".qg-usage-tooltip__time")?.textContent).toBe(
      "5h session · 1 Dec 05:00–10:00",
    );
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await Promise.resolve();
    expect(tooltip()?.querySelector(".qg-usage-tooltip__time")?.textContent).toBe(
      "5h session · 4 Dec 00:00–05:00",
    );
    expect(tooltip()?.textContent).toContain("Reset");

    // A screen reader hears the step's own span and what it measured.
    const valuetext = surface?.getAttribute("aria-valuetext") ?? "";
    expect(valuetext).toContain("5h session, 4 Dec 00:00–05:00");
    expect(valuetext).toContain("Remaining");
    // The plot's own description says how it is read.
    const described = weekly.querySelector(".qg-usage-chart__plot");
    expect(described?.getAttribute("aria-label") ?? "").toContain("One dot per 5h session");
    dispose();
  });

  it("keeps every reading of a five-hour window its own stop, dots or no dots", async () => {
    const { target, dispose } = mount("remaining", {
      snapshot: denseFiveHourSnapshot(),
      activity: "none",
    });
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const chart = window?.querySelector(".qg-chart");

    // A five-hour window is read per poll: no bucket of time stands in for the
    // readings, and no width sends it up a ladder.
    expect(chart?.getAttribute("data-usage-step-kind")).toBe("reading");
    expect(chart?.getAttribute("data-usage-step-ms")).toBeNull();
    expect(
      window?.querySelector(".qg-usage-chart__plot")?.getAttribute("aria-label") ?? "",
    ).toContain("Each of its 12 stored readings is its own mark and its own inspection stop");

    // Twelve polls a minute apart paint 2.8 units apart, closer than a mark, so
    // the dots thin instead of painting a bead over the line...
    const dots = [...(window?.querySelectorAll("circle.qg-usage-chart__dot") ?? [])];
    expect(dots.length).toBeGreaterThan(0);
    expect(dots.length).toBeLessThan(12);

    // ...and no reading is merged: the keyboard walks all twelve of them.
    const surface = window?.querySelector<HTMLElement>(".qg-chart__surface");
    expect(surface?.getAttribute("aria-valuemax")).toBe("12");
    const stops = (): string | null | undefined =>
      window?.querySelector(".qg-usage-tooltip__time")?.textContent;
    surface?.focus();
    await Promise.resolve();
    const seen = new Set<string | null | undefined>([stops()]);
    for (let index = 1; index < 12; index += 1) {
      surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      await Promise.resolve();
      seen.add(stops());
    }
    // Each stop names its own reading's instants: twelve readings, twelve stops,
    // and a change measured against the reading before it.
    expect(seen.size).toBe(12);
    expect([...seen].every((time) => time?.startsWith("1 Dec 00:"))).toBe(true);
    expect(window?.querySelector(".qg-usage-chart__tooltip")?.textContent).toContain("−2%");
    expect(surface?.getAttribute("aria-valuenow")).toBe("12");

    // A pointer reaches a reading whose dot was skipped, on its own instant.
    const grid = window?.querySelector(".qg-chart__grid-line");
    const plotLeft = Number(grid?.getAttribute("x1"));
    const plotWidth = Number(grid?.getAttribute("x2")) - plotLeft;
    const skippedX = plotLeft + (5 / 300) * plotWidth;
    expect(dots.map((dot) => Number(dot.getAttribute("cx")))).not.toContain(skippedX);
    if (surface) {
      surface.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: plotWidth,
        bottom: 100,
        width: plotWidth,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      surface.dispatchEvent(
        new PointerEvent("pointermove", { clientX: skippedX - plotLeft, bubbles: true }),
      );
    }
    await Promise.resolve();
    expect(stops()).toBe("1 Dec 00:05");
    dispose();
  });

  it("explains the plots once, in one shared legend below every card", () => {
    const { target, dispose } = mount("remaining");

    // The per-card info trigger is gone: nothing repeats the caveats per card.
    expect(target.querySelectorAll(".qg-usage-info")).toHaveLength(0);
    expect(target.textContent).not.toContain("About usage history");

    const legends = target.querySelectorAll(".qg-usage-legend");
    expect(legends).toHaveLength(1);
    expect(legends[0]?.closest("article")).toBeNull();
    const ordered = [...target.querySelectorAll("article.qg-usage-account, .qg-usage-legend")];
    expect(ordered).toHaveLength(4);
    expect(ordered.at(-1)?.classList.contains("qg-usage-legend")).toBe(true);

    const legend = legends[0]?.textContent ?? "";
    expect(legend).toContain("Monitored usage");
    expect(legend).toContain("API-equivalent cost is not the charge");
    expect(legend).toContain("monitoring gap");
    expect(legend).toContain("runway");

    // No marker glyph anywhere: the header names the figure and repeats the
    // legend's own sentence as its title, which is what carries the meaning to
    // a screen reader too.
    expect(legend).not.toContain("*");
    const stats = target.querySelector(".qg-usage-window__stats");
    expect(stats?.textContent ?? "").not.toContain("*");
    expect(stats?.querySelector(".qg-usage-window__stat")?.getAttribute("title")).toBe(
      USAGE_MONITORED_LEGEND_TEXT,
    );
    expect(stats?.textContent).toContain("Monitored");
    const described = stats?.getAttribute("aria-describedby");
    expect(described).toBe(USAGE_MONITORED_LEGEND_ID);
    expect(target.querySelector(`#${USAGE_MONITORED_LEGEND_ID}`)?.textContent).toBe(
      USAGE_MONITORED_LEGEND_TEXT,
    );

    dispose();
  });

  it("draws the loaded quota card's runway as a dashed projection, never a stored point", () => {
    const snapshot = buildSyntheticUsageSnapshot({ range: "current", nowMs: NOW });
    const card = providerCard({
      cardId: "synthetic-openai-work" as never,
      rows: [
        percentRow({
          rowId: "five_hour" as never,
          resetAtIso: new Date(NOW + 3 * HOUR_MS).toISOString(),
          runway: {
            kind: "before_reset",
            projectedAtIso: new Date(NOW + 2 * HOUR_MS).toISOString(),
          },
        }),
      ],
    });

    const withRunway = mount("remaining", { snapshot, cards: [card] });
    expect(withRunway.target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(1);
    // Point markers are gone: the projection is a line, never a dot.
    expect(withRunway.target.querySelectorAll(".qg-usage-chart__latest")).toHaveLength(0);
    expect(withRunway.target.querySelectorAll(".qg-usage-chart__sample")).toHaveLength(0);
    withRunway.dispose();

    // A stale quota payload suppresses the projection exactly as the cards do.
    const stale = mount("remaining", { snapshot, cards: [card], cardsStale: true });
    expect(stale.target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(0);
    stale.dispose();
  });

  it("draws one line per epoch with one mark per step, and no dashed gap path", () => {
    const { target, dispose } = mount("remaining");

    // A monitoring gap stays part of the line and is named in the tooltip; it is
    // no longer drawn as a grey dashed connector.
    expect(target.querySelectorAll(".qg-usage-chart__gap")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-chart__boundary").length).toBeGreaterThan(0);
    expect(target.querySelectorAll(".qg-usage-chart__unavailable")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-chart__gap-band")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-chart__line").length).toBeGreaterThan(0);

    // The fixture's first window is a five-hour window, so it stores four
    // readings with one monitoring gap in the middle and each reading is its own
    // step: one epoch, one path, one mark per reading. The gap no longer cuts the
    // line into a blue run, a grey dash and a second blue run.
    const firstWindow = target.querySelector<HTMLElement>(".qg-usage-window");
    expect(firstWindow?.querySelectorAll(".qg-usage-chart__line")).toHaveLength(1);
    expect(firstWindow?.querySelectorAll(".qg-usage-chart__dot")).toHaveLength(4);

    // Every measured reading keeps its step's mark, and the inspected point
    // stays larger.
    const dots = [...target.querySelectorAll("circle.qg-usage-chart__dot")];
    expect(dots.length).toBeGreaterThan(0);
    expect(dots.every((dot) => dot.getAttribute("r") === "2.2")).toBe(true);
    firstWindow?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    const active = firstWindow?.querySelector(".qg-usage-chart__active-point");
    expect(active).not.toBeNull();
    expect(Number(active?.getAttribute("r"))).toBeGreaterThan(2.2);

    // The plot says how it is read — one stored reading per mark, nothing
    // averaged — and no longer claims a dashed connector.
    const label = target.querySelector(".qg-usage-chart__plot")?.getAttribute("aria-label") ?? "";
    expect(label).toContain(
      "Each of its 4 stored readings is its own mark and its own inspection stop",
    );
    expect(label).not.toContain("Dashed connectors");
    expect(target.textContent).not.toContain("Dashed grey");

    dispose();
  });

  it("flips Remaining to Used only at render time", () => {
    const remaining = mount("remaining");
    const remainingSurface = remaining.target.querySelector<HTMLElement>(".qg-chart__surface");
    expect(remainingSurface).not.toBeNull();
    remainingSurface?.focus();
    expect(remainingSurface?.getAttribute("aria-valuetext")).toContain("Remaining");
    expect(remainingSurface?.getAttribute("aria-valuetext")).toContain("82.00%");
    remaining.dispose();

    const used = mount("used");
    const usedSurface = used.target.querySelector<HTMLElement>(".qg-chart__surface");
    usedSurface?.focus();
    expect(usedSurface?.getAttribute("aria-valuetext")).toContain("Used");
    expect(usedSurface?.getAttribute("aria-valuetext")).toContain("18.00%");
    expect(used.target.textContent).toContain("Used");
    used.dispose();
  });

  it("steps from mark to mark with the keyboard and names each step's span", async () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const surface = window?.querySelector<HTMLElement>(".qg-chart__surface");
    expect(surface).not.toBeNull();
    // Every step the plot can inspect has a mark, so the keyboard can reach it.
    const marks = [...(window?.querySelectorAll("circle.qg-usage-chart__dot") ?? [])].map((dot) =>
      Number(dot.getAttribute("cx")),
    );
    surface?.focus();
    await Promise.resolve();

    const cursorX = () => Number(window?.querySelector(".qg-chart__cursor")?.getAttribute("x1"));
    const initial = surface?.getAttribute("aria-valuetext");
    // The screen-reader sentence describes the step, not only the number: a
    // five-hour window is read per poll, so the step is one reading's own
    // instants — never a span of time it would stand for.
    const firstReading = SNAPSHOT.accounts[0]?.windows[0]?.points[0];
    if (firstReading === undefined) throw new Error("the fixture has no first reading");
    expect(initial).toContain(
      `${formatDay(firstReading.startMs, "UTC")} ${formatClock(firstReading.startMs, "UTC")}`,
    );
    expect(initial).not.toContain("hour");
    expect(initial).toContain("Observed");
    expect(cursorX()).toBe(marks[0]);
    const tooltip = window?.querySelector(".qg-usage-chart__tooltip");
    expect(tooltip).not.toBeNull();
    expect(tooltip?.textContent).toContain("Remaining");
    expect(tooltip?.textContent).toContain("%");

    // One arrow key moves one step: the next mark, the next span, the next
    // readout — never a fraction of a step.
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
    expect(surface?.getAttribute("aria-valuetext")).not.toBe(initial);
    expect(surface?.getAttribute("aria-valuetext")).toContain("Monitoring gap");
    expect(cursorX()).toBe(marks[1]);
    expect(window?.querySelector(".qg-usage-chart__tooltip")?.textContent).toContain(
      "Monitoring gap",
    );

    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await Promise.resolve();
    expect(surface?.getAttribute("aria-valuetext")).toBe(initial);
    expect(cursorX()).toBe(marks[0]);

    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await Promise.resolve();
    expect(surface?.getAttribute("aria-valuenow")).toBe(surface?.getAttribute("aria-valuemax"));
    expect(cursorX()).toBe(marks.at(-1));

    dispose();
  });

  it("snaps the crosshair onto the latest observation, even from a pointer past it", async () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const surface = window?.querySelector<HTMLElement>(".qg-chart__surface");
    const chart = window?.querySelector(".qg-chart");
    // The top grid line spans the plot, so the axis labels stay the only gutter.
    const grid = window?.querySelector(".qg-chart__grid-line");
    const plotLeft = Number(grid?.getAttribute("x1"));
    const plotRight = Number(grid?.getAttribute("x2"));
    const dotX = Number(chart?.getAttribute("data-usage-latest-x"));
    const plotTop = Number(grid?.getAttribute("y1"));
    expect(Number.isFinite(dotX)).toBe(true);

    if (surface) {
      // happy-dom has no layout: give the surface the plot's own box.
      surface.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: plotRight - plotLeft,
        bottom: 100,
        width: plotRight - plotLeft,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      // The pointer sits just past the newest reading: the nearest inspectable
      // anchor is still that reading, so the crosshair lands on its dot.
      surface.dispatchEvent(
        new PointerEvent("pointermove", { clientX: dotX - plotLeft + 6, bubbles: true }),
      );
    }
    await Promise.resolve();

    const cursor = window?.querySelector(".qg-chart__cursor");
    const active = window?.querySelector(".qg-usage-chart__active-point");
    expect(cursor?.getAttribute("x1")).toBe(String(dotX));
    expect(active?.getAttribute("cx")).toBe(String(dotX));
    // The active point sits on the latest measured instant: same x, and a y
    // inside the plot rather than the axis.
    expect(Number(active?.getAttribute("cy"))).toBeGreaterThan(plotTop);

    // The keyboard reaches the same dot: End is the last measured instant.
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await Promise.resolve();
    expect(window?.querySelector(".qg-chart__cursor")?.getAttribute("x1")).toBe(String(dotX));

    dispose();
  });

  it("follows the pointer across the plotted steps, updating the crosshair and the tooltip", async () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const surface = window?.querySelector<HTMLElement>(".qg-chart__surface");
    // The top grid line spans the plot, so the axis labels stay the only gutter.
    const grid = window?.querySelector(".qg-chart__grid-line");
    const plotLeft = Number(grid?.getAttribute("x1"));
    const plotRight = Number(grid?.getAttribute("x2"));
    const plotWidth = plotRight - plotLeft;
    expect(plotWidth).toBeGreaterThan(0);

    if (surface) {
      // happy-dom has no layout: give the surface the plot's own box.
      surface.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: plotWidth,
        bottom: 100,
        width: plotWidth,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }

    const cursorX = () => Number(window?.querySelector(".qg-chart__cursor")?.getAttribute("x1"));
    const activeX = () =>
      Number(window?.querySelector(".qg-usage-chart__active-point")?.getAttribute("cx"));
    const tooltipText = () =>
      window?.querySelector(".qg-usage-chart__tooltip")?.textContent?.replace(/\s+/gu, " ") ??
      undefined;

    // Each mark on the plot is one step; the pointer selects the step whose mark
    // is nearest, so hovering a mark inspects exactly the step it closes.
    const marks = [...(window?.querySelectorAll("circle.qg-usage-chart__dot") ?? [])].map((dot) =>
      Number(dot.getAttribute("cx")),
    );
    // A five-hour plot is read per poll: every one of the four stored readings
    // keeps its own mark, and the marks are far enough apart to all paint.
    const readings = SNAPSHOT.accounts[0]?.windows[0]?.points ?? [];
    expect(marks.length).toBe(readings.length);

    const readouts: { x: number; cx: number; tooltip: string | undefined }[] = [];
    for (const markX of marks) {
      surface?.dispatchEvent(
        new PointerEvent("pointermove", { clientX: markX - plotLeft, bubbles: true }),
      );
      await Promise.resolve();
      readouts.push({ x: cursorX(), cx: activeX(), tooltip: tooltipText() });
    }

    // The crosshair lands on the mark, every step has its own readout, and each
    // one names its own reading's instants — no span of time a poll would stand
    // for, and nothing averaged across polls.
    for (const [index, readout] of readouts.entries()) {
      expect(readout.x).toBe(marks[index]);
      expect(readout.cx).toBe(readout.x);
      expect(readout.tooltip).toContain("Remaining");
      expect(readout.tooltip).toContain("%");
      const reading = readings[index];
      if (reading === undefined) throw new Error("the fixture has no reading for this mark");
      expect(readout.tooltip).toContain(
        `${formatDay(reading.startMs, "UTC")} ${formatClock(reading.startMs, "UTC")}`,
      );
    }
    expect(new Set(readouts.map((readout) => readout.tooltip)).size).toBe(readouts.length);
    // Left to right, the selected step moves right: the mapping is not stuck.
    for (let index = 1; index < readouts.length; index += 1) {
      expect(readouts[index]?.x).toBeGreaterThan(readouts[index - 1]?.x as number);
    }
    // A monitoring gap is named by the step that meets it, never interpolated.
    expect(readouts[1]?.tooltip).toContain("Monitoring gap");
    // The readout prints a stored balance, never a value between two readings.
    const stored = (SNAPSHOT.accounts[0]?.windows[0]?.points ?? []).map((entry) =>
      formatPercentExact(entry.remainingPercent),
    );
    for (const readout of readouts) {
      expect(stored.some((value) => readout.tooltip?.includes(value))).toBe(true);
    }

    // Touch input selects the same way; the plot keeps vertical panning.
    surface?.dispatchEvent(
      new PointerEvent("pointermove", {
        clientX: (marks[1] as number) - plotLeft,
        pointerType: "touch",
        bubbles: true,
      }),
    );
    await Promise.resolve();
    expect(cursorX()).toBe(readouts[1]?.x);
    expect(tooltipText()).toBe(readouts[1]?.tooltip);

    // A resize only moves the same pointer to the same plot fraction: the
    // mapping is read from the live box, never cached at mount.
    if (surface) {
      surface.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: plotWidth / 2,
        bottom: 100,
        width: plotWidth / 2,
        height: 100,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const last = marks.at(-1) as number;
      surface.dispatchEvent(
        new PointerEvent("pointermove", { clientX: (last - plotLeft) / 2, bubbles: true }),
      );
    }
    await Promise.resolve();
    expect(cursorX()).toBe(marks.at(-1));

    // Leaving the plot clears the selection instead of parking the readout.
    surface?.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true }));
    await Promise.resolve();
    expect(window?.querySelector(".qg-chart__cursor")).toBeNull();
    expect(window?.querySelector(".qg-usage-chart__tooltip")).toBeNull();

    dispose();
  });

  it("shows a short reset reason, including when the provider time is unknown", async () => {
    const { target, dispose } = mount("remaining");
    const surfaces = target.querySelectorAll<HTMLElement>(".qg-chart__surface");

    // Account 0 window 1 proves the reset time; account 1 window 0 does not.
    const precise = surfaces[1];
    precise?.focus();
    precise?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
    const preciseTooltip = precise
      ?.closest(".qg-usage-window")
      ?.querySelector(".qg-usage-chart__tooltip")?.textContent;
    expect(preciseTooltip).toContain("Reset");
    expect(preciseTooltip).not.toContain("Reset time unknown");

    const unknown = surfaces[2];
    unknown?.focus();
    unknown?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
    expect(
      unknown?.closest(".qg-usage-window")?.querySelector(".qg-usage-chart__tooltip")?.textContent,
    ).toContain("Reset time unknown");

    dispose();
  });

  it("gives every OpenAI card the Codex tokens of its span, never a floating section", () => {
    const { target, dispose } = mount("remaining");

    // Two OpenAI cards (Work, Personal) share the provider the Codex harness
    // bills. Owner decision: every OpenAI card shows the Codex tokens for its
    // span, so no standalone Codex section floats outside the cards.
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(0);
    const cards = [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")];
    expect(cards).toHaveLength(3);
    const [openaiWork, openaiPersonal, claudeAgent] = cards;

    // The recorded Work card carries the merged picture: its note names both
    // sources, and its breakdown lists the model the harness ran.
    expect(openaiWork?.querySelector(".qg-usage-account__sources")?.textContent).toContain(
      "Includes OpenCode and Codex history",
    );
    expect(openaiWork?.querySelector("details.qg-usage-breakdown")?.textContent).toContain(
      "gpt-5.2-codex",
    );

    // The uncertified Personal card keeps its charts, prints no tokens and says
    // its recorded read failed instead of standing silently empty.
    expect(openaiPersonal?.querySelector(".qg-usage-account__sources")?.textContent).toContain(
      "Recorded activity unavailable",
    );
    expect(openaiPersonal?.querySelector("details.qg-usage-breakdown")).toBeNull();

    // Claude Code bills the Claude Agent provider, never an OpenAI card.
    expect(openaiWork?.textContent).not.toContain("Claude Code");
    expect(claudeAgent?.querySelector(".qg-usage-account__sources")?.textContent).toContain(
      "Includes OpenCode and Claude Code history",
    );

    dispose();
  });

  it("merges the harness a card's provider bills into its one breakdown", () => {
    const { target, dispose } = mount("remaining");
    const cards = [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")];
    expect(cards).toHaveLength(3);
    const [openaiWork, openaiPersonal, claudeAgent] = cards;
    expect(openaiWork?.querySelector("details.qg-usage-breakdown")).not.toBeNull();
    expect(openaiPersonal?.querySelector("details.qg-usage-breakdown")).toBeNull();

    const breakdown = claudeAgent?.querySelector<HTMLDetailsElement>("details.qg-usage-breakdown");
    expect(breakdown).not.toBeNull();
    // One merged model list for the provider: the harness keeps no section of
    // its own inside the card, and no per-harness row repeats the card.
    expect(breakdown?.querySelectorAll("[data-usage-harness]")).toHaveLength(0);
    expect(breakdown?.querySelectorAll(".qg-usage-breakdown__row")).toHaveLength(2);
    // The collapsed summary carries the card's merged totals.
    const summary = breakdown?.querySelector("summary")?.textContent ?? "";
    expect(summary).toContain("Usage breakdown");
    expect(summary).toContain("13 steps");
    expect(summary).toContain("13.4M tokens");
    expect(summary).toContain("≥ $9.30 API-equivalent");
    // The note sits under the header, before the windows it qualifies.
    const sources = claudeAgent?.querySelector<HTMLElement>(".qg-usage-account__sources");
    expect(sources?.previousElementSibling?.classList.contains("qg-card__head")).toBe(true);
    expect(sources?.textContent).toContain("Includes OpenCode and Claude Code history");
    // A model both sources ran is one row; the harness's tokens are part of it.
    const rows = [...(breakdown?.querySelectorAll<HTMLElement>(".qg-usage-breakdown__row") ?? [])];
    expect(rows[0]?.textContent).toContain("claude-sonnet-4-5");
    expect(rows[0]?.textContent).toContain("9.9M tokens");
    expect(rows[0]?.textContent).toContain("9 steps");
    expect(rows[1]?.textContent).toContain("claude-haiku-4-5");
    // Never an effort sub-row and never a quota share for a model.
    expect(breakdown?.querySelectorAll(".qg-usage-breakdown__effort")).toHaveLength(0);
    expect(breakdown?.textContent).not.toContain("%");

    dispose();
  });

  it("names both sources of a merged OpenAI card and keeps only unmatched imports outside", () => {
    const work = SNAPSHOT.accounts.find((account) => account.providerId === "openai");
    if (work === undefined) throw new Error("the usage fixture has no OpenAI account");
    // One OpenAI account: its recorded entry already merges the Codex history
    // of its span into one total and one model list.
    const { target, dispose } = mount("remaining", {
      snapshot: { ...SNAPSHOT, accounts: [work] },
    });

    expect(target.querySelectorAll("article.qg-usage-account")).toHaveLength(1);
    const card = target.querySelector<HTMLElement>("article.qg-usage-account");
    expect(card?.querySelector(".qg-usage-account__sources")?.textContent).toContain(
      "Includes OpenCode and Codex history",
    );
    const breakdown = target.querySelector<HTMLDetailsElement>("details.qg-usage-breakdown");
    expect(breakdown).not.toBeNull();
    const summary = breakdown?.querySelector("summary")?.textContent ?? "";
    expect(summary).toContain("45 steps");
    expect(summary).toContain("31.3M tokens");
    expect(summary).toContain("≈ $19.54 API-equivalent");
    expect(breakdown?.querySelectorAll(".qg-usage-breakdown__row")).toHaveLength(3);

    // The Codex section is not repeated beside the card that counts it. The
    // Claude Code section has no Claude Agent card in this mount, so it stays
    // visible on its own instead of being dropped.
    const sections = [...target.querySelectorAll<HTMLElement>(".qg-usage-imported")];
    expect(sections.map((section) => section.dataset.usageHarness)).toEqual(["claude-code"]);

    dispose();
  });

  it("keeps an import on its own section only when no card of its provider exists", () => {
    const [agent] = SNAPSHOT.accounts.filter((account) => account.providerId === "claude-agent");
    if (agent === undefined) throw new Error("the usage fixture has no Claude Agent account");
    const second = { ...agent, accountKey: "synthetic-claude-agent-second" };
    const { target, dispose } = mount("remaining", {
      snapshot: { ...SNAPSHOT, accounts: [agent, second] },
    });

    // No OpenAI card exists in this mount, so the Codex import stays visible
    // on its own section; the Claude Code history belongs to the Claude Agent
    // cards, and each card's own enrichment entry carries it.
    const sections = [...target.querySelectorAll<HTMLElement>(".qg-usage-imported")];
    expect(sections.map((section) => section.dataset.usageHarness)).toEqual(["codex"]);
    const cards = [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")];
    expect(cards).toHaveLength(2);
    expect(cards[0]?.querySelector(".qg-usage-account__sources")?.textContent).toContain(
      "Includes OpenCode and Claude Code history",
    );
    expect(cards[0]?.querySelector("details.qg-usage-breakdown")).not.toBeNull();
    // The second card has no enrichment entry: loading, never a zero or a guess.
    expect(cards[1]?.querySelector(".qg-usage-account__sources")).toBeNull();
    expect(cards[1]?.querySelector("details.qg-usage-breakdown")).toBeNull();

    dispose();
  });

  it("keeps the breakdown collapsed until it is opened", () => {
    const { target, dispose } = mount("remaining");
    const breakdown = target.querySelector<HTMLDetailsElement>("details.qg-usage-breakdown");
    expect(breakdown).not.toBeNull();
    // Collapsed by default, and placed after the window list: the approved
    // compact per-window headers stay the card's only visible content.
    expect(breakdown?.open).toBe(false);
    const windows = breakdown?.closest("article")?.querySelector(".qg-usage-account__windows");
    expect(windows?.nextElementSibling).toBe(breakdown);
    expect(breakdown?.querySelector("summary")?.textContent).toContain("Usage breakdown");

    // The model rows need no disclosure of their own: the one drawer lists the
    // provider's models, with no effort children underneath.
    expect(breakdown?.querySelectorAll("details")).toHaveLength(0);
    expect(breakdown?.querySelectorAll(".qg-usage-breakdown__row")).toHaveLength(3);
    expect(breakdown?.querySelectorAll(".qg-usage-breakdown__effort")).toHaveLength(0);

    // Opening is the browser's own disclosure state; nothing here needs script.
    if (breakdown !== null) breakdown.open = true;
    expect(breakdown?.open).toBe(true);
    expect(breakdown?.querySelector(".qg-usage-breakdown__row")?.textContent).toContain(
      "gpt-5.2-codex",
    );

    dispose();
  });

  it("marks each standalone import from its own import source, not its vendor", () => {
    const { target, dispose } = mount("remaining", {
      snapshot: { ...SNAPSHOT, accounts: [mistralAccount()] },
    });

    const markOf = (section: Element | null | undefined) =>
      section?.querySelector<HTMLElement>(".qg-card__identity > .qg-card__logo");

    // No Claude Agent or OpenAI card exists in this mount, so both imports stay
    // standalone. The import source decides the mark, never the vendor that
    // bills the same tokens: `codex` resolves to the OpenAI artwork and
    // `claude-code` to the Claude Agent artwork.
    const sections = [...target.querySelectorAll<HTMLElement>(".qg-usage-imported")];
    expect(sections.map((section) => section.dataset.usageHarness)).toEqual([
      "claude-code",
      "codex",
    ]);
    const [claudeCode, codex] = sections;
    expect(markOf(claudeCode)?.dataset.providerLogo).toBe("claude-agent");
    expect(markOf(codex)?.dataset.providerLogo).toBe("openai");
    expect(markOf(claudeCode)?.style.getPropertyValue("--qg-provider-logo")).toContain(
      "/assets/providers/claude-agent.svg",
    );
    expect(markOf(codex)?.style.getPropertyValue("--qg-provider-logo")).toContain(
      "/assets/providers/openai.svg",
    );

    // The mark is decorative; the harness name beside it carries the identity,
    // and it is the harness name, never a vendor product name.
    expect(markOf(claudeCode)?.getAttribute("aria-hidden")).toBe("true");
    expect(claudeCode?.querySelector(".qg-card__provider")?.textContent).toBe("Claude Code");
    expect(codex?.querySelector(".qg-card__provider")?.textContent).toBe("Codex");
    expect(target.querySelector('[data-usage-harness] [data-provider-logo="mistral"]')).toBeNull();
    expect(target.querySelector('[data-usage-harness] [data-provider-logo="generic"]')).toBeNull();

    dispose();
  });

  it("leaves the Mistral card's mark, label and two budget rows alone", () => {
    const { target, dispose } = mount("remaining", {
      snapshot: { ...SNAPSHOT, accounts: [mistralAccount()] },
    });

    const card = target.querySelector<HTMLElement>("article.qg-usage-account");
    expect(card).not.toBeNull();
    // The vendor identity is untouched by the harness marks: the card keeps the
    // Mistral mark and the Mistral Vibe label, and no harness mark reaches it.
    expect(card?.querySelector<HTMLElement>(".qg-card__logo")?.dataset.providerLogo).toBe(
      "mistral",
    );
    expect(card?.querySelector(".qg-card__provider")?.textContent).toBe("Mistral Vibe");
    expect(card?.querySelector('[data-provider-logo="claude-agent"]')).toBeNull();
    expect(card?.querySelector('[data-provider-logo="openai"]')).toBeNull();
    expect(card?.textContent).not.toContain("Claude Code");
    expect(card?.textContent).not.toContain("Codex");
    // Vibe and Studio stay two rows of the one Mistral billing card.
    const rows = [...(card?.querySelectorAll<HTMLElement>(".qg-usage-window__title") ?? [])].map(
      (title) => title.textContent,
    );
    expect(rows).toEqual(["Vibe", "Studio"]);

    // Neither harness is billed by this card, so neither joins it: a Mistral
    // login can charge for a Claude Code session, but nothing in the payload
    // says so, and the section stays standalone rather than claiming it.
    expect(card?.querySelector(".qg-usage-breakdown")).toBeNull();
    expect(card?.querySelector("[data-usage-harness]")).toBeNull();
    const sections = [...target.querySelectorAll<HTMLElement>(".qg-usage-imported")];
    expect(sections).toHaveLength(2);
    expect(sections[0]?.querySelector<HTMLElement>(".qg-card__logo")?.dataset.providerLogo).toBe(
      "claude-agent",
    );
    expect(sections[1]?.querySelector<HTMLElement>(".qg-card__logo")?.dataset.providerLogo).toBe(
      "openai",
    );

    dispose();
  });

  it("renders only the enrichment's model list, never the snapshot's attribution rows", () => {
    // The fixture is the older payload shape: it still carries models,
    // per-interval activity, breakdown rows and attributed points.
    const window = SNAPSHOT.accounts[0]?.windows[0];
    expect(SNAPSHOT.models.length).toBeGreaterThan(0);
    expect(window?.breakdown.length).toBeGreaterThan(0);
    expect(window?.intervals.some((entry) => entry.activity.length > 0)).toBe(true);

    const { target, dispose } = mount("remaining");

    // The card's breakdown is the enrichment's one merged model list; the
    // snapshot's own per-window breakdown rows surface nowhere.
    const card = target.querySelector<HTMLElement>(".qg-usage-account");
    expect(card?.querySelector("details.qg-usage-breakdown")).not.toBeNull();
    const cardText = card?.textContent ?? "";
    expect(cardText).not.toContain("Model breakdown");
    expect(cardText).not.toContain("Unattributed");
    expect(cardText).not.toContain("unattributed");
    expect(cardText).not.toContain("est.");
    // `claude-sonnet-4-5` is a legacy breakdown row of this card's snapshot
    // window; its enrichment models are the OpenAI ones, so the name stays
    // absent while a real enrichment model is present.
    expect(cardText).not.toContain("claude-sonnet-4-5");
    expect(cardText).toContain("gpt-5.1-codex-mini");
    // No model is named as the cause of the change, and none carries a share.
    expect(cardText).not.toMatch(/caused by|of the change/i);
    expect(card?.querySelector("details.qg-usage-breakdown")?.textContent).not.toContain("%");

    // The charts still work: every window plots its history and stays inspectable.
    expect(target.querySelectorAll(".qg-usage-chart__line").length).toBeGreaterThan(0);
    expect(target.querySelectorAll(".qg-chart__surface")).toHaveLength(6);

    // Both harnesses are counted inside the cards their providers bill, so no
    // standalone section repeats them beside the view.
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(0);
    expect(target.querySelectorAll("[data-usage-harness]")).toHaveLength(0);
    dispose();
  });

  it("prints consumed allowance compactly, apart from the latest balance", () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const text = window?.textContent ?? "";

    // The header shows the latest balance only: the owner removed the
    // secondary "of the allowance" wording, so no consumed sentence is printed.
    expect(text).toContain("44% remaining");
    expect(text).not.toContain("of the allowance");
    expect(text).not.toContain("pp");
    expect(window?.querySelector(".qg-usage-window__change")).toBeNull();
    // The balance is the Quota card's own chip: same row classes, same text,
    // same severity data, never a look-alike badge.
    const badge = window?.querySelector(".qg-usage-window__badge");
    expect(badge?.classList.contains("qg-row")).toBe(true);
    expect(badge?.getAttribute("data-kind")).toBe("percent");
    expect(badge?.getAttribute("data-severity")).not.toBeNull();
    expect(badge?.querySelector(".qg-row__value")?.getAttribute("title")).toBe(
      "Latest observed balance",
    );
    expect(badge?.querySelector(".qg-row__value")?.textContent).toBe("44% remaining");

    // The tooltip names the unit in plain words and stays compact.
    window?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    const tooltip = window?.querySelector(".qg-usage-chart__tooltip")?.textContent ?? "";
    expect(tooltip).not.toContain("pp");
    dispose();
  });

  it("says nothing about attribution when recorded activity is unavailable", () => {
    const { target, dispose } = mount("remaining", {
      snapshot: { ...SNAPSHOT, activityUnavailable: true },
    });

    expect(target.querySelector(".qg-usage-view__notice")).toBeNull();
    expect(target.textContent).not.toContain("attribution");
    expect(target.textContent).not.toContain("attributed");
    expect(target.querySelectorAll(".qg-usage-account")).toHaveLength(3);
    dispose();
  });
});

describe("Usage recorded activity (D13)", () => {
  /**
   * The header totals are summed over that window's own elementary intervals,
   * so the expectation is summed from the payload's intervals here: a
   * card-wide total, or a repeated one, would not match.
   */
  function sumWindowTotals(window: {
    intervals: {
      tokens: { total: number; apiEquivalentCostUsd: number | null };
      unidentifiedTokens?: number;
      incomplete: boolean;
    }[];
  }): { tokens: number; cost: number; incomplete: boolean } {
    return window.intervals.reduce(
      (total, interval) => ({
        tokens: total.tokens + interval.tokens.total + (interval.unidentifiedTokens ?? 0),
        cost: total.cost + (interval.tokens.apiEquivalentCostUsd ?? 0),
        incomplete: total.incomplete || interval.incomplete,
      }),
      { tokens: 0, cost: 0, incomplete: false },
    );
  }

  it("reports each window's own recorded totals in its own header", () => {
    const { target, dispose } = mount("remaining");
    const cards = [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")];
    expect(cards).toHaveLength(3);

    let counted = 0;
    ACTIVITY.accounts.forEach((account, cardIndex) => {
      const charts = [
        ...(cards[cardIndex]?.querySelectorAll<HTMLElement>(".qg-usage-window") ?? []),
      ];
      if (account.state !== "recorded") {
        // No enrichment for this card: its headers carry the monitored figure
        // alone, never a made-up zero and never an empty slot.
        expect(charts.length).toBeGreaterThan(0);
        for (const chart of charts) {
          const stats = chart.querySelector(".qg-usage-window__stats")?.textContent ?? "";
          expect(stats).toMatch(/Monitored \d+%? usage/);
          expect(stats).not.toContain("tokens");
          expect(stats).not.toContain("$");
        }
        return;
      }
      expect(charts).toHaveLength(account.windows.length);
      account.windows.forEach((window, windowIndex) => {
        const stats = charts[windowIndex]?.querySelector(".qg-usage-window__stats")?.textContent;
        const totals = sumWindowTotals(window);
        expect(stats).toBeDefined();
        expect(stats).toContain(`${formatTokenCount(totals.tokens)} tokens`);
        expect(stats).toContain(`${totals.incomplete ? "≥" : "≈"} $${totals.cost.toFixed(2)}`);
        if (stats?.includes("Monitored")) expect(stats).toMatch(/Monitored \d+% usage/);
        counted += 1;
      });
    });
    // Two certified windows on the first card and three on the last one.
    expect(counted).toBe(5);
    // Every window keeps a header: the monitored figure needs no enrichment, so
    // the sixth window (the uncertified card) still shows one - without tokens.
    const headers = [...target.querySelectorAll(".qg-usage-window__stats")].map(
      (node) => node.textContent ?? "",
    );
    expect(headers).toHaveLength(6);
    expect(headers.filter((text) => text.includes("tokens"))).toHaveLength(5);

    // No account-level sentence survives anywhere on the view.
    expect(target.textContent).not.toContain("Recorded via");
    expect(target.textContent).not.toContain("all accounts");
    expect(target.textContent).not.toContain("$0.00");
    dispose();
  });

  it("drops totals whose intervals no longer match the window that is plotted", () => {
    const accountIndex = ACTIVITY.accounts.findIndex(
      (account) =>
        account.state === "recorded" && account.windows.some((w) => w.intervals.length > 0),
    );
    expect(accountIndex).toBeGreaterThanOrEqual(0);
    const account = ACTIVITY.accounts[accountIndex];
    const windowIndex = account?.windows.findIndex((w) => w.intervals.length > 0) ?? -1;
    expect(windowIndex).toBeGreaterThanOrEqual(0);

    const statsOf = (target: HTMLElement): string | undefined => {
      const card = target.querySelectorAll<HTMLElement>("article.qg-usage-account")[accountIndex];
      const window = card?.querySelectorAll<HTMLElement>(".qg-usage-window")[windowIndex];
      return window?.querySelector(".qg-usage-window__stats")?.textContent;
    };

    const honest = mount("remaining");
    const expected = statsOf(honest.target);
    expect(expected).toContain("tokens");
    honest.dispose();

    // A payload whose intervals describe other spans than the ones this chart
    // plots must not be summed here. Edge jitter between two reads is tolerated
    // (the intervals still overlap); a list from another span is not.
    const shifted = {
      ...ACTIVITY,
      accounts: ACTIVITY.accounts.map((entry, index) =>
        index !== accountIndex
          ? entry
          : {
              ...entry,
              windows: entry.windows.map((window, position) =>
                position !== windowIndex
                  ? window
                  : {
                      ...window,
                      intervals: window.intervals.map((interval) => ({
                        ...interval,
                        startMs: interval.startMs + 30 * DAY_MS,
                        endMs: interval.endMs + 30 * DAY_MS,
                      })),
                    },
              ),
            },
      ),
    };
    const mismatched = mount("remaining", { activity: shifted });
    const printed = statsOf(mismatched.target);
    expect(printed ?? "").not.toContain("tokens");
    expect(printed ?? "").not.toContain(expected as string);
    mismatched.dispose();
  });

  it("reads a partly matched enrichment as a lower bound, never as a complete total", () => {
    const honest = mount("remaining");
    const atomsOf = (target: HTMLElement, accountIndex: number, windowIndex: number) => {
      const card = target.querySelectorAll<HTMLElement>("article.qg-usage-account")[accountIndex];
      const window = card?.querySelectorAll<HTMLElement>(".qg-usage-window")[windowIndex];
      return [...(window?.querySelectorAll<HTMLElement>(".qg-usage-window__stat") ?? [])].map(
        (atom) => atom.textContent ?? "",
      );
    };

    // A certified window with more than one interval: dropping exactly one of
    // them leaves a real total that is still incomplete.
    let found: { accountIndex: number; windowIndex: number } | undefined;
    for (const [accountIndex, account] of ACTIVITY.accounts.entries()) {
      if (account.state !== "recorded") continue;
      const windowIndex = account.windows.findIndex((window) => window.intervals.length > 1);
      if (windowIndex >= 0) {
        found = { accountIndex, windowIndex };
        break;
      }
    }
    if (found === undefined) throw new Error("no multi-interval certified window in the fixture");
    const complete = atomsOf(honest.target, found.accountIndex, found.windowIndex);
    expect(complete).toHaveLength(3);
    expect(complete[2]).toMatch(/^≈ \$/);
    honest.dispose();

    const partial = {
      ...ACTIVITY,
      accounts: ACTIVITY.accounts.map((entry, index) =>
        index !== found.accountIndex
          ? entry
          : {
              ...entry,
              windows: entry.windows.map((window, position) =>
                position !== found.windowIndex
                  ? window
                  : {
                      ...window,
                      intervals: window.intervals.map((interval, intervalIndex) =>
                        intervalIndex === 0
                          ? {
                              ...interval,
                              startMs: interval.startMs + 30 * DAY_MS,
                              endMs: interval.endMs + 30 * DAY_MS,
                            }
                          : interval,
                      ),
                    },
              ),
            },
      ),
    };
    const mounted = mount("remaining", { activity: partial });
    const printed = atomsOf(mounted.target, found.accountIndex, found.windowIndex);
    // The numbers this window could still attribute are printed, and the price
    // of a total that lost an interval is a floor, not an approximation.
    expect(printed).toHaveLength(3);
    expect(printed[1]).toMatch(/tokens$/);
    expect(printed[2]).toMatch(/^≥ \$/);
    expect(printed).not.toEqual(complete);
    mounted.dispose();
  });

  it("keeps the monitored figure when the enrichment is loading or failed", () => {
    const loading = mount("remaining", { activity: "none" });
    // The charts are already there, and so is the figure that needs no enrichment.
    expect(loading.target.querySelectorAll(".qg-chart__surface")).toHaveLength(6);
    const loadingStats = loading.target.querySelectorAll(".qg-usage-window__stats");
    expect(loadingStats.length).toBeGreaterThan(0);
    for (const stats of loadingStats) {
      expect(stats.textContent).toMatch(/Monitored \d+%? usage/);
      expect(stats.textContent).not.toContain("tokens");
      expect(stats.textContent).not.toContain("$");
    }
    expect(loading.target.textContent).not.toContain("Loading recorded activity");
    loading.dispose();

    const failed = mount("remaining", { activity: "none", activityFailed: true });
    expect(failed.target.querySelectorAll(".qg-chart__surface")).toHaveLength(6);
    const failedStats = failed.target.querySelectorAll(".qg-usage-window__stats");
    expect(failedStats.length).toBe(loadingStats.length);
    for (const stats of failedStats) {
      expect(stats.textContent).toMatch(/Monitored \d+%? usage/);
      expect(stats.textContent).not.toContain("tokens");
    }
    // A failed read is a state, not an empty card: the note says so while the
    // monitored figure (which needs no enrichment) keeps printing.
    expect(failed.target.textContent).toContain("Recorded activity unavailable");
    failed.dispose();
  });

  /** Headers that actually carry recorded tokens, not the monitored figure. */
  function headersWithTokens(target: HTMLElement): string[] {
    return [...target.querySelectorAll(".qg-usage-window__stats")]
      .map((header) => header.textContent ?? "")
      .filter((text) => text.includes("tokens"));
  }

  /** The Claude Agent card: the fixture's one mixed-source recorded card. */
  function agentCard(target: HTMLElement): HTMLElement | undefined {
    return [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")].find((node) =>
      node.textContent?.includes("Claude Agent"),
    );
  }

  /** The fixture's activity payload with the Claude Agent card changed. */
  function withAgentCard(changed: Record<string, unknown>) {
    const agent = ACTIVITY.accounts.find((account) => account.providerId === "claude-agent");
    if (agent === undefined || agent.state !== "recorded") {
      throw new Error("the usage fixture has no recorded Claude Agent account");
    }
    return {
      ...ACTIVITY,
      accounts: ACTIVITY.accounts.map((account) =>
        account.accountKey === agent.accountKey ? { ...account, ...changed } : account,
      ),
    };
  }

  /**
   * A persisted snapshot is a read from before this page existed, so its
   * intervals no longer line up with the plot on screen. It still describes the
   * same windows, and the owner asked for the last known numbers on screen with
   * a spinner rather than an empty header.
   */
  it("prints every recorded card's last known numbers from a retained snapshot", () => {
    const drift = 30 * DAY_MS;
    const retained = {
      ...ACTIVITY,
      stale: true as const,
      accounts: ACTIVITY.accounts.map((account) =>
        account.state !== "recorded"
          ? account
          : {
              ...account,
              windows: account.windows.map((window) => ({
                rowId: window.rowId,
                intervals: window.intervals.map((interval) => ({
                  ...interval,
                  startMs: interval.startMs + drift,
                  endMs: interval.endMs + drift,
                })),
              })),
            },
      ),
    };
    const { target, dispose } = mount("remaining", { activity: retained });

    // Both recorded cards print their numbers at the same moment: one card is
    // never behind its sibling on the same payload.
    const windows = ACTIVITY.accounts.reduce(
      (count, account) => count + (account.state === "recorded" ? account.windows.length : 0),
      0,
    );
    expect(windows).toBeGreaterThan(1);
    expect(headersWithTokens(target)).toHaveLength(windows);
    dispose();
  });

  /**
   * A card whose own read could not certify keeps its last known numbers and
   * names the failure; the busy marker follows the sync, not the age of the
   * numbers, so a finished or failed sync stops it.
   */
  it("keeps a failed part's last known numbers, named, and busy only while syncing", () => {
    const settled = mount("remaining", {
      activity: withAgentCard({ retainedAtMs: NOW - HOUR_MS }),
    });
    const settledCard = agentCard(settled.target);
    expect(settledCard).toBeDefined();
    expect(headersWithTokens(settledCard as HTMLElement).length).toBeGreaterThan(0);
    expect(settledCard?.querySelectorAll(".qg-inline-busy")).toHaveLength(0);
    expect(settledCard?.textContent).toContain("Recorded activity unavailable");
    settled.dispose();

    const running = mount("remaining", {
      activity: withAgentCard({ retainedAtMs: NOW - HOUR_MS, syncing: true }),
    });
    const runningCard = agentCard(running.target);
    expect(runningCard?.querySelectorAll(".qg-inline-busy").length).toBeGreaterThan(0);
    expect(runningCard?.textContent).toContain("Recorded activity unavailable");
    running.dispose();
  });

  /**
   * A partial card whose sync still runs is loading, not broken: it shows the
   * numbers it has with the busy spinner, and names the source only once the
   * sync has failed.
   */
  it("marks a partial card busy while its sync runs instead of calling the source unreadable", () => {
    const running = mount("remaining", {
      activity: withAgentCard({ unavailableHarnesses: ["opencode"], syncing: true }),
    });
    const runningCard = agentCard(running.target);
    expect(runningCard?.querySelectorAll(".qg-inline-busy").length).toBeGreaterThan(0);
    expect(runningCard?.textContent).not.toContain("OpenCode history could not be read");
    running.dispose();

    const failed = mount("remaining", {
      activity: withAgentCard({ unavailableHarnesses: ["opencode"] }),
    });
    const failedCard = agentCard(failed.target);
    expect(failedCard?.querySelectorAll(".qg-inline-busy")).toHaveLength(0);
    expect(failedCard?.textContent).toContain("OpenCode history could not be read");
    failed.dispose();
  });

  /** A card with no numbers at all says so instead of standing empty. */
  it("names a card whose recorded read failed instead of leaving it empty", () => {
    const { target, dispose } = mount("remaining");
    const cards = [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")];
    // The fixture's second OpenAI account is the one that could not be read.
    expect(cards[1]?.textContent).toContain("Recorded activity unavailable");
    dispose();
  });

  it("keeps each header number whole, so a narrow card wraps instead of cutting it", () => {
    const { target, dispose } = mount("remaining");
    const headers = [...target.querySelectorAll<HTMLElement>(".qg-usage-window__stats")];
    expect(headers).toHaveLength(6);

    for (const header of headers) {
      const atoms = [...header.querySelectorAll<HTMLElement>(".qg-usage-window__stat")].map(
        (atom) => atom.textContent ?? "",
      );
      // One atom per number, and the separator between them is real text: the
      // header reads and copies exactly as it prints, and a break can only fall
      // between atoms - never inside "12.9M tokens" or "$3.92".
      expect(atoms.length).toBeGreaterThan(0);
      expect(header.textContent).toBe(atoms.join(" · "));
      for (const atom of atoms) {
        expect(atom).not.toContain("·");
        expect(atom).not.toContain("  ");
        expect(atom.trim()).toBe(atom);
      }
    }

    // The approved compact header on a certified window, in this order and
    // with nothing verbose beside it.
    const atoms = [...(headers[0]?.querySelectorAll(".qg-usage-window__stat") ?? [])].map(
      (atom) => atom.textContent ?? "",
    );
    expect(atoms).toHaveLength(3);
    expect(atoms[0]).toMatch(/^Monitored [\d<]+% usage$/);
    expect(atoms[1]).toMatch(/^(0|[\d.]+\w?) tokens$/);
    expect(atoms[2]).toMatch(/^(≈|≥) \$\d+\.\d{2}$/);
    expect(headers[0]?.textContent).toBe(atoms.join(" · "));
    dispose();
  });

  it("adds recorded tokens and API-equivalent cost to the inspected interval", async () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    window?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    await Promise.resolve();

    const tooltip = window?.querySelector(".qg-usage-chart__tooltip");
    const text = tooltip?.textContent ?? "";
    expect(text).toContain("Recorded tokens");
    expect(text).toContain("31.2M tokens");
    expect(text).toContain("API equivalent");
    expect(text).toContain("≈ $18.60");
    // Still compact: one time line, the observed rows and the activity rows.
    expect(tooltip?.querySelectorAll(".qg-usage-tooltip__row").length).toBeLessThanOrEqual(5);
    dispose();
  });

  it("sums the recorded activity of every interval inside the inspected step", async () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const surface = window?.querySelector<HTMLElement>(".qg-chart__surface");
    surface?.focus();
    // The first window's third step closes two intervals that both recorded
    // activity, so its readout is their sum rather than one interval's total.
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();

    const tooltip = window?.querySelector(".qg-usage-chart__tooltip");
    const text = tooltip?.textContent ?? "";
    expect(text).toContain("62.4M tokens");
    expect(text).toContain("≈ $37.20");
    // Per-model lines merge by model, heaviest first, and still add up to the
    // step's own token total.
    const lines = [...(tooltip?.querySelectorAll(".qg-usage-tooltip__model") ?? [])].map(
      (line) => line.textContent ?? "",
    );
    expect(lines).toEqual([
      "gpt-5.2-codex · 42.0M tokens · ≈ $25.00",
      "gpt-5.2 · 16.4M tokens · ≈ $9.60",
      "gpt-5.1-codex-mini · 4.0M tokens · ≈ $2.60",
    ]);
    expect(text).not.toContain("more ·");
    dispose();
  });

  it("lists the inspected interval's recorded tokens per model", async () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    window?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    await Promise.resolve();

    const tooltip = window?.querySelector(".qg-usage-chart__tooltip");
    const lines = [...(tooltip?.querySelectorAll(".qg-usage-tooltip__model") ?? [])].map(
      (line) => line.textContent ?? "",
    );
    // Heaviest first, one line per model, below the interval's own totals.
    expect(lines).toEqual([
      "gpt-5.2-codex · 21.0M tokens · ≈ $12.50",
      "gpt-5.2 · 8.2M tokens · ≈ $4.80",
      "gpt-5.1-codex-mini · 2.0M tokens · ≈ $1.30",
    ]);
    const text = tooltip?.textContent ?? "";
    expect(text.indexOf("Recorded tokens")).toBeLessThan(text.indexOf("gpt-5.2-codex"));
    expect(text.indexOf("API equivalent")).toBeLessThan(text.indexOf("gpt-5.2-codex"));
    // Recorded quantities only: no model is named as the cause of the change.
    expect(text).not.toMatch(/caused by|of the change/i);
    dispose();
  });

  it("caps the per-model lines at five and summarises the rest", async () => {
    const total = (tokens: number) => ({
      input: tokens,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: tokens,
      apiEquivalentCostUsd: tokens / 1_000_000,
      unpricedTokens: 0,
      unknownTokens: 0,
    });
    // Seven models, heaviest first, adding up to the interval's own total.
    const models = [700_000, 600_000, 500_000, 400_000, 300_000, 200_000, 100_000].map(
      (tokens, index) => ({
        modelId: `model-${7 - index}`,
        providerId: "openai",
        tokens: total(tokens),
        stepCount: 1,
      }),
    );
    const account = ACTIVITY.accounts[0];
    const payload = {
      ...ACTIVITY,
      accounts: [
        {
          ...account,
          windows: account.windows.map((window) => ({
            ...window,
            intervals: window.intervals.map((interval) => ({
              ...interval,
              tokens: total(2_800_000),
              models,
            })),
          })),
        },
        ...ACTIVITY.accounts.slice(1),
      ],
    };
    const { target, dispose } = mount("remaining", { activity: payload });
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    window?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    await Promise.resolve();

    const tooltip = window?.querySelector(".qg-usage-chart__tooltip");
    const lines = [...(tooltip?.querySelectorAll(".qg-usage-tooltip__model") ?? [])].map(
      (line) => line.textContent ?? "",
    );
    expect(lines).toEqual([
      "model-7 · 700k tokens · ≈ $0.70",
      "model-6 · 600k tokens · ≈ $0.60",
      "model-5 · 500k tokens · ≈ $0.50",
      "model-4 · 400k tokens · ≈ $0.40",
      "model-3 · 300k tokens · ≈ $0.30",
    ]);
    // The two models the limit left out are still accounted for, and the five
    // visible rows plus that summary are the interval's own total.
    expect(tooltip?.textContent).toContain("+2 more · 300k tokens · ≈ $0.30");
    expect(tooltip?.textContent).not.toContain("model-2");
    dispose();
  });

  it("says a step recorded nothing instead of printing zero", async () => {
    // Every interval of this card records nothing, so the step that sums them
    // has no activity either: it says so rather than printing a zero it never
    // measured.
    const zero = {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      reasoning: 0,
      total: 0,
      apiEquivalentCostUsd: null,
      unpricedTokens: 0,
      unknownTokens: 0,
    };
    const payload = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const account = payload.accounts[0];
    const empty = {
      ...payload,
      accounts: [
        {
          ...account,
          windows: account.windows.map((window) => ({
            ...window,
            intervals: window.intervals.map((interval) => ({
              ...interval,
              tokens: zero,
              stepCount: 0,
              incomplete: false,
              models: [],
            })),
          })),
        },
        ...payload.accounts.slice(1),
      ],
    };
    const { target, dispose } = mount("remaining", { activity: empty });
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    window?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    await Promise.resolve();

    const tooltip = window?.querySelector(".qg-usage-chart__tooltip");
    const text = tooltip?.textContent ?? "";
    expect(text).toContain("No recorded activity");
    expect(text).not.toContain("0 tokens");
    expect(text).not.toContain("$0.00");
    // A step that recorded nothing names no model at all.
    expect(tooltip?.querySelectorAll(".qg-usage-tooltip__model")).toHaveLength(0);
    expect(text).not.toContain("more ·");
    dispose();
  });

  it("never says an interval recorded nothing when the two reads disagree", async () => {
    const payload = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const account = payload.accounts[0];
    const window = account.windows[0];
    // The enrichment was generated a moment after the chart: its first
    // interval ends one millisecond later, so the bounds cannot be matched.
    const shifted = {
      ...payload,
      accounts: [
        {
          ...account,
          windows: [
            {
              ...window,
              intervals: window.intervals.map((interval, index) =>
                index === 0 ? { ...interval, endMs: interval.endMs + 1 } : interval,
              ),
            },
            ...account.windows.slice(1),
          ],
        },
        ...payload.accounts.slice(1),
      ],
    };
    const { target, dispose } = mount("remaining", { activity: shifted });

    const chart = target.querySelector<HTMLElement>(".qg-usage-window");
    chart?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    await Promise.resolve();

    const text = chart?.querySelector(".qg-usage-chart__tooltip")?.textContent ?? "";
    // A failed match proves nothing about the interval: no zero, no "none".
    expect(text).not.toContain("No recorded activity");
    expect(text).not.toContain("0 tokens");
    dispose();
  });

  it("says nothing about recorded activity for a row with no billing link", async () => {
    const payload = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const account = payload.accounts[0];
    // The enrichment lists no interval totals for this window: its row has no
    // verified billing link, which is not the same as an interval recording
    // nothing.
    const withoutRows = {
      ...payload,
      accounts: [{ ...account, windows: [] }, ...payload.accounts.slice(1)],
    };
    const { target, dispose } = mount("remaining", { activity: withoutRows });

    const chart = target.querySelector<HTMLElement>(".qg-usage-window");
    chart?.querySelector<HTMLElement>(".qg-chart__surface")?.focus();
    await Promise.resolve();

    const text = chart?.querySelector(".qg-usage-chart__tooltip")?.textContent ?? "";
    expect(text).not.toContain("No recorded activity");
    expect(text).not.toContain("Recorded tokens");
    dispose();
  });

  it("keeps every harness inside the cards its provider bills, never beside them twice", () => {
    const { target, dispose } = mount("remaining");
    // Owner requirement (stop repeating a harness as a large standalone card
    // where it is now represented inside a card): both harnesses' providers
    // have cards here (two OpenAI, one Claude Agent), so no harness section
    // exists at all — the merged breakdown is the only place its numbers appear.
    expect(target.querySelectorAll("[data-usage-harness]")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(0);
    const cards = [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")];
    // The recorded cards carry the merged picture, each from its own entry, and
    // each note names exactly the sources that fed that card. The uncertified
    // card names the failed read, because a card that recorded nothing in this
    // read is never silently empty.
    const notes = cards
      .map((card) => card.querySelector(".qg-usage-account__sources")?.textContent ?? "")
      .filter((text) => text.length > 0);
    expect(notes).toEqual([
      "Includes OpenCode and Codex history",
      "Recorded activity unavailable",
      "Includes OpenCode and Claude Code history",
    ]);
    dispose();
  });

  it("falls back to OpenCode's numbers with an honest note when a harness read fails", () => {
    const agent = SNAPSHOT.accounts.find((account) => account.providerId === "claude-agent");
    if (agent === undefined) throw new Error("the usage fixture has no Claude Agent account");
    const opencodeTokens = {
      input: 100_000,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 100_000,
      apiEquivalentCostUsd: 1.5,
      unpricedTokens: 0,
      unknownTokens: 0,
    };
    // The Claude Code read failed for this card: its tokens are in no number,
    // the sources note names only what contributed, and the harness's absence is
    // a named state instead of a silent gap.
    const activity = {
      ...ACTIVITY,
      accounts: ACTIVITY.accounts.map((entry) =>
        entry.accountKey !== agent.accountKey
          ? entry
          : {
              accountKey: entry.accountKey,
              providerId: entry.providerId,
              state: "recorded" as const,
              scope: "provider" as const,
              sources: ["opencode" as const],
              tokens: opencodeTokens,
              stepCount: 3,
              incomplete: false,
              models: [
                {
                  modelId: "claude-haiku-4-5",
                  providerId: "anthropic",
                  tokens: opencodeTokens,
                  stepCount: 3,
                },
              ],
              unavailableHarnesses: ["opencode" as const, "claude-code" as const],
              windows: entry.state === "recorded" ? entry.windows : [],
            },
      ),
    };
    const { target, dispose } = mount("remaining", { activity });

    const card = [...target.querySelectorAll<HTMLElement>("article.qg-usage-account")].find(
      (node) => node.textContent?.includes("Claude Agent"),
    );
    expect(card).toBeDefined();
    const notes = [
      ...(card?.querySelectorAll<HTMLElement>(".qg-usage-account__sources p") ?? []),
    ].map((note) => note.textContent);
    expect(notes).toEqual([
      "OpenCode history could not be read",
      "Claude Code history could not be read",
    ]);
    // The card keeps the numbers that did answer, never a zero.
    const summary = card?.querySelector("details.qg-usage-breakdown summary")?.textContent ?? "";
    expect(summary).toContain("3 steps");
    expect(summary).toContain("100k tokens");
    expect(summary).toContain("≈ $1.50 API-equivalent");
    expect(card?.querySelector("details.qg-usage-breakdown")?.textContent).toContain(
      "claude-haiku-4-5",
    );

    dispose();
  });
});

describe("Usage route", () => {
  const CARD_ID = "synthetic-openai-work";
  const ROW_ID = "five_hour";

  function quotaSnapshot(cards: ProviderCard[], stale = false): QuotaSnapshot {
    return {
      generatedAtMs: NOW,
      stale,
      timeZone: "UTC",
      providers: { cards, enabledCards: "auto", enabledProviders: "auto", polledAtMs: NOW },
    } as unknown as QuotaSnapshot;
  }

  /**
   * Recorded headers are the view's only visible enrichment evidence. The
   * monitored figure prints without enrichment, so this counts the headers that
   * actually carry recorded tokens - otherwise the race tests below could not
   * tell one payload from another.
   */
  function recordedHeaders(target: HTMLElement): string[] {
    return [...target.querySelectorAll(".qg-usage-window__stats")]
      .map((header) => header.textContent ?? "")
      .filter((text) => text.includes("tokens"));
  }

  function runwayCard(): ProviderCard {
    return providerCard({
      cardId: CARD_ID as never,
      rows: [
        percentRow({
          rowId: ROW_ID as never,
          resetAtIso: new Date(NOW + 3 * HOUR_MS).toISOString(),
          runway: {
            kind: "before_reset",
            projectedAtIso: new Date(NOW + 2 * HOUR_MS).toISOString(),
          },
        }),
      ],
    });
  }

  function mountUsageRoute(options: {
    cards?: ProviderCard[];
    stale?: boolean;
    withQuotaQuery: boolean;
    /** The enrichment read for this mount; defaults to the synthetic payload. */
    activity?: (input: { range: UsageRangeKey }) => Promise<unknown>;
    /** Reactive shell tokens, so a mount can simulate an invalidation. */
    reloadToken?: () => number;
    activityReloadToken?: () => number;
    usageHistoryToken?: () => number;
  }): {
    target: HTMLElement;
    quotaCalls: () => { count: number; refreshed: boolean };
    usageCalls: () => number;
    activityCalls: () => number;
  } {
    const snapshot = buildSyntheticUsageSnapshot({
      range: "current",
      nowMs: NOW,
      runwayLink: { accountKey: CARD_ID, rowId: ROW_ID },
    });
    const calls = { count: 0, refreshed: false };
    let usageReads = 0;
    let activityReads = 0;
    const activity =
      options.activity ??
      (async (input: { range: UsageRangeKey }) => ({
        ...buildSyntheticUsageActivity({ range: input.range, nowMs: NOW }),
      }));
    const client = {
      usage: async (input: { range: UsageRangeKey }) => {
        usageReads += 1;
        return { ...snapshot, range: input.range };
      },
      usageActivity: async (input: { range: UsageRangeKey }) => {
        activityReads += 1;
        return await activity(input);
      },
      quota: async (input?: { refresh?: boolean }) => {
        calls.count += 1;
        calls.refreshed = calls.refreshed || input?.refresh === true;
        return quotaSnapshot(options.cards ?? [], options.stale ?? false);
      },
    } as unknown as DashboardDataSource;
    const quotaQuery = createQuotaQuery((refresh) =>
      client.quota(refresh ? { refresh: true } : undefined),
    );

    const target = document.createElement("div");
    document.body.append(target);
    render(
      () =>
        createComponent(UsageRoute, {
          client,
          route: { name: "usage", usageRange: "current" } as never,
          get reloadToken() {
            return options.reloadToken?.() ?? 0;
          },
          get activityReloadToken() {
            return options.activityReloadToken?.() ?? 0;
          },
          get usageHistoryToken() {
            return options.usageHistoryToken?.() ?? 0;
          },
          reconnectEpoch: 0,
          preferences: { percentMode: "remaining", detailed: false },
          onStale: () => {},
          ...(options.withQuotaQuery ? { quotaQuery } : {}),
        }),
      target,
    );
    return {
      target,
      quotaCalls: () => calls,
      usageCalls: () => usageReads,
      activityCalls: () => activityReads,
    };
  }

  /**
   * The owner's cold open: the host answered from its last known snapshot
   * before the worker could revalidate it. The numbers paint at once, the
   * header says they are being updated, and the fresh read replaces them
   * without blanking the card.
   */
  it("paints a retained enrichment at once, marked busy, until the fresh read lands", async () => {
    const [activityToken, setActivityToken] = createSignal(0);
    let reads = 0;
    const fresh = buildSyntheticUsageActivity({ range: "current", nowMs: NOW });
    const { target } = mountUsageRoute({
      withQuotaQuery: false,
      activityReloadToken: activityToken,
      activity: async () => {
        reads += 1;
        return reads === 1 ? { ...fresh, stale: true } : fresh;
      },
    });

    await vi.waitFor(() => expect(recordedHeaders(target).length).toBeGreaterThan(0));
    // Nothing is in flight here: the payload itself is a revalidating one.
    expect(target.querySelectorAll(".qg-inline-busy").length).toBeGreaterThan(0);
    const retained = recordedHeaders(target);

    setActivityToken(1);
    await vi.waitFor(() => expect(target.querySelectorAll(".qg-inline-busy")).toHaveLength(0));
    expect(recordedHeaders(target)).toEqual(retained);
    document.body.replaceChildren();
  });

  it("shows the runway when /usage is opened directly, from the shared quota query", async () => {
    const { target, quotaCalls } = mountUsageRoute({ cards: [runwayCard()], withQuotaQuery: true });

    await vi.waitFor(() =>
      expect(target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(1),
    );
    // An ordinary quota read: the same cached snapshot the Quota route serves,
    // never a forced provider refresh.
    expect(quotaCalls().count).toBeGreaterThan(0);
    expect(quotaCalls().refreshed).toBe(false);
    document.body.replaceChildren();
  });

  it("suppresses the runway on a stale quota payload, as the quota cards do", async () => {
    const { target } = mountUsageRoute({
      cards: [runwayCard()],
      stale: true,
      withQuotaQuery: true,
    });

    await vi.waitFor(() => expect(target.querySelector(".qg-usage-account")).not.toBeNull());
    expect(target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(0);
    document.body.replaceChildren();
  });

  it("never consumes a pending forced quota retry from the Usage read", async () => {
    const forcedFlags: boolean[] = [];
    let settleFirst: ((snapshot: QuotaSnapshot) => void) | undefined;
    const quotaQuery = createQuotaQuery((refresh) => {
      forcedFlags.push(refresh);
      if (forcedFlags.length === 1) {
        return new Promise<QuotaSnapshot>((resolve) => {
          settleFirst = resolve;
        });
      }
      return Promise.resolve(quotaSnapshot([runwayCard()], false));
    });
    // A manual refresh on Quota is cut off by a reconnect before it settles.
    void quotaQuery.refresh();
    quotaQuery.reconnected();
    settleFirst?.(quotaSnapshot([runwayCard()], false));

    // Usage is the first reader after the reconnect: an ordinary read only.
    await quotaQuery.read({ changed: true, passive: true });
    expect(forcedFlags).toEqual([true, false]);
    // The forced retry is still owed to the Quota surface.
    await quotaQuery.read({ changed: true });
    expect(forcedFlags).toEqual([true, false, true]);
  });

  it("hides a pre-reconnect runway until a quota read in the new epoch applies", async () => {
    const snapshot = buildSyntheticUsageSnapshot({
      range: "current",
      nowMs: NOW,
      runwayLink: { accountKey: CARD_ID, rowId: ROW_ID },
    });
    let pending: ((value: QuotaSnapshot) => void) | undefined;
    let quotaReads = 0;
    const quotaQuery = createQuotaQuery(() => {
      quotaReads += 1;
      if (quotaReads === 1) return Promise.resolve(quotaSnapshot([runwayCard()], false));
      return new Promise<QuotaSnapshot>((resolve) => {
        pending = resolve;
      });
    });
    const client = {
      usage: async (input: { range: UsageRangeKey }) => ({ ...snapshot, range: input.range }),
    } as unknown as DashboardDataSource;
    const [reconnectEpoch, setReconnectEpoch] = createSignal(0);
    const target = document.createElement("div");
    document.body.append(target);
    render(
      () =>
        createComponent(UsageRoute, {
          client,
          route: { name: "usage", usageRange: "current" } as never,
          reloadToken: 0,
          get reconnectEpoch() {
            return reconnectEpoch();
          },
          preferences: { percentMode: "remaining", detailed: false },
          onStale: () => {},
          quotaQuery,
        }),
      target,
    );
    await vi.waitFor(() =>
      expect(target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(1),
    );

    // Reconnect: the shell keeps the old payload, but the new quota read is slow.
    quotaQuery.reconnected();
    setReconnectEpoch(1);
    await vi.waitFor(() => expect(pending).toBeDefined());
    expect(target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(0);

    pending?.(quotaSnapshot([runwayCard()], false));
    await vi.waitFor(() =>
      expect(target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(1),
    );
    document.body.replaceChildren();
  });

  it("paints the charts while the enrichment is still loading", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { target } = mountUsageRoute({
      withQuotaQuery: false,
      activity: async () => {
        await gate;
        return buildSyntheticUsageActivity({ range: "current", nowMs: NOW });
      },
    });

    // Charts first: the enrichment is a separate read and never blocks them.
    await vi.waitFor(() => expect(target.querySelectorAll(".qg-chart__surface")).toHaveLength(6));
    expect(recordedHeaders(target)).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-breakdown")).toHaveLength(0);

    release();
    await vi.waitFor(() => expect(recordedHeaders(target).length).toBeGreaterThan(0));
    // Both recorded cards carry a merged breakdown, and no harness section
    // stands alone because both harnesses' providers have cards.
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(0);
    expect(target.querySelectorAll("[data-usage-harness]")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-breakdown")).toHaveLength(2);
    document.body.replaceChildren();
  });

  it("re-joins an enrichment read the host timed out on", async () => {
    const hostTimeout = {
      name: "ClientError",
      reason: "Transport",
      cause: new DOMException("The operation timed out", "TimeoutError"),
    };
    let calls = 0;
    const { target } = mountUsageRoute({
      withQuotaQuery: false,
      activity: async () => {
        calls += 1;
        if (calls === 1) throw hostTimeout;
        return buildSyntheticUsageActivity({ range: "current", nowMs: NOW });
      },
    });

    await vi.waitFor(() => expect(recordedHeaders(target).length).toBeGreaterThan(0));
    expect(calls).toBe(2);
    document.body.replaceChildren();
  });

  it("keeps the charts intact when the enrichment fails for good", async () => {
    const { target, activityCalls } = mountUsageRoute({
      withQuotaQuery: false,
      activity: async () => {
        throw new Error("analytics unavailable");
      },
    });

    // The read settled and failed: no number is printed at all, and the failure
    // is never shown as zero activity.
    await vi.waitFor(() => expect(activityCalls()).toBe(1));
    expect(recordedHeaders(target)).toHaveLength(0);
    expect(target.textContent).not.toContain("$0.00");
    // The chart read is untouched: every window still plots its own history.
    expect(target.querySelectorAll(".qg-chart__surface")).toHaveLength(6);
    expect(target.querySelectorAll(".qg-usage-chart__line").length).toBeGreaterThan(0);
    expect(target.querySelector(".qg-section[aria-label='Usage']")).not.toBeNull();
    document.body.replaceChildren();
  });

  it("drops a pre-invalidation enrichment when imported history is deleted", async () => {
    const [reloadToken, setReloadToken] = createSignal(0);
    const fresh = buildSyntheticUsageActivity({ range: "current", nowMs: NOW });
    // The pre-invalidation payload still counts the rows that were just deleted.
    const stale = {
      ...fresh,
      accounts: [{ ...fresh.accounts[0], state: "not-recorded" }, ...fresh.accounts.slice(1)],
    };
    let reads = 0;
    let releaseFirst: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const { target, activityCalls } = mountUsageRoute({
      withQuotaQuery: false,
      reloadToken,
      activity: async () => {
        reads += 1;
        if (reads === 1) {
          await gate;
          return stale;
        }
        return fresh;
      },
    });

    await vi.waitFor(() => expect(target.querySelector(".qg-usage-account")).not.toBeNull());
    expect(recordedHeaders(target)).toHaveLength(0);

    // The host invalidates both reads after the delete (quota.changed).
    setReloadToken(1);
    await vi.waitFor(() => expect(activityCalls()).toBe(2));

    // The superseded read settles last; its payload must never paint, so the
    // only numbers that can appear are the replacement's. The stale payload
    // marks the first account not-recorded, so that card's windows are the
    // discriminator: they carry totals only when the replacement won.
    releaseFirst();
    await vi.waitFor(() => expect(recordedHeaders(target).length).toBeGreaterThan(0));
    const firstCard = target.querySelector<HTMLElement>(".qg-usage-account");
    expect(firstCard).not.toBeNull();
    const firstCardHeaders = firstCard === null ? [] : recordedHeaders(firstCard);
    expect(firstCardHeaders.length).toBeGreaterThan(0);
    expect(firstCardHeaders[0]).toContain("tokens");
    document.body.replaceChildren();
  });

  it("keeps the last known numbers while a history change revalidates them", async () => {
    const [reloadToken, setReloadToken] = createSignal(0);
    const [usageHistoryToken, setUsageHistoryToken] = createSignal(0);
    const recorded = buildSyntheticUsageActivity({ range: "current", nowMs: NOW });
    // The replacement no longer counts a deleted import's rows on the last card.
    const afterChange = {
      ...recorded,
      accounts: [...recorded.accounts.slice(0, -1), { ...recorded.accounts.at(-1), stepCount: 1 }],
    };
    let reads = 0;
    let releaseReplacement: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseReplacement = resolve;
    });
    const { target, usageCalls, activityCalls } = mountUsageRoute({
      withQuotaQuery: false,
      reloadToken,
      usageHistoryToken,
      activity: async () => {
        reads += 1;
        if (reads === 1) return recorded;
        await gate;
        return afterChange;
      },
    });

    await vi.waitFor(() => expect(recordedHeaders(target).length).toBeGreaterThan(0));
    const before = recordedHeaders(target);
    const chartReads = usageCalls();

    // The import or delete invalidates both Usage reads in one quota.changed
    // event, exactly as a routine import while the owner keeps coding does.
    setUsageHistoryToken(1);
    setReloadToken(1);

    // Nothing blanks while the replacement loads: the last known values stay,
    // and an inline spinner says they are being updated.
    await vi.waitFor(() => expect(activityCalls()).toBeGreaterThan(1));
    expect(recordedHeaders(target)).toEqual(before);
    expect(target.querySelectorAll(".qg-inline-busy").length).toBeGreaterThan(0);
    expect(usageCalls()).toBe(chartReads + 1);

    releaseReplacement();
    await vi.waitFor(() => expect(target.querySelectorAll(".qg-inline-busy")).toHaveLength(0));
    // The replacement replaced what it revalidated instead of clearing it.
    expect(recordedHeaders(target).length).toBeGreaterThan(0);
    expect(target.textContent).not.toContain("$0.00");
    document.body.replaceChildren();
  });

  /**
   * The chart read and the enrichment read are two requests with their own
   * clock. A finite range clips each interval to `[now - duration, now]`, so an
   * interval that reached the axis edge carries a different `startMs` in each
   * payload. Summing only exact-bound matches silently dropped such intervals —
   * a card with two intervals lost its numbers entirely.
   */
  it("keeps a window's numbers when the enrichment's bounds moved at the axis edge", () => {
    const drift = 90 * 60 * 1000;
    const activity = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const shifted = {
      ...activity,
      accounts: activity.accounts.map((account) => ({
        ...account,
        ...("windows" in account && Array.isArray(account.windows)
          ? {
              windows: account.windows.map((window) => ({
                rowId: window.rowId,
                intervals: window.intervals.map((interval, index) =>
                  index === 0 ? { ...interval, startMs: interval.startMs - drift } : interval,
                ),
              })),
            }
          : {}),
      })),
    };

    const baseline = mount("remaining", { activity });
    const steady = recordedHeaders(baseline.target);
    baseline.dispose();

    const drifted = mount("remaining", { activity: shifted as never });
    expect(recordedHeaders(drifted.target)).toEqual(steady);
    expect(recordedHeaders(drifted.target).length).toBeGreaterThan(0);
  });

  /**
   * One window over one recorded span: the header and the breakdown describe
   * the same card over the same span, so they must print the same token total.
   */
  it("prints a window total the card breakdown agrees with when one window covers the plot", () => {
    const start = NOW - 2 * HOUR_MS;
    const first = { startMs: start, endMs: NOW - HOUR_MS };
    const second = { startMs: NOW - HOUR_MS, endMs: NOW };
    const snapshot = {
      generatedAtMs: NOW,
      range: "24h",
      timeZone: "UTC",
      span: { startMs: start, endMs: NOW },
      accounts: [
        {
          accountKey: "synthetic-claude-agent",
          providerId: "claude-agent",
          providerLabel: "Claude Agent",
          source: "opencode-poll",
          windows: [
            {
              rowId: "window:five_hour" as RowId,
              label: "5h limit",
              metric: { kind: "window" as const, window: "five_hour" as const },
              measurement: "provider-observed" as const,
              axis: { startMs: start, endMs: NOW },
              coverage: { observedMs: 2 * HOUR_MS, sampleCount: 3 },
              points: [
                { startMs: start, endMs: start, remainingPercent: 80, sampleCount: 1 },
                {
                  startMs: NOW - HOUR_MS,
                  endMs: NOW - HOUR_MS,
                  remainingPercent: 70,
                  sampleCount: 1,
                },
                { startMs: NOW, endMs: NOW, remainingPercent: 60, sampleCount: 1 },
              ].map((point) => ({ ...point, source: "opencode-poll" as const })),
              links: [{ kind: "observed" as const }, { kind: "observed" as const }],
              intervals: [
                {
                  fromPoint: 0,
                  toPoint: 1,
                  startMs: first.startMs,
                  endMs: first.endMs,
                  previousRemainingPercent: 80,
                  currentRemainingPercent: 70,
                  link: "observed" as const,
                  burnPercentPoints: 10,
                  attributedBurnPercentPoints: 0,
                  unattributedBurnPercentPoints: 10,
                  activity: [],
                },
                {
                  fromPoint: 1,
                  toPoint: 2,
                  startMs: second.startMs,
                  endMs: second.endMs,
                  previousRemainingPercent: 70,
                  currentRemainingPercent: 60,
                  link: "observed" as const,
                  burnPercentPoints: 10,
                  attributedBurnPercentPoints: 0,
                  unattributedBurnPercentPoints: 10,
                  activity: [],
                },
              ],
              totals: {
                observedBurnPercentPoints: 20,
                attributedBurnPercentPoints: 0,
                unattributedBurnPercentPoints: 20,
              },
              breakdown: [],
            },
          ],
        },
      ],
      models: [],
      imports: { claudeCode: false, codex: false },
    } as unknown as UsageSnapshot;
    const tokens = (input: number, cost: number) => ({
      input,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: input,
      apiEquivalentCostUsd: cost,
      unpricedTokens: 0,
      unknownTokens: 0,
    });
    const activity = {
      generatedAtMs: NOW,
      range: "24h",
      timeZone: "UTC",
      span: { startMs: start, endMs: NOW },
      accounts: [
        {
          accountKey: "synthetic-claude-agent",
          providerId: "claude-agent",
          state: "recorded" as const,
          scope: "provider" as const,
          sources: ["opencode" as const],
          tokens: tokens(1500, 1.5),
          stepCount: 3,
          incomplete: false,
          models: [{ modelId: "claude-sonnet", tokens: tokens(1500, 1.5), stepCount: 3 }],
          windows: [
            {
              rowId: "window:five_hour",
              intervals: [
                {
                  index: 0,
                  startMs: first.startMs,
                  endMs: first.endMs,
                  tokens: tokens(1000, 1),
                  stepCount: 2,
                  incomplete: false,
                },
                {
                  index: 1,
                  startMs: second.startMs,
                  endMs: second.endMs,
                  tokens: tokens(500, 0.5),
                  stepCount: 1,
                  incomplete: false,
                },
              ],
            },
          ],
        },
      ],
      imports: { claudeCode: false, codex: false },
      importedActivity: [],
    } as unknown as Parameters<typeof UsageView>[0]["activity"];

    const { target } = mount("remaining", { snapshot, activity });
    expect(recordedHeaders(target)).toHaveLength(1);
    const header = recordedHeaders(target)[0] ?? "";
    const breakdown = target.querySelector(".qg-usage-breakdown__meta")?.textContent ?? "";
    const tokensOf = (text: string): string | undefined => /([\d.,]+[km]?) tokens/.exec(text)?.[1];
    // Both print the card's own total, so the two numbers are the same one.
    expect(tokensOf(header)).toBe(formatTokenCount(1500));
    expect(tokensOf(breakdown)).toBe(formatTokenCount(1500));
  });

  /**
   * In the live range every window has its own chart header, so its breakdown
   * group prints that header's number from that window's own intervals. The
   * group and the header share one summation; this pins that they agree on the
   * rendered page for every window, not only when one window covers the plot.
   */
  it("heads each live-range breakdown group with its window's own header total", () => {
    const snapshot = buildSyntheticUsageSnapshot({ range: "current", nowMs: NOW });
    const activity = buildSyntheticUsageActivity({ range: "current", nowMs: NOW });
    const { target, dispose } = mount("remaining", { snapshot, activity });
    const tokenAtom = (text: string | undefined): string | undefined =>
      /([\d.,]+[km]?) tokens/.exec(text ?? "")?.[1];
    let compared = 0;
    for (const card of target.querySelectorAll("article.qg-usage-account")) {
      if (card.querySelector("details.qg-usage-breakdown") === null) continue;
      const windows = [...card.querySelectorAll(".qg-usage-window")];
      const groups = [...card.querySelectorAll(".qg-usage-breakdown__group")];
      expect(groups).toHaveLength(windows.length);
      windows.forEach((window, index) => {
        const header = window.querySelector(".qg-usage-window__stats")?.textContent ?? undefined;
        const meta =
          groups[index]?.querySelector(".qg-usage-breakdown__group-meta")?.textContent ?? undefined;
        if (header === undefined) return;
        expect(tokenAtom(meta)).toBe(tokenAtom(header));
        compared += 1;
      });
    }
    expect(compared).toBeGreaterThan(0);
    dispose();
  });

  it("re-reads only the recorded activity for a new analytics generation", async () => {
    const [activityReloadToken, setActivityReloadToken] = createSignal(0);
    const { target, usageCalls, activityCalls } = mountUsageRoute({
      withQuotaQuery: false,
      activityReloadToken,
    });

    await vi.waitFor(() => expect(activityCalls()).toBe(1));
    await vi.waitFor(() => expect(target.querySelector(".qg-usage-account")).not.toBeNull());
    const chartReads = usageCalls();

    // An analytics generation only refreshes the enrichment: the chart read is
    // served from stored quota history and never re-derived by analytics.
    setActivityReloadToken(1);
    await vi.waitFor(() => expect(activityCalls()).toBe(2));
    expect(usageCalls()).toBe(chartReads);
    document.body.replaceChildren();
  });

  it("keeps working without a shared query and without cards", async () => {
    const { target } = mountUsageRoute({ withQuotaQuery: false });

    await vi.waitFor(() => expect(target.querySelector(".qg-usage-account")).not.toBeNull());
    expect(target.querySelectorAll(".qg-usage-chart__projection")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-chart__line").length).toBeGreaterThan(0);
    document.body.replaceChildren();
  });
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCT_STYLES = readFileSync(path.join(repoRoot, "src/ui/styles.css"), "utf8");

/** First exact rule body for a selector; an absent selector is an empty body. */
function cssRuleBody(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "s").exec(source)?.[1] ?? "";
}

/** Bodies of every `@container` block, nested braces included. */
function containerBlocks(source: string): string[] {
  const blocks: string[] = [];
  let start = source.indexOf("@container");
  while (start !== -1) {
    const open = source.indexOf("{", start);
    if (open === -1) break;
    let depth = 0;
    let cursor = open;
    for (; cursor < source.length; cursor += 1) {
      if (source[cursor] === "{") depth += 1;
      else if (source[cursor] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    blocks.push(source.slice(open + 1, cursor));
    start = source.indexOf("@container", cursor);
  }
  return blocks;
}

/**
 * The header is laid out from the card's own width and from text atoms, not
 * from a media query and not from one nowrap string: a narrow panel wraps the
 * numbers between them instead of cutting the last one off, and the strip that
 * carries no enrichment cannot take a different number of rows than the one
 * that does.
 */
describe("Usage header layout contract", () => {
  it("sizes the header by the card it sits in, never by the browser window", () => {
    expect(cssRuleBody(PRODUCT_STYLES, ".qg-usage-window")).toContain(
      "container-type: inline-size",
    );
    expect(PRODUCT_STYLES).toContain("@container (max-width: 400px)");
    const stacking = containerBlocks(PRODUCT_STYLES).filter((block) =>
      block.includes(".qg-usage-window__head"),
    );
    expect(stacking).toHaveLength(1);
    expect(stacking[0]).toContain("flex-direction: column");
    expect(stacking[0]).toContain("align-items: stretch");
  });

  it("breaks the line between numbers and never inside one", () => {
    const stats = cssRuleBody(PRODUCT_STYLES, ".qg-usage-window__stats");
    expect(stats).toContain("white-space: normal");
    expect(stats).not.toContain("nowrap");
    expect(stats).toContain("min-width: 0");
    expect(cssRuleBody(PRODUCT_STYLES, ".qg-usage-window__stat")).toContain("white-space: nowrap");
  });

  it("draws the latest-balance chip without the row divider or hover surface", () => {
    // The chip borrows `.qg-row` for its severity colours, so the row's own
    // divider and hover fill have to be reset on it alone.
    expect(cssRuleBody(PRODUCT_STYLES, ".qg-usage-window__badge")).toContain(
      "border-top-color: transparent",
    );
    const hover = /\.qg-usage-window__badge:hover[^{]*\{([^}]*)\}/s.exec(PRODUCT_STYLES)?.[1] ?? "";
    expect(hover).toContain("background: none");
    // Same specificity as `.qg-row:hover`, so the reset has to come after it.
    expect(PRODUCT_STYLES.indexOf(".qg-usage-window__badge:hover")).toBeGreaterThan(
      PRODUCT_STYLES.indexOf(".qg-row:hover"),
    );
  });

  it("lets the status rail move under the navigation instead of past the pane edge", () => {
    const chrome = cssRuleBody(PRODUCT_STYLES, ".qg-chrome");
    // The row keeps its height while both groups fit and grows when they do not,
    // so neither the status text nor the settings control leaves the pane.
    expect(chrome).toContain("flex-wrap: wrap");
    expect(chrome).toContain("flex: 0 0 48px");
  });
});

/**
 * The two defects the owner could see are layout, not markup: the right-hand
 * rail ran past the pane edge and the header took an extra row once the
 * recorded numbers landed. A local Chromium makes both measurable; CI may not
 * have one, so the check skips there. The browser itself is the run's resident
 * one (vitest.config.ts), so a probe never pays a cold start beside the rest
 * of the suite.
 */
const layoutBrowser = findLayoutBrowser();

/** The panel's top chrome and range control, as `panel.tsx` renders them. */
function panelShell(name: string, width: number, markup: string): string {
  const items = ["Current", "24h", "7d", "30d", "Lifetime"]
    .map(
      (label) =>
        `<button type="button" role="radio" aria-checked="${
          label === "7d" ? "true" : "false"
        }" tabindex="${label === "7d" ? 0 : -1}" data-slot="segmented-control-v2-item" class="qg-segmented__item"${
          label === "7d" ? " data-selected" : ""
        }>${label}</button>`,
    )
    .join("");
  return `<div class="probe-copy" style="width:${width}px">
    <div class="qg-native qg-panel-root" data-probe="${name}">
      <div class="qg-app">
        <header class="qg-chrome">
          <nav class="qg-topbar__brand" aria-label="Views">
            <button type="button" class="qg-topbar__link qg-nav-icon" aria-label="Quota">Quota</button>
            <button type="button" class="qg-topbar__link qg-nav-icon" aria-label="Analytics">Analytics</button>
          </nav>
          <div class="qg-topbar__actions">
            <div class="qg-stale-group"><span class="qg-stale">Display settings may be stale</span><button type="button" class="qg-stale__retry">Retry</button></div>
            <button type="button" class="qg-topbar__link" aria-label="Settings">Settings</button>
          </div>
        </header>
        <div class="qg-frame">
          <header class="qg-topbar">
            <div class="qg-topbar__left">
              <nav class="qg-frame-tab qg-analytics-tabs" aria-label="Quota views">
                <a href="#quota">Quota</a>
                <a href="#usage" aria-current="page">Usage</a>
              </nav>
            </div>
            <div class="qg-topbar__actions">
              <div role="radiogroup" aria-label="Usage range" class="qg-segmented qg-range qg-usage-range" data-slot="segmented-control-v2">${items}</div>
            </div>
          </header>
          <main class="qg-main">${markup}</main>
        </div>
      </div>
    </div>
  </div>`;
}

/**
 * One page, one viewport, every width stacked. The probe reads the two
 * stylesheets the product ships, so the rules it measures are the shipped ones.
 */
function layoutHarness(copies: readonly { name: string; width: number; markup: string }[]): string {
  const measure = `
const round = (value) => Math.round(value * 100) / 100;
const padRight = (element) => parseFloat(getComputedStyle(element).paddingRight) || 0;
const contentRight = (element) => round(element.getBoundingClientRect().right - padRight(element));
const panels = {};
for (const panel of document.querySelectorAll("[data-probe]")) {
  const chrome = panel.querySelector(".qg-chrome");
  const topbar = panel.querySelector(".qg-frame > .qg-topbar");
  const range = panel.querySelector(".qg-range");
  panels[panel.getAttribute("data-probe")] = {
    innerWidth: window.innerWidth,
    documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
    railOverflow: round(
      panel.querySelector(".qg-chrome .qg-topbar__actions").getBoundingClientRect().right -
        contentRight(chrome),
    ),
    rangeOverflow: round(range.getBoundingClientRect().right - contentRight(topbar)),
    statsOverflow: [...panel.querySelectorAll(".qg-usage-window__stats")].map((stats) =>
      round(stats.getBoundingClientRect().right - contentRight(stats.parentElement)),
    ),
    cardOverflow: [...panel.querySelectorAll(".qg-card")].map(
      (card) => card.scrollWidth - card.clientWidth,
    ),
    headHeights: [...panel.querySelectorAll(".qg-usage-window__head")].map((head) =>
      round(head.getBoundingClientRect().height),
    ),
    // The numbers' own row, apart from the title beside it: it is the part a
    // host's font can re-wrap, so its height is what the header's stability
    // rests on, not the title's length.
    statsHeights: [...panel.querySelectorAll(".qg-usage-window__stats")].map((stats) =>
      round(stats.getBoundingClientRect().height),
    ),
  };
}
const output = document.getElementById("layout-result");
if (output) output.textContent = JSON.stringify({ innerWidth: window.innerWidth, panels });
`;
  return `<!doctype html>
<html lang="en" data-color-scheme="dark">
<head>
<meta charset="utf-8" />
<title>Usage panel layout probe</title>
<style>
${PRODUCT_STYLES}
/* The pane height belongs to the host; the widths under test are the copies'. */
.qg-panel-root { height: 560px; }
html, body { margin: 0; }
#layout-result { position: fixed; left: -10000px; top: 0; }
</style>
</head>
<body>
${copies.map((copy) => panelShell(copy.name, copy.width, copy.markup)).join("\n")}
<pre id="layout-result"></pre>
<script>${measure}</script>
</body>
</html>`;
}

interface PanelLayout {
  innerWidth: number;
  documentOverflow: number;
  railOverflow: number;
  rangeOverflow: number;
  statsOverflow: number[];
  cardOverflow: number[];
  headHeights: number[];
  statsHeights: number[];
}

async function runLayoutProbe(
  html: string,
): Promise<{ innerWidth: number; panels: Record<string, PanelLayout> }> {
  if (layoutBrowser === undefined) throw new Error("no local Chromium is available");
  // Wider than the product's 720px breakpoint, so every copy below is
  // measured with the narrow-panel padding the media query does not give
  // it: the strict case for a line that has to fit.
  const dom = await renderLayoutDom(html, { width: 900, height: 900 });
  const captured = /<pre id="layout-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (captured?.[1] === undefined || captured[1] === "") {
    throw new Error(`layout probe produced no result; output tail: ${dom.slice(-2000)}`);
  }
  const decoded = captured[1]
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
  return JSON.parse(decoded) as { innerWidth: number; panels: Record<string, PanelLayout> };
}

describe.skipIf(layoutBrowser === undefined)("Usage panel rendered layout", () => {
  it("keeps the rails and every header number inside the pane", async () => {
    const recorded = mount("remaining");
    const loading = mount("remaining", { activity: "none" });
    const widths = [620, 360, 300, 260] as const;
    const probe = await runLayoutProbe(
      layoutHarness(
        widths.flatMap((width) => [
          { name: `${width}-recorded`, width, markup: recorded.target.outerHTML },
          { name: `${width}-loading`, width, markup: loading.target.outerHTML },
        ]),
      ),
    );
    recorded.dispose();
    loading.dispose();

    expect(probe.innerWidth).toBeGreaterThan(720);
    for (const width of widths) {
      for (const state of ["recorded", "loading"] as const) {
        const panel = probe.panels[`${width}-${state}`];
        if (panel === undefined) throw new Error(`the probe measured no ${width}-${state} panel`);
        const where = `${width}px ${state}`;
        // Nothing leaves the pane: no horizontal scroll, no rail past the edge,
        // and every header number ends inside the card that prints it.
        expect(panel.documentOverflow, where).toBeLessThanOrEqual(0);
        expect(panel.railOverflow, where).toBeLessThanOrEqual(0.5);
        expect(panel.rangeOverflow, where).toBeLessThanOrEqual(0.5);
        for (const overflow of panel.statsOverflow) {
          expect(overflow, where).toBeLessThanOrEqual(0.5);
        }
        for (const overflow of panel.cardOverflow) expect(overflow, where).toBe(0);
        expect(panel.headHeights, where).toHaveLength(6);
      }
    }
  });

  it("gives a window header the same height before and after the numbers land", async () => {
    const recorded = mount("remaining");
    const loading = mount("remaining", { activity: "none" });
    const probe = await runLayoutProbe(
      layoutHarness([
        { name: "620-recorded", width: 620, markup: recorded.target.outerHTML },
        { name: "620-loading", width: 620, markup: loading.target.outerHTML },
        { name: "360-recorded", width: 360, markup: recorded.target.outerHTML },
        { name: "360-loading", width: 360, markup: loading.target.outerHTML },
      ]),
    );
    recorded.dispose();
    loading.dispose();

    for (const width of [620, 360] as const) {
      const loaded = probe.panels[`${width}-recorded`]?.headHeights;
      const pending = probe.panels[`${width}-loading`]?.headHeights;
      const numbersLoaded = probe.panels[`${width}-recorded`]?.statsHeights;
      const numbersPending = probe.panels[`${width}-loading`]?.statsHeights;
      if (
        loaded === undefined ||
        pending === undefined ||
        numbersLoaded === undefined ||
        numbersPending === undefined
      ) {
        throw new Error(`the probe measured no ${width}px header`);
      }
      // The monitored figure prints in both states, so a card measured while the
      // enrichment was open cannot gain a row when the enrichment answers. Each
      // header is compared with its own other state, never with a height in
      // pixels: the row the numbers need is reserved by the stylesheet, so a host
      // whose font is a few percent wider moves the text inside that row instead
      // of growing the card.
      expect(loaded, `${width}px`).toEqual(pending);
      // The numbers' row is that reservation. It measures the same on every
      // window and in both states, which is what a row that answered to its own
      // content — one atom before the read, three after it — cannot do.
      expect(numbersLoaded, `${width}px numbers`).toHaveLength(6);
      expect(numbersLoaded, `${width}px numbers`).toEqual(numbersPending);
      expect(new Set(numbersLoaded).size, `${width}px numbers`).toBe(1);
    }

    // Wide enough for the header's single row, the title does not decide the
    // height either: every window's header is the same height, in both states.
    // The stacked layout above does not promise this — there the title has a row
    // of its own and a longer one wraps — so it is claimed only here.
    const wide = probe.panels["620-recorded"]?.headHeights ?? [];
    expect(wide).toHaveLength(6);
    expect(new Set(wide).size, "620px").toBe(1);
  });
});
