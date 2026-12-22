import { createComponent } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import type { RowId } from "../src/contracts/identity";
import type { UsageSnapshot } from "../src/contracts/usage";
import { UsageView } from "../src/ui/views/usage";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * A thirty-day weekly window holding four boundary events in its first hours
 * and one quiet reading ten days later: every event shares one inspection
 * step, so one hover has to name all of them.
 */
function boundarySnapshot(): UsageSnapshot {
  const start = Date.UTC(2026, 11, 1);
  const at = (ms: number): number => start + ms;
  const reading = (ms: number, remainingPercent: number) => ({
    startMs: at(ms),
    endMs: at(ms),
    remainingPercent,
    sampleCount: 1,
    source: "opencode-poll" as const,
  });
  return {
    generatedAtMs: at(30 * DAY_MS),
    range: "30d",
    timeZone: "UTC",
    span: { startMs: at(0), endMs: at(30 * DAY_MS) },
    accounts: [
      {
        accountKey: "synthetic-claude",
        providerId: "claude-agent",
        providerLabel: "Claude Agent",
        planLabel: "Pro",
        source: "opencode-poll",
        windows: [
          {
            rowId: "window:week|quota:percent" as RowId,
            label: "Weekly",
            metric: { kind: "window", window: "week" },
            measurement: "provider-observed",
            axis: { startMs: at(0), endMs: at(30 * DAY_MS) },
            coverage: { observedMs: 5 * HOUR_MS, sampleCount: 5 },
            points: [
              reading(HOUR_MS + MINUTE_MS, 80),
              reading(2 * HOUR_MS + MINUTE_MS, 90),
              reading(3 * HOUR_MS + MINUTE_MS, 95),
              reading(4 * HOUR_MS + MINUTE_MS, 60),
              reading(5 * HOUR_MS + MINUTE_MS, 50),
              reading(10 * DAY_MS + MINUTE_MS, 40),
            ],
            links: [
              { kind: "boundary", boundary: "reset", atMs: at(1.5 * HOUR_MS) },
              { kind: "boundary", boundary: "replenished" },
              { kind: "boundary", boundary: "identity-change", change: "plan" },
              { kind: "boundary", boundary: "uncertain" },
              { kind: "observed" },
            ],
            intervals: [],
            totals: {
              observedBurnPercentPoints: 30,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 30,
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
 * A five-hour window read per poll with two boundary events on different
 * steps: an identity change between the first two readings and a
 * replenishment between the last two. Their lines sit between the reading
 * marks, so the pointer has to choose between a line and a dot.
 */
function pointerBoundarySnapshot(): UsageSnapshot {
  const start = Date.UTC(2026, 11, 1);
  const at = (ms: number): number => start + ms;
  const reading = (minutes: number, remainingPercent: number) => ({
    startMs: at(minutes * MINUTE_MS),
    endMs: at(minutes * MINUTE_MS),
    remainingPercent,
    sampleCount: 1,
    source: "opencode-poll" as const,
  });
  return {
    generatedAtMs: at(5 * HOUR_MS),
    range: "24h",
    timeZone: "UTC",
    span: { startMs: at(0), endMs: at(5 * HOUR_MS) },
    accounts: [
      {
        accountKey: "synthetic-claude",
        providerId: "claude-agent",
        providerLabel: "Claude Agent",
        planLabel: "Pro",
        source: "opencode-poll",
        windows: [
          {
            rowId: "window:five_hour|quota:percent" as RowId,
            label: "5h",
            metric: { kind: "window", window: "five_hour" },
            measurement: "provider-observed",
            axis: { startMs: at(0), endMs: at(5 * HOUR_MS) },
            coverage: { observedMs: 2 * HOUR_MS, sampleCount: 3 },
            points: [reading(10, 80), reading(40, 70), reading(70, 90)],
            links: [
              { kind: "boundary", boundary: "identity-change", change: "plan" },
              { kind: "boundary", boundary: "replenished" },
            ],
            intervals: [],
            totals: {
              observedBurnPercentPoints: 0,
              attributedBurnPercentPoints: 0,
              unattributedBurnPercentPoints: 0,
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

function mount(snapshot: UsageSnapshot = boundarySnapshot()) {
  const target = document.createElement("div");
  document.body.append(target);
  const dispose = render(
    () =>
      createComponent(UsageView, {
        snapshot,
        preferences: { percentMode: "remaining", detailed: false },
      }),
    target,
  );
  const window = target.querySelector<HTMLElement>(".qg-usage-window");
  if (window === null) throw new Error("the boundary window was not rendered");
  const surface = window.querySelector<HTMLElement>(".qg-chart__surface");
  if (surface === null) throw new Error("the boundary chart has no inspection surface");
  const grid = window.querySelector(".qg-chart__grid-line");
  const plotLeft = Number(grid?.getAttribute("x1"));
  const plotWidth = Number(grid?.getAttribute("x2")) - plotLeft;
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
  return { target, window, surface, plotLeft, dispose };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("Usage boundary inspection", () => {
  it("shows every event at one spot in one tooltip, beside the reading", async () => {
    const { window, surface, dispose } = mount();
    surface.focus();
    await Promise.resolve();

    const tooltip = window.querySelector(".qg-usage-chart__tooltip");
    const text = tooltip?.textContent ?? "";
    // The reading under the pointer and every event at the same step.
    expect(text).toContain("Remaining");
    expect(text).toContain("Reset");
    expect(text).toContain("Replenished");
    expect(text).toContain("Plan changed");
    expect(text).toContain("Uncertain boundary");
    expect(tooltip?.querySelectorAll(".qg-usage-tooltip__event")).toHaveLength(4);
    // No event is hidden by another: each keeps its own block.
    const titles = [...window.querySelectorAll(".qg-usage-tooltip__event-title")].map(
      (title) => title.textContent,
    );
    expect(new Set(titles).size).toBe(4);
    dispose();
  });

  it("inspects a boundary line from a pointer a few pixels away, touch included", async () => {
    const { window, surface, plotLeft, dispose } = mount(pointerBoundarySnapshot());
    const lines = [...window.querySelectorAll(".qg-usage-chart__boundary-line")];
    expect(lines).toHaveLength(2);
    const identityX = Number(lines[0]?.getAttribute("x1"));

    for (const clientX of [identityX - plotLeft - 5, identityX - plotLeft + 5]) {
      surface.dispatchEvent(new PointerEvent("pointermove", { clientX, bubbles: true }));
      await Promise.resolve();
      expect(window.querySelector(".qg-usage-chart__tooltip")?.textContent).toContain(
        "Plan changed",
      );
    }

    surface.dispatchEvent(
      new PointerEvent("pointermove", {
        clientX: identityX - plotLeft,
        pointerType: "touch",
        bubbles: true,
      }),
    );
    await Promise.resolve();
    expect(window.querySelector(".qg-usage-chart__tooltip")?.textContent).toContain("Plan changed");
    dispose();
  });

  it("reaches the event step by keyboard and leaves it again", async () => {
    const { window, surface, dispose } = mount();
    surface.focus();
    await Promise.resolve();

    expect(surface.getAttribute("aria-valuetext")).toContain("Plan changed");
    // The detail is spoken too, not only the event's title and time.
    expect(surface.getAttribute("aria-valuetext")).toContain("The reported plan changed.");
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
    expect(window.querySelector(".qg-usage-chart__tooltip")?.textContent).not.toContain(
      "Plan changed",
    );
    surface.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await Promise.resolve();
    expect(window.querySelector(".qg-usage-chart__tooltip")?.textContent).toContain("Plan changed");
    dispose();
  });

  it("lets the nearer of a boundary line and a reading mark win the pointer", async () => {
    const { window, surface, plotLeft, dispose } = mount(pointerBoundarySnapshot());
    const lines = [...window.querySelectorAll(".qg-usage-chart__boundary-line")];
    expect(lines).toHaveLength(2);
    const identityX = Number(lines[0]?.getAttribute("x1"));
    const replenishedX = Number(lines[1]?.getAttribute("x1"));
    const hover = async (x: number): Promise<string> => {
      surface.dispatchEvent(
        new PointerEvent("pointermove", { clientX: x - plotLeft, bubbles: true }),
      );
      await Promise.resolve();
      return window.querySelector(".qg-usage-chart__tooltip")?.textContent ?? "";
    };

    expect(await hover(identityX)).toContain("Plan changed");
    // Two units toward the next reading: the reading mark is not nearer yet,
    // so the boundary line keeps the pointer.
    expect(await hover(identityX + 2)).toContain("Plan changed");
    // Far enough that the reading mark is nearer: the dot wins.
    expect(await hover(identityX + 30)).not.toContain("Plan changed");
    // The other line stays reachable on its own.
    expect(await hover(replenishedX)).toContain("Replenished");
    dispose();
  });
});
