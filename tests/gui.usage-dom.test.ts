import { createComponent, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSyntheticUsageActivity,
  buildSyntheticUsageSnapshot,
} from "../scripts/fixtures/synthetic-usage.mjs";
import type { DashboardDataSource, ProviderCard, QuotaSnapshot } from "../src/contracts/dashboard";
import type { UsageRangeKey, UsageSnapshot } from "../src/contracts/usage";
import { formatPercentExact, formatTokenCount } from "../src/ui/format";
import { createQuotaQuery } from "../src/ui/quota-query";
import { UsageRoute } from "../src/ui/routes";
import { USAGE_MONITORED_LEGEND_ID } from "../src/ui/usage-model";
import { UsageView } from "../src/ui/views/usage";
import { HOUR_MS, percentRow, providerCard } from "./fixtures/gui-ui-fixtures";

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

function mount(
  mode: "used" | "remaining",
  options: {
    snapshot?: UsageSnapshot;
    cards?: Parameters<typeof UsageView>[0]["cards"];
    cardsStale?: boolean;
    activity?: Parameters<typeof UsageView>[0]["activity"] | "none";
    activityFailed?: boolean;
  } = {},
) {
  const target = document.createElement("div");
  document.body.append(target);
  const dispose = render(
    () =>
      createComponent(UsageView, {
        snapshot: options.snapshot ?? SNAPSHOT,
        preferences: { percentMode: mode, detailed: false },
        ...(options.cards === undefined ? {} : { cards: options.cards }),
        ...(options.cardsStale === undefined ? {} : { cardsStale: options.cardsStale }),
        ...(options.activity === "none" ? {} : { activity: options.activity ?? ACTIVITY }),
        ...(options.activityFailed === undefined ? {} : { activityFailed: options.activityFailed }),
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
    expect(target.textContent).toContain("Unknown effort");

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

    // The asterisk carries its meaning to a screen reader too, without a
    // second copy of the sentence inside a card.
    const described = target
      .querySelector(".qg-usage-window__stats")
      ?.getAttribute("aria-describedby");
    expect(described).toBe(USAGE_MONITORED_LEGEND_ID);
    expect(target.querySelector(`#${USAGE_MONITORED_LEGEND_ID}`)?.textContent).toContain(
      "Monitored usage",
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

  it("marks unobserved gaps dashed and boundaries disconnected on a uniform background", () => {
    const { target, dispose } = mount("remaining");

    expect(target.querySelectorAll(".qg-usage-chart__gap").length).toBeGreaterThan(0);
    expect(target.querySelectorAll(".qg-usage-chart__boundary").length).toBeGreaterThan(0);
    expect(target.querySelectorAll(".qg-usage-chart__unavailable")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-chart__gap-band")).toHaveLength(0);
    expect(target.querySelectorAll(".qg-usage-chart__line").length).toBeGreaterThan(0);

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

  it("steps through intervals with the keyboard and exposes the compact tooltip", async () => {
    const { target, dispose } = mount("remaining");
    const surface = target.querySelector<HTMLElement>(".qg-chart__surface");
    expect(surface).not.toBeNull();
    surface?.focus();
    await Promise.resolve();

    const initial = surface?.getAttribute("aria-valuetext");
    expect(initial).toContain("Observed");
    const tooltip = target.querySelector(".qg-usage-chart__tooltip");
    expect(tooltip).not.toBeNull();
    expect(tooltip?.textContent).toContain("Remaining");
    expect(tooltip?.textContent).toContain("%");

    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();
    expect(surface?.getAttribute("aria-valuetext")).not.toBe(initial);
    expect(surface?.getAttribute("aria-valuetext")).toContain("Monitoring gap");
    expect(target.querySelector(".qg-usage-chart__tooltip")?.textContent).toContain(
      "Monitoring gap",
    );

    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    await Promise.resolve();
    expect(surface?.getAttribute("aria-valuenow")).toBe(surface?.getAttribute("aria-valuemax"));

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

  it("follows the pointer across several observations, updating the crosshair and the tooltip", async () => {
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
    const tooltipText = () =>
      window?.querySelector(".qg-usage-chart__tooltip")?.textContent?.replace(/\s+/gu, " ") ??
      undefined;

    const readouts: { x: number; cx: number; tooltip: string | undefined }[] = [];
    // Four distinct stored units, read left to right across the plot: three
    // observations and one monitoring gap.
    for (const fraction of [0.2, 0.33, 0.45, 0.7]) {
      surface?.dispatchEvent(
        new PointerEvent("pointermove", { clientX: plotWidth * fraction, bubbles: true }),
      );
      await Promise.resolve();
      const point = window?.querySelector(".qg-usage-chart__active-point");
      readouts.push({
        x: cursorX(),
        cx: Number(point?.getAttribute("cx")),
        tooltip: tooltipText(),
      });
    }

    // Every move re-selects an observation: the line, its mark and the readout move.
    for (const readout of readouts) {
      expect(Number.isFinite(readout.x)).toBe(true);
      expect(readout.cx).toBe(readout.x);
      expect(readout.tooltip).toContain("Remaining");
      expect(readout.tooltip).toContain("%");
    }
    expect(new Set(readouts.map((readout) => readout.tooltip)).size).toBe(readouts.length);
    expect(new Set(readouts.map((readout) => readout.x)).size).toBe(readouts.length);
    // Left to right, the selected instant moves right: the mapping is not stuck.
    expect(readouts[1]?.x).toBeGreaterThan(readouts[0]?.x as number);
    expect(readouts[2]?.x).toBeGreaterThan(readouts[1]?.x as number);
    expect(readouts[3]?.x).toBeGreaterThan(readouts[2]?.x as number);
    // A monitoring gap is inspectable in its own right, never interpolated.
    expect(readouts[1]?.tooltip).toContain("Monitoring gap");
    // The mark rides a stored observation, never an interpolated value.
    const stored = (SNAPSHOT.accounts[0]?.windows[0]?.points ?? []).map((entry) =>
      formatPercentExact(entry.remainingPercent),
    );
    for (const readout of readouts) {
      expect(stored.some((value) => readout.tooltip?.includes(value))).toBe(true);
    }

    // Touch input selects the same way; the plot keeps vertical panning.
    surface?.dispatchEvent(
      new PointerEvent("pointermove", {
        clientX: plotWidth * 0.45,
        pointerType: "touch",
        bubbles: true,
      }),
    );
    await Promise.resolve();
    expect(cursorX()).toBe(readouts[2]?.x);
    expect(tooltipText()).toBe(readouts[2]?.tooltip);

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
      surface.dispatchEvent(
        new PointerEvent("pointermove", { clientX: (plotWidth / 2) * 0.7, bubbles: true }),
      );
    }
    await Promise.resolve();
    expect(cursorX()).toBe(readouts[3]?.x);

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

  it("renders imported harness activity as its own labelled section", () => {
    const { target, dispose } = mount("remaining");

    const sections = target.querySelectorAll(".qg-usage-imported");
    expect(sections).toHaveLength(2);
    expect(sections[0]?.getAttribute("aria-label")).toContain(
      "Imported from Claude Code — recorded activity, not attributed to quota",
    );
    expect(sections[1]?.getAttribute("aria-label")).toContain(
      "Imported from Codex — recorded activity, not attributed to quota",
    );
    expect(target.textContent).toContain("Claude Code");
    expect(target.textContent).toContain("Codex");
    expect(target.textContent).toContain("imported");
    expect(sections[0]?.textContent).toContain("claude-sonnet-4-5");
    expect(sections[0]?.textContent).toContain("API-equivalent");
    expect(sections[1]?.textContent).toContain("gpt-5.2-codex");
    expect(sections[1]?.textContent).toContain("high");

    // Imported sections sit after every quota account card, outside their charts.
    const cards = [...target.querySelectorAll(".qg-usage-account")];
    expect(cards.some((card) => card.querySelector(".qg-usage-imported"))).toBe(false);

    dispose();
  });

  it("keeps no model breakdown or attribution wording while accepting older payloads", () => {
    // The fixture is the older payload shape: it still carries models,
    // per-interval activity, breakdown rows and attributed points.
    const window = SNAPSHOT.accounts[0]?.windows[0];
    expect(SNAPSHOT.models.length).toBeGreaterThan(0);
    expect(window?.breakdown.length).toBeGreaterThan(0);
    expect(window?.intervals.some((entry) => entry.activity.length > 0)).toBe(true);

    const { target, dispose } = mount("remaining");

    // Nothing in a quota card claims, or fails to claim, an attribution.
    const card = target.querySelector(".qg-usage-account");
    expect(card).not.toBeNull();
    expect(card?.querySelector(".qg-usage-breakdown")).toBeNull();
    expect(card?.querySelector("details")).toBeNull();
    const cardText = card?.textContent ?? "";
    expect(cardText).not.toContain("Model breakdown");
    expect(cardText).not.toContain("Unattributed");
    expect(cardText).not.toContain("unattributed");
    expect(cardText).not.toContain("est.");
    expect(cardText).not.toContain("gpt-5.2-codex");
    expect(cardText).not.toContain("steps");

    // The charts still work: every window plots its history and stays inspectable.
    expect(target.querySelectorAll(".qg-usage-chart__line").length).toBeGreaterThan(0);
    expect(target.querySelectorAll(".qg-chart__surface")).toHaveLength(6);

    // The separate imported-activity sections are untouched.
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(2);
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
        // An uncertified read prints no number at all, never zero tokens or $0.00.
        expect(charts.length).toBeGreaterThan(0);
        for (const chart of charts) {
          expect(chart.querySelector(".qg-usage-window__stats")).toBeNull();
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
        if (stats?.includes("Monitored")) expect(stats).toMatch(/Monitored \d+%\* usage/);
        counted += 1;
      });
    });
    // Two certified windows on the first card and three on the last one.
    expect(counted).toBe(5);
    expect(target.querySelectorAll(".qg-usage-window__stats")).toHaveLength(5);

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

    // A payload whose interval list shifted by a millisecond describes other
    // spans than the ones this chart plots, so it must not be summed here.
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
                        startMs: interval.startMs + 1,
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

  it("omits the numbers while the enrichment is loading and after it failed", () => {
    const loading = mount("remaining", { activity: "none" });
    // The charts are already there; only the recorded numbers are pending.
    expect(loading.target.querySelectorAll(".qg-chart__surface")).toHaveLength(6);
    expect(loading.target.querySelectorAll(".qg-usage-window__stats")).toHaveLength(0);
    expect(loading.target.textContent).not.toContain("Loading recorded activity");
    loading.dispose();

    const failed = mount("remaining", { activity: "none", activityFailed: true });
    expect(failed.target.querySelectorAll(".qg-chart__surface")).toHaveLength(6);
    expect(failed.target.querySelectorAll(".qg-usage-window__stats")).toHaveLength(0);
    expect(failed.target.textContent).not.toContain("Recorded activity unavailable");
    failed.dispose();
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

  it("says an interval recorded nothing instead of printing zero", async () => {
    const { target, dispose } = mount("remaining");
    const window = target.querySelector<HTMLElement>(".qg-usage-window");
    const surface = window?.querySelector<HTMLElement>(".qg-chart__surface");
    surface?.focus();
    // Every third synthetic interval carries no recorded activity.
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    surface?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await Promise.resolve();

    const text = window?.querySelector(".qg-usage-chart__tooltip")?.textContent ?? "";
    expect(text).toContain("No recorded activity");
    expect(text).not.toContain("0 tokens");
    expect(text).not.toContain("$0.00");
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

  it("keeps the imported harness sections out of every account card", () => {
    const { target, dispose } = mount("remaining");
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(2);
    for (const card of target.querySelectorAll(".qg-usage-account")) {
      expect(card.textContent).not.toContain("Imported from");
    }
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

  /** Recorded headers are the view's only visible enrichment evidence. */
  function recordedHeaders(target: HTMLElement): string[] {
    return [...target.querySelectorAll(".qg-usage-window__stats")].map(
      (header) => header.textContent ?? "",
    );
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

    release();
    await vi.waitFor(() => expect(recordedHeaders(target).length).toBeGreaterThan(0));
    expect(target.querySelectorAll(".qg-usage-imported")).toHaveLength(2);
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

  it("drops the visible enrichment on a usage-history invalidation before its replacement lands", async () => {
    const [reloadToken, setReloadToken] = createSignal(0);
    const [usageHistoryToken, setUsageHistoryToken] = createSignal(0);
    const recorded = buildSyntheticUsageActivity({ range: "current", nowMs: NOW });
    // The replacement no longer counts the deleted rows.
    const afterDelete = {
      ...recorded,
      accounts: [{ ...recorded.accounts[0], state: "not-recorded" }, ...recorded.accounts.slice(1)],
    };
    let reads = 0;
    let releaseReplacement: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseReplacement = resolve;
    });
    const { target, usageCalls } = mountUsageRoute({
      withQuotaQuery: false,
      reloadToken,
      usageHistoryToken,
      activity: async () => {
        reads += 1;
        if (reads === 1) return recorded;
        await gate;
        return afterDelete;
      },
    });

    await vi.waitFor(() => expect(recordedHeaders(target).length).toBeGreaterThan(0));
    const chartReads = usageCalls();

    // The delete invalidates both Usage reads in one quota.changed event.
    setUsageHistoryToken(1);
    setReloadToken(1);

    // The rows the delete removed are no longer shown while the replacement
    // loads, and the chart read runs only for its own invalidation.
    await vi.waitFor(() => expect(recordedHeaders(target)).toHaveLength(0));
    expect(usageCalls()).toBe(chartReads + 1);

    releaseReplacement();
    await vi.waitFor(() => expect(target.querySelector(".qg-usage-account")).not.toBeNull());
    // The replacement is uncertified: the deleted rows never come back as a
    // count, and no card falls back to zero.
    expect(recordedHeaders(target)).toHaveLength(0);
    expect(target.textContent).not.toContain("$0.00");
    document.body.replaceChildren();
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
