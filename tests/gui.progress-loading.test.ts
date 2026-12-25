import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Component, createComponent } from "solid-js";
import { renderToString } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import * as busyModule from "../src/ui/components/busy.js";
import type { DisplayPreferences } from "../src/ui/components/quota-card.js";
import * as quotaModule from "../src/ui/components/quota-card.js";
import { QuotaCardView } from "../src/ui/components/quota-card.js";
import { percentRow, providerCard } from "./fixtures/gui-ui-fixtures.js";

/**
 * Focused quota-progress and foreground-loading contract.
 *
 * The bar is the original two-segment geometry restored from 6bc3919f: an
 * 8 px pair with the original variable boundary gap, independent segments and
 * 2 px corners. Loading keeps its one-second delay, fixed panel, exact
 * Loading/Updating analytics copy and border-only motion.
 */

// The public tooltip imports Kobalte's client-only portal at module load, and
// this file asserts only what renders underneath it.
vi.mock("@opencode/ui/tooltip", () => ({
  Tooltip: (props: { readonly children?: unknown }) => props.children,
}));

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const styles = readFileSync(path.join(repoRoot, "src/ui/styles.css"), "utf8");
const appSource = readFileSync(path.join(repoRoot, "src/ui/app.tsx"), "utf8");
// The route containers — and therefore every BusyOverlay — moved to the shared
// module both the browser shell and the native panel render.
const routesSource = readFileSync(path.join(repoRoot, "src/ui/routes.tsx"), "utf8");

function render(component: unknown, props: unknown): string {
  // SAFETY: every caller passes a shipped component and the props it reads; the
  // helper only needs the markup, so the pair stays component-agnostic here.
  return renderToString(() => createComponent(component as Component<never>, props as never));
}

/** First CSS rule body whose selector is a complete list entry. */
function cssRule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|[\\n,])\\s*${escaped}\\s*\\{([^}]*)\\}`, "s").exec(source);
  return match?.[1] ?? "";
}

const preferences: DisplayPreferences = {
  percentMode: "used",
  showRunway: false,
  detailed: false,
};

function busyIndicator(visible: boolean, hasData: boolean) {
  return {
    visible: () => visible,
    hasData: () => hasData,
    elapsedSeconds: () => 7,
    update: () => {},
    dispose: () => {},
  };
}

describe("QuotaBar even-use pace mark", () => {
  it("places the mark in the displayed bar's coordinates and omits it without a pace", () => {
    const used = render(quotaModule.QuotaBar, {
      label: "Synthetic window",
      displayPercent: 20,
      displayMode: "used",
      pacePercent: 25,
    });
    expect(used).toContain('class="qg-row__bar-pace"');
    expect(used).toContain('aria-hidden="true"');
    expect(used).toContain("--qg-pace-position:25%");

    const remaining = render(quotaModule.QuotaBar, {
      label: "Synthetic window",
      displayPercent: 80,
      displayMode: "remaining",
      pacePercent: 25,
    });
    expect(remaining).toContain("--qg-pace-position:75%");

    const absent = render(quotaModule.QuotaBar, {
      label: "Synthetic window",
      displayPercent: 80,
      displayMode: "remaining",
    });
    expect(absent).not.toContain("qg-row__bar-pace");
    expect(absent).not.toContain("--qg-pace-position");
    expect(absent).toContain("qg-row__bar-fill");
  });

  it("styles the mark as a full-height label-ink line with 1px side gaps", () => {
    expect(cssRule(styles, ".qg-row__bar")).toContain("position: relative");
    const pace = cssRule(styles, ".qg-row__bar-pace");
    expect(pace).toContain("position: absolute");
    expect(pace).toContain("top: 0");
    expect(pace).toContain("bottom: 0");
    expect(pace).toContain("width: 2px");
    expect(pace).toContain("transform: translateX(-50%)");
    expect(pace).toContain("border-radius: 1px");
    expect(pace).toContain("background: var(--qg-text-secondary)");
    expect(pace).toContain("box-shadow");
    expect(pace).toContain("-1px 0 0 var(--qg-surface)");
    expect(pace).toContain("1px 0 0 var(--qg-surface)");
    expect(pace).not.toContain("0 0 0 1px");
    expect(pace).toContain("pointer-events: none");
  });

  it("wires the card row's pace into both bar modes and leaves rows without one unmarked", () => {
    for (const [mode, expected] of [
      ["used", "25%"],
      ["remaining", "75%"],
    ] as const) {
      const html = render(QuotaCardView, {
        card: providerCard({
          rows: [percentRow({ pacePercent: 25, runway: undefined })],
        }),
        preferences: { ...preferences, percentMode: mode },
        hiddenRows: [],
        stale: false,
        timeZone: "UTC",
      });
      expect(html, mode).toContain("qg-row__bar-pace");
      expect(html, mode).toContain(`--qg-pace-position:${expected}`);
    }

    const unmarked = render(QuotaCardView, {
      card: providerCard({ rows: [percentRow({ runway: undefined })] }),
      preferences: { ...preferences, percentMode: "remaining" },
      hiddenRows: [],
      stale: false,
      timeZone: "UTC",
    });
    expect(unmarked).not.toContain("qg-row__bar-pace");
    expect(unmarked).not.toContain("--qg-pace-position");
  });
});

describe("QuotaBar original two-segment geometry", () => {
  it.each([
    0.1, 25.125, 50, 99.9,
  ])("renders exactly two independent segments at %s percent", (displayPercent) => {
    const html = render(quotaModule.QuotaBar, {
      label: "Synthetic window",
      displayPercent,
      displayMode: "used",
    });
    expect(html.match(/qg-row__bar-fill/gu)).toHaveLength(1);
    expect(html.match(/qg-row__bar-remaining/gu)).toHaveLength(1);
    expect(html).not.toContain("qg-row__bar-gap");
    expect(html).not.toContain("qg-row__bar-track");
    expect(html).toContain(`--qg-used-position:${displayPercent}%`);
  });

  it.each([0, 100])("renders one segment and no gap at %s percent", (displayPercent) => {
    const html = render(quotaModule.QuotaBar, {
      label: "Synthetic window",
      displayPercent,
      displayMode: "used",
    });
    const segments =
      (html.match(/qg-row__bar-fill/gu) ?? []).length +
      (html.match(/qg-row__bar-remaining/gu) ?? []).length;
    expect(segments).toBe(1);
    expect(html).not.toContain("qg-row__bar-gap");
    if (displayPercent === 0) {
      expect(html).not.toContain("qg-row__bar-fill");
      expect(html).toContain("qg-row__bar-remaining");
    } else {
      expect(html).toContain("qg-row__bar-fill");
      expect(html).not.toContain("qg-row__bar-remaining");
    }
  });

  it("restores the original 8px height, 3px-capped boundary gap and 2px corners", () => {
    const bar = cssRule(styles, ".qg-row__bar");
    expect(bar).toContain("height: 8px");
    expect(bar).toContain("display: flex");
    expect(bar).toContain("gap: var(--qg-quota-gap)");
    expect(bar).toMatch(
      /--qg-quota-gap:\s*min\(\s*3px,\s*calc\(var\(--qg-used-position\) \/ 2\),\s*calc\(\(100% - var\(--qg-used-position\)\) \/ 2\)\s*\)/su,
    );
    // A single independent pair: no outer track, pill, inset padding or painted shell.
    expect(bar).not.toContain("background:");
    expect(bar).not.toContain("padding:");
    expect(bar).not.toContain("border-radius:");
    expect(bar).not.toContain("999px");

    const fill = cssRule(styles, ".qg-row__bar-fill");
    const remaining = cssRule(styles, ".qg-row__bar-remaining");
    expect(fill).toContain("flex: 0 0 auto");
    expect(fill).toContain("width: calc(var(--qg-used-position) - var(--qg-quota-gap) / 2)");
    expect(remaining).toContain("flex: 1 1 0");
    for (const segment of [fill, remaining]) {
      expect(segment).toContain("border-radius: 2px");
    }
    expect(fill).toContain("background: #72d78c");
    expect(remaining).toContain("background: #494949");
    expect(styles).not.toContain(".qg-row__bar-gap");
    expect(styles).not.toContain(".qg-row__bar-track");
  });

  it("keeps Used 0/50/100 and Remaining 100/50/0 display semantics", () => {
    for (const [used, remaining] of [
      [0, 100],
      [50, 50],
      [100, 0],
    ] as const) {
      const row = percentRow({ percentUsed: used, percentRemaining: remaining });
      expect(quotaModule.rowPercent(row, { ...preferences, percentMode: "used" })).toBe(used);
      expect(quotaModule.rowPercent(row, { ...preferences, percentMode: "remaining" })).toBe(
        remaining,
      );
    }
  });

  it("derives exhaustion severity from true used quota, not display direction", () => {
    const almostExhausted = percentRow({ percentUsed: 5, percentRemaining: 95 });
    const exhausted = percentRow({ percentUsed: 95, percentRemaining: 5 });
    expect(quotaModule.quotaUsedPercent(almostExhausted)).toBe(5);
    expect(quotaModule.quotaSeverity(quotaModule.quotaUsedPercent(almostExhausted))).toBe(
      "healthy",
    );
    expect(quotaModule.quotaUsedPercent(exhausted)).toBe(95);
    expect(quotaModule.quotaSeverity(quotaModule.quotaUsedPercent(exhausted))).toBe("critical");

    // Flipping the badge preference cannot move the exhaustion boundary.
    expect(
      quotaModule.quotaSeverity(
        quotaModule.quotaUsedPercent(percentRow({ percentUsed: 70, percentRemaining: 30 })),
      ),
    ).toBe("warning");
    expect(quotaModule.quotaSeverity(90)).toBe("critical");
  });
});

describe("delayed foreground loading", () => {
  it("keeps the fixed 1000ms delay", () => {
    vi.useFakeTimers();
    try {
      expect(busyModule.BUSY_DELAY_MS).toBe(1000);
      const indicator = busyModule.createBusyIndicator();
      indicator.update({ active: true, hasData: false });
      vi.advanceTimersByTime(999);
      expect(indicator.visible()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(indicator.visible()).toBe(true);
      indicator.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts real elapsed seconds from request start, not from when the panel appears", () => {
    vi.useFakeTimers();
    try {
      const indicator = busyModule.createBusyIndicator();
      indicator.update({ active: true, hasData: false });
      vi.advanceTimersByTime(1000);
      expect(indicator.visible()).toBe(true);
      expect(indicator.elapsedSeconds()).toBe(1);
      vi.advanceTimersByTime(4000);
      expect(indicator.elapsedSeconds()).toBe(5);
      indicator.update({ active: false, hasData: false });
      vi.advanceTimersByTime(5000);
      expect(indicator.elapsedSeconds()).toBe(5);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses exact Loading / Updating analytics copy with no percent or ETA", () => {
    const loading = render(busyModule.BusyOverlay, {
      indicator: busyIndicator(true, false),
      label: "analytics",
    });
    // The counter sits in an aria-hidden span, so the visible text is checked with markup removed.
    const visibleText = (html: string) => html.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, "");
    expect(loading).toContain('class="qg-busy"');
    expect(loading).toContain('<span aria-hidden="true">');
    expect(visibleText(loading)).toBe("Loading analytics… 7 s");
    expect(loading).not.toContain("qg-busy__dot");
    expect(loading).not.toMatch(/\d+\s*%|ETA|remaining/i);

    const updating = render(busyModule.BusyOverlay, {
      indicator: busyIndicator(true, true),
      label: "analytics",
    });
    expect(visibleText(updating)).toBe("Updating analytics… 7 s");
    expect(updating).not.toContain("qg-busy__dot");
  });

  it("is a fixed compact dark rectangle with border-only motion", () => {
    const busy = cssRule(styles, ".qg-busy");
    expect(busy).toContain("position: fixed");
    expect(busy).toContain("background: var(--qg-surface-raised)");
    expect(busy).toContain("border: 1px solid var(--qg-border-strong)");
    expect(busy).toContain("color: var(--qg-text-secondary)");
    expect(busy).toContain("border-radius: var(--qg-radius)");
    expect(busy).not.toContain("999px");
    expect(busy).toContain("animation: qg-busy-border 2.4s ease-in-out infinite");

    expect(styles).not.toContain(".qg-busy__dot");
    expect(styles).not.toContain("qg-busy-pulse");
    expect(styles).toContain("@keyframes qg-busy-border");
    expect(styles).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.qg-busy\s*\{[^}]*animation:\s*none;/u,
    );
  });

  it("gives every busy overlay an explicit label", () => {
    // The shared route containers own the overlays now; the app shell must not
    // drift back to a private copy. Analytics renders one overlay inside the
    // shared frame; Session keeps its own, and Quota has the only other one.
    expect(appSource).toContain('from "./routes"');
    expect(appSource).not.toContain("<BusyOverlay");
    const overlays = [...routesSource.matchAll(/<BusyOverlay\b([^>]*)>/gu)].map(
      (match) => match[1] ?? "",
    );
    const labels = overlays.map(
      (attributes) => /\blabel="([^"]+)"/u.exec(attributes)?.[1] ?? undefined,
    );
    // Five analytics surfaces (analytics home, models, model/provider detail,
    // projects, sessions) plus the Quota and Usage views. Four analytics routes
    // share the frame's overlay, so the literal count is four.
    expect(overlays).toHaveLength(4);
    expect(labels.every((label) => label !== undefined)).toBe(true);
    expect(labels.filter((label) => label === "analytics")).toHaveLength(2);
    expect(labels.filter((label) => label === "quota")).toHaveLength(1);
    expect(labels.filter((label) => label === "usage")).toHaveLength(1);
    expect(routesSource.match(/<AnalyticsFrame\b/gu)).toHaveLength(4);
  });

  it("does not toast background range work", () => {
    const subscribeStart = appSource.indexOf("props.client.subscribe(");
    const subscribeEnd = appSource.indexOf("onCleanup(", subscribeStart);
    expect(subscribeStart).toBeGreaterThan(-1);
    expect(subscribeEnd).toBeGreaterThan(subscribeStart);
    const subscriptionHandler = appSource.slice(subscribeStart, subscribeEnd);
    expect(subscriptionHandler).toContain("setReloadToken");
    expect(subscriptionHandler).not.toContain("toaster");
    // App-level toasts answer presses only: Refresh/Retry and "Copy diagnostics".
    const between = (from: string, to: string) =>
      appSource.slice(appSource.indexOf(from), appSource.indexOf(to));
    const pressed =
      between("async function retryEmbedded()", "function copyDiagnostics()") +
      between("function copyDiagnostics()", "const diagnosticsAction");
    const toasts = (source: string) => source.match(/\btoaster\.push\(/gu)?.length ?? 0;
    expect(toasts(pressed)).toBeGreaterThan(0);
    expect(toasts(appSource)).toBe(toasts(pressed));
  });
});
