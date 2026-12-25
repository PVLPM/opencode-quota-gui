import { createComponent } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_CONTRACT_VERSION,
  type QuotaSnapshot,
  type SettingsSnapshot,
} from "../src/contracts/dashboard.js";
import { DEFAULT_RANGE_KEY, type RangeKey } from "../src/contracts/ranges.js";
import { App } from "../src/ui/app.js";
import {
  type ConnectionState,
  type DashboardClient,
  DashboardError,
} from "../src/ui/dashboard-client.js";
import { deliverNavigate, takePendingNavigate } from "../src/ui/embed/navigation.js";
import { parseLocation } from "../src/ui/routing.js";
import { costed, settingsSnapshot } from "./fixtures/gui-ui-fixtures";

/**
 * The embedded app itself: the same `App` the browser mounts, with the one
 * `embedded` prop set.
 *
 * Everything is imported statically and the file is registered in the DOM
 * project (`vitest.config.ts`), so the dashboard is compiled when the file
 * loads, not inside the first test's timeout. It used to live in
 * `gui.embed-transport.test.ts`, whose `vi.resetModules()` forced a late import
 * of the whole app: 4.5 s idle, past 30 s under the parallel suite.
 *
 * The client is a fake: these tests are about what the app decides to read and
 * where it goes, not about the transport, which that file covers against the
 * real bridge.
 */
describe("the embedded app", () => {
  /**
   * The app holds the route channel in module state, so each case has to leave
   * it as it found it: disposing the root runs its `onCleanup` (which
   * unsubscribes) and a route no app consumed is drained.
   */
  const mounted: Array<() => void> = [];

  /**
   * happy-dom leaves `offsetParent` undefined, but @opencode/ui's segmented
   * control measures it as an object whenever a segment is selected. A browser
   * answers null for an element that is not laid out, which is the value the
   * measurement already handles.
   */
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetParent", {
      configurable: true,
      get: () => null,
    });
  });

  afterEach(() => {
    for (const dispose of mounted.splice(0)) dispose();
    takePendingNavigate();
  });

  function quotaSnapshot(): QuotaSnapshot {
    return {
      generatedAtMs: 0,
      stale: false,
      timeZone: "UTC",
      providers: { cards: [], enabledProviders: "auto", polledAtMs: 0 },
    };
  }

  function fakeClient(overrides: Record<string, unknown> = {}): DashboardClient {
    return {
      connection: () => "live",
      onConnectionChange: () => () => {},
      subscribe: () => () => {},
      setActiveView: async () => {},
      health: vi.fn(async () => ({
        app: "opencode-quota-gui",
        contractVersion: DASHBOARD_CONTRACT_VERSION,
        version: "1.5.0",
        build: "abc1234",
      })),
      settings: vi.fn(async () => settingsSnapshot()),
      quota: vi.fn(async () => quotaSnapshot()),
      home: vi.fn(async () => quotaSnapshot()),
      ...overrides,
    } as unknown as DashboardClient;
  }

  /** How many times a mocked method was called. */
  function calls(fn: unknown): number {
    return (fn as { mock?: { calls: unknown[][] } }).mock?.calls.length ?? 0;
  }

  function mount(
    client: DashboardClient,
    options: { embedded?: boolean; path?: string; resetTransport?: () => void } = {},
  ): HTMLElement {
    const target = document.createElement("div");
    document.body.append(target);
    const dispose = render(
      () =>
        createComponent(App, {
          client,
          location: parseLocation(options.path ?? "/quota", DEFAULT_RANGE_KEY),
          embedded: options.embedded ?? true,
          resetTransport: options.resetTransport,
        }),
      target,
    );
    mounted.push(() => {
      dispose();
      target.remove();
    });
    return target;
  }

  /** The frame's own label names the route, with or without the navigation. */
  function settingsOpen(target: HTMLElement): boolean {
    return target.querySelector(".qg-frame-tab")?.textContent === "Settings";
  }

  /** The links that lead from one view to another. */
  function navigation(target: HTMLElement): number {
    return target.querySelectorAll(".qg-chrome a").length;
  }

  it("opens the route the window sent before the app mounted", () => {
    deliverNavigate("/settings");

    // Settings stays unread: the route marker is the subject, and the Settings
    // page's own layout controls need a real browser.
    const target = mount(fakeClient({ settings: vi.fn(() => new Promise(() => {})) }));

    expect(settingsOpen(target)).toBe(true);
  });

  it("follows a route the window sends after mount", () => {
    const target = mount(fakeClient({ settings: vi.fn(() => new Promise(() => {})) }));
    expect(settingsOpen(target)).toBe(false);

    deliverNavigate("/settings");

    expect(settingsOpen(target)).toBe(true);
  });

  it("leaves no way to other views when OpenCode's Settings opened the page", () => {
    deliverNavigate("/settings");
    const target = mount(fakeClient({ settings: vi.fn(() => new Promise(() => {})) }));
    expect(navigation(target)).toBe(0);

    // The narrow window opens the whole dashboard in the same dialog.
    deliverNavigate("/quota");
    expect(navigation(target)).toBe(3);
  });

  it("keeps the navigation when the page's own gear opened Settings", () => {
    const target = mount(fakeClient({ settings: vi.fn(() => new Promise(() => {})) }), {
      path: "/settings",
    });
    expect(settingsOpen(target)).toBe(true);
    expect(navigation(target)).toBe(3);
  });

  it("waits for the first settings read before mounting Quota", async () => {
    let answerSettings: (value: SettingsSnapshot) => void = () => {};
    const settings = new Promise<SettingsSnapshot>((resolve) => {
      answerSettings = resolve;
    });
    const client = fakeClient({ settings: vi.fn(() => settings) });

    const target = mount(client);
    // The loader is drawn, and no card read starts from synthesized defaults.
    expect(target.querySelector('[aria-label="Loading providers"]')).not.toBeNull();
    expect(calls(client.quota)).toBe(0);

    answerSettings(settingsSnapshot());
    // The Quota route replaces the loader only once a real payload exists...
    await vi.waitFor(() =>
      expect(target.querySelector('[aria-label="Loading providers"]')).toBeNull(),
    );
    // ...and then performs its own read.
    await vi.waitFor(() => expect(calls(client.quota)).toBeGreaterThan(0));
  });

  it("re-runs settings, health and the active route from Retry", async () => {
    const health = vi.fn(async () => {
      throw new Error("no answer");
    });
    const client = fakeClient({ health });
    const target = mount(client);

    // A failed health read is a stale panel with a keyboard-reachable retry.
    await vi.waitFor(() => expect(target.querySelector(".qg-stale__retry")).not.toBeNull());
    const before = {
      settings: calls(client.settings),
      quota: calls(client.quota),
      health: calls(health),
    };

    target.querySelector<HTMLButtonElement>(".qg-stale__retry")?.click();

    await vi.waitFor(() => {
      expect(calls(client.settings)).toBe(before.settings + 1);
      expect(calls(health)).toBe(before.health + 1);
      expect(calls(client.quota)).toBeGreaterThan(before.quota);
    });
    // 1.4.0's Retry forced a quota refresh, not just a plain re-read.
    expect(client.quota).toHaveBeenCalledWith({ refresh: true });
  });

  it("clears the display-settings label when Retry's settings read applies", async () => {
    let pushConnection: (state: ConnectionState) => void = () => {};
    const settings = vi
      .fn()
      .mockResolvedValueOnce(settingsSnapshot())
      .mockRejectedValueOnce(new Error("settings read failed"))
      .mockResolvedValue(settingsSnapshot());
    const client = fakeClient({
      settings,
      onConnectionChange: (listener: (state: ConnectionState) => void) => {
        pushConnection = listener;
        return () => {};
      },
    });
    const target = mount(client);
    await vi.waitFor(() => expect(calls(settings)).toBe(1));

    // A reconnect re-reads settings and that read fails: the payload is
    // last-known, so the panel says it may be stale.
    pushConnection("reconnecting");
    pushConnection("live");
    await vi.waitFor(() => expect(calls(settings)).toBe(2));
    await vi.waitFor(() =>
      expect(target.querySelector(".qg-stale")?.textContent).toBe("Display settings may be stale"),
    );

    target.querySelector<HTMLButtonElement>(".qg-stale__retry")?.click();

    // The applied retry is fresh for this reconnect epoch, so the label goes;
    // without anchoring it the epoch comparison would keep it up forever.
    await vi.waitFor(() => expect(target.querySelector(".qg-stale")).toBeNull());
  });

  it("leaves a route's stale label behind when Settings opens", async () => {
    const target = mount(
      fakeClient({ quota: vi.fn(async () => ({ ...quotaSnapshot(), stale: true })) }),
    );
    await vi.waitFor(() =>
      expect(target.querySelector(".qg-stale")?.textContent).toBe("Data may be stale"),
    );

    deliverNavigate("/settings");

    await vi.waitFor(() => expect(target.querySelector(".qg-stale")).toBeNull());
  });

  it("re-reads health when the connection returns", async () => {
    let pushConnection: (state: ConnectionState) => void = () => {};
    const client = fakeClient({
      onConnectionChange: (listener: (state: ConnectionState) => void) => {
        pushConnection = listener;
        return () => {};
      },
    });
    mount(client);
    // The mount read, once.
    await vi.waitFor(() => expect(calls(client.health)).toBe(1));

    pushConnection("reconnecting");
    pushConnection("live");

    // Health is not a route read: only the reconnect asks for it again, and a
    // plugin reload or server switch reaches the page as this same reconnect.
    await vi.waitFor(() => expect(calls(client.health)).toBe(2));
  });

  it("keeps the browser's own stale order when not embedded", async () => {
    const settings = vi.fn(async () => {
      throw new Error("settings read failed");
    });
    const client = fakeClient({ settings });
    // The browser page, on Settings: it never names the display settings; that
    // wording is the 1.4.0 panel's, selected by `embedded`.
    const target = mount(client, { embedded: false, path: "/settings" });

    await vi.waitFor(() => expect(target.querySelector(".qg-stale")).not.toBeNull());
    expect(target.querySelector(".qg-stale")?.textContent).toBe("Data may be stale");
  });

  it("adds 1.4.0's Desktop settings controls to the embedded page", async () => {
    const target = mount(fakeClient(), { path: "/settings" });
    await vi.waitFor(() => expect(target.querySelector(".qg-settings")).not.toBeNull());

    expect(target.querySelector('button[aria-label="Copy diagnostics"]')).not.toBeNull();
    expect(target.textContent).toContain("Quota alerts");
    expect(target.textContent).toContain("Web dashboard");
  });

  it("keeps the browser settings page unchanged", async () => {
    const target = mount(fakeClient(), { embedded: false, path: "/settings" });
    await vi.waitFor(() => expect(target.querySelector(".qg-settings")).not.toBeNull());

    expect(target.querySelector('button[aria-label="Copy diagnostics"]')).toBeNull();
    expect(target.textContent).not.toContain("Quota alerts");
    expect(target.textContent).not.toContain("Web dashboard");
  });

  it("copies the server's facts, with OpenCode's version and never a plugin version labelled as the host's", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      const diagnostics = vi.fn(async () => ({
        app: "opencode-quota-gui" as const,
        contractVersion: DASHBOARD_CONTRACT_VERSION,
        version: "1.5.0",
        build: "abc1234",
        runtime: { platform: "win32", hostVersion: "2.6.6", loadMode: "package" as const },
        analyticsWorker: "ready" as const,
      }));
      const target = mount(fakeClient({ diagnostics }), { path: "/settings" });
      await vi.waitFor(() =>
        expect(target.querySelector('button[aria-label="Copy diagnostics"]')).not.toBeNull(),
      );

      target.querySelector<HTMLButtonElement>('button[aria-label="Copy diagnostics"]')?.click();

      await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
      const text = writeText.mock.calls[0]?.[0] ?? "";
      expect(diagnostics).toHaveBeenCalledOnce();
      expect(text).toContain("Server build: 1.5.0 (abc1234)");
      expect(text).toContain("OpenCode 2.6.6");
      // OpenCode's version appears once, and no line calls a plugin version the host's.
      expect(text.match(/2\.6\.6/gu)).toHaveLength(1);
      expect(text).not.toContain("Host version:");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("still copies the other sections when the diagnostics read rejects", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      const diagnostics = vi.fn(async () => {
        throw new Error("no server facts");
      });
      const target = mount(fakeClient({ diagnostics }), { path: "/settings" });
      await vi.waitFor(() => expect(target.querySelector(".qg-settings")).not.toBeNull());

      target.querySelector<HTMLButtonElement>('button[aria-label="Copy diagnostics"]')?.click();

      await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
      const text = writeText.mock.calls[0]?.[0] ?? "";
      expect(text).toContain("Server facts: unavailable");
      expect(text).toContain("Usage imports: Claude Code off, Codex off");
    } finally {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  const refreshButton = (target: HTMLElement) =>
    target.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');

  it("drops the stale label after a settings event supersedes the reconnect read", async () => {
    let pushConnection: (state: ConnectionState) => void = () => {};
    let pushEvent: (event: { topic: string }) => void = () => {};
    let answer: (value: SettingsSnapshot) => void = () => {};
    const settings = vi
      .fn()
      .mockResolvedValueOnce(settingsSnapshot())
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementation(
        () =>
          new Promise<SettingsSnapshot>((resolve) => {
            answer = resolve;
          }),
      );
    const target = mount(
      fakeClient({
        settings,
        onConnectionChange: (listener: (state: ConnectionState) => void) => {
          pushConnection = listener;
          return () => {};
        },
        subscribe: (listener: (event: { topic: string }) => void) => {
          pushEvent = listener;
          return () => {};
        },
      }),
    );
    await vi.waitFor(() => expect(calls(settings)).toBe(1));
    pushConnection("reconnecting");
    pushConnection("live");
    pushEvent({ topic: "settings.changed" });
    await vi.waitFor(() => expect(calls(settings)).toBe(3));
    answer(settingsSnapshot());

    await vi.waitFor(() => expect(target.querySelector(".qg-stale")).toBeNull());
  });

  it("holds Retry busy until the reads settle, then says the dashboard is fresh", async () => {
    let answer: (value: Awaited<ReturnType<DashboardClient["health"]>>) => void = () => {};
    const health = vi
      .fn()
      .mockRejectedValueOnce(new Error("no answer"))
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
    const resetTransport = vi.fn();
    const client = fakeClient({ health });
    const target = mount(client, { resetTransport });
    await vi.waitFor(() => expect(target.querySelector(".qg-stale__retry")).not.toBeNull());
    const retry = () => target.querySelector<HTMLButtonElement>(".qg-stale__retry");

    retry()?.click();

    expect(resetTransport).toHaveBeenCalledOnce();
    expect(retry()?.textContent).toBe("Refreshing…");
    expect(retry()?.disabled).toBe(true);
    expect(retry()?.getAttribute("aria-busy")).toBe("true");
    expect(refreshButton(target)?.disabled).toBe(true);
    await vi.waitFor(() => expect(calls(health)).toBe(2));
    // A second click cannot start a second run.
    refreshButton(target)?.click();
    retry()?.click();
    expect(resetTransport).toHaveBeenCalledOnce();

    answer({ contractVersion: DASHBOARD_CONTRACT_VERSION, version: "1.5.0", build: "abc1234" });
    await vi.waitFor(() => expect(target.textContent).toContain("Settings and quotas refreshed."));
    expect(target.querySelector(".qg-stale")).toBeNull();
    expect(refreshButton(target)?.disabled).toBe(false);
  });

  it("does not claim success when last known rows stand in for a provider", async () => {
    const quota = vi.fn(async () => ({ ...quotaSnapshot(), stale: true }));
    const target = mount(fakeClient({ quota }));
    await vi.waitFor(() => expect(calls(quota)).toBeGreaterThan(0));

    refreshButton(target)?.click();

    await vi.waitFor(() =>
      expect(target.textContent).toContain(
        "Some providers could not be refreshed. Their last known values are shown.",
      ),
    );
    expect(target.textContent).not.toContain("Settings and quotas refreshed.");
  });

  it("names what failed when a refresh fails, and can be run again", async () => {
    const settings = vi
      .fn()
      .mockResolvedValueOnce(settingsSnapshot())
      .mockRejectedValue(new Error("settings read failed"));
    const client = fakeClient({ settings });
    const target = mount(client);
    await vi.waitFor(() => expect(calls(client.quota)).toBeGreaterThan(0));
    // Nothing is stale, and Refresh is there anyway.
    expect(target.querySelector(".qg-stale")).toBeNull();
    const quotaBefore = calls(client.quota);

    refreshButton(target)?.click();

    await vi.waitFor(() =>
      expect(target.querySelector('.qg-toast[role="alert"]')?.textContent).toContain(
        "Refresh failed. Display settings: ",
      ),
    );
    expect(calls(client.quota)).toBeGreaterThan(quotaBefore);
    expect(client.quota).toHaveBeenLastCalledWith({ refresh: true });
    expect(refreshButton(target)?.disabled).toBe(false);
    expect(target.querySelector(".qg-stale__retry")?.textContent).toBe("Retry");
  });

  it("keeps the browser page without a Refresh button", () => {
    const target = mount(fakeClient(), { embedded: false });
    expect(refreshButton(target)).toBeNull();
  });

  describe("analytics routes", () => {
    afterEach(() => vi.useRealTimers());

    type Sync = DashboardClient["analyticsRefresh"];
    const STALE = "Data may be stale";
    const UPDATING = "Updating analytics…";

    /** An Inference payload the test can age and refresh. */
    function inference(sync: NonNullable<Sync>) {
      const data = { stale: true };
      const groups = vi.fn(async (query: { range: RangeKey }) => ({
        dimension: "provider",
        range: query.range,
        window: { sinceMs: 0, untilMs: 1 },
        bucketUnit: "day",
        timeZone: "UTC",
        buckets: [],
        totals: costed(),
        sessionCount: 0,
        stepCount: 0,
        rows: [],
        series: [],
        stale: data.stale,
      }));
      let publish: Parameters<DashboardClient["subscribe"]>[0] = () => {};
      const client = fakeClient({
        groups,
        analyticsRefresh: vi.fn(sync),
        subscribe: (listener: typeof publish) => {
          publish = listener;
          return () => {};
        },
      });
      return {
        data,
        groups,
        client,
        changed: () => publish({ topic: "sessions.changed", at: 1 }),
      };
    }

    const label = (target: HTMLElement) => target.querySelector(".qg-stale")?.textContent;
    const retry = (target: HTMLElement) =>
      target.querySelector<HTMLButtonElement>(".qg-stale__retry");
    const toasts = (target: HTMLElement) =>
      [...target.querySelectorAll(".qg-toast")].map((toast) => toast.textContent).join(" | ");
    const mountInference = (client: DashboardClient) =>
      mount(client, { path: "/models?range=30d" });

    it("clears the stale label when Retry's forced sync lands", async () => {
      const page = inference(async (input) => {
        // The automatic sync fails, which leaves the label for Retry.
        if (!input.manual) return { state: "failed" };
        page.data.stale = false;
        return { state: "done" };
      });
      const target = mountInference(page.client);
      await vi.waitFor(() => expect(retry(target)?.textContent).toBe("Retry"));
      expect(label(target)).toBe(STALE);

      retry(target)?.click();

      await vi.waitFor(() => expect(toasts(target)).toContain("refreshed."));
      expect(label(target)).toBeUndefined();
      expect(toasts(target)).toContain("Settings, quotas and analytics refreshed.");
      expect(refreshButton(target)?.disabled).toBe(false);
      expect(page.client.analyticsRefresh).toHaveBeenCalledWith({ range: "30d", manual: true });
    });

    it("shows routine ageing as updating, without Retry, until fresh data lands", async () => {
      vi.useFakeTimers();
      let running = true;
      const page = inference(async () => {
        if (running) return { state: "running" };
        page.data.stale = false;
        return { state: "done" };
      });
      const target = mountInference(page.client);

      await vi.waitFor(() => expect(label(target)).toBe(UPDATING));
      expect(retry(target)).toBeNull();
      expect(page.client.analyticsRefresh).toHaveBeenCalledWith({ range: "30d" });
      await vi.advanceTimersByTimeAsync(4_000);
      // Status polls carry no range: they start nothing.
      expect(page.client.analyticsRefresh).toHaveBeenLastCalledWith({});
      expect(label(target)).toBe(UPDATING);

      running = false;
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(label(target)).toBeUndefined());
      const settled = calls(page.client.analyticsRefresh);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls(page.client.analyticsRefresh)).toBe(settled);
    });

    it("keeps the label and Retry after a failed sync, and does not repeat it", async () => {
      const page = inference(async () => ({ state: "failed" }));
      const target = mountInference(page.client);
      await vi.waitFor(() => expect(retry(target)).not.toBeNull());

      const reads = calls(page.groups);
      page.changed();
      await vi.waitFor(() => expect(calls(page.groups)).toBeGreaterThan(reads));
      expect(calls(page.client.analyticsRefresh)).toBe(1);

      retry(target)?.click();

      await vi.waitFor(() => expect(toasts(target)).toContain("Analytics could not be refreshed."));
      expect(toasts(target)).not.toContain("analytics refreshed.");
      expect(label(target)).toBe(STALE);
      expect(retry(target)?.textContent).toBe("Retry");
      expect(calls(page.client.analyticsRefresh)).toBe(2);
    });

    it("does not call a sync that left the payload stale a success, nor repeat it", async () => {
      const page = inference(async () => ({ state: "done" }));
      const target = mountInference(page.client);
      await vi.waitFor(() => expect(retry(target)).not.toBeNull());
      expect(label(target)).toBe(STALE);
      expect(calls(page.client.analyticsRefresh)).toBe(1);

      retry(target)?.click();

      await vi.waitFor(() => expect(toasts(target)).toContain("Analytics could not be refreshed."));
      expect(toasts(target)).not.toContain("analytics refreshed.");
      expect(calls(page.client.analyticsRefresh)).toBe(2);
    });

    it("treats a sync lost to a plugin reload as not done", async () => {
      vi.useFakeTimers();
      const page = inference(async (input) => ({
        state: input.range === undefined ? "idle" : "running",
      }));
      const target = mountInference(page.client);
      await vi.waitFor(() => expect(label(target)).toBe(UPDATING));

      await vi.advanceTimersByTimeAsync(2_000);

      await vi.waitFor(() => expect(label(target)).toBe(STALE));
    });

    it("keeps asking after a rejected status request", async () => {
      vi.useFakeTimers();
      let asked = 0;
      const page = inference(async () => {
        asked += 1;
        if (asked === 1) throw new Error("rpc.unavailable");
        if (asked === 2) return { state: "running" };
        if (asked === 3) throw new Error("timed out");
        page.data.stale = false;
        return { state: "done" };
      });
      const target = mountInference(page.client);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(label(target)).toBe(UPDATING);
      await vi.advanceTimersByTimeAsync(6_000);

      await vi.waitFor(() => expect(label(target)).toBeUndefined());
      // The start is repeated until it is answered; then only the status is asked.
      expect(calls(page.client.analyticsRefresh)).toBe(4);
      expect(vi.mocked(page.client.analyticsRefresh!).mock.calls.map(([input]) => input)).toEqual([
        { range: "30d" },
        { range: "30d" },
        {},
        {},
      ]);
    });

    it("gives up on a status request that keeps being rejected", async () => {
      vi.useFakeTimers();
      const page = inference(async () => {
        throw new Error("rpc.unavailable");
      });
      const target = mountInference(page.client);

      await vi.advanceTimersByTimeAsync(60_000);

      await vi.waitFor(() => expect(label(target)).toBe(STALE));
      expect(calls(page.client.analyticsRefresh)).toBe(5);
    });

    it("starts a person's sync once more when a reload lost it, and only once", async () => {
      vi.useFakeTimers();
      const page = inference(async (input) => {
        if (!input.manual) return { state: input.range ? "failed" : "idle" };
        return { state: "running" };
      });
      const target = mountInference(page.client);
      await vi.waitFor(() => expect(label(target)).toBe(STALE));

      retry(target)?.click();
      await vi.advanceTimersByTimeAsync(20_000);

      await vi.waitFor(() => expect(toasts(target)).toBe(""));
      expect(label(target)).toBe(STALE);
      const starts = vi
        .mocked(page.client.analyticsRefresh!)
        .mock.calls.filter(([input]) => input.manual);
      expect(starts).toHaveLength(2);
    });

    it("claims nothing about analytics when the page left during Retry", async () => {
      vi.useFakeTimers();
      const page = inference(async () => ({ state: "running" }));
      const target = mountInference(page.client);
      await vi.waitFor(() => expect(label(target)).toBe(UPDATING));

      refreshButton(target)?.click();
      await vi.advanceTimersByTimeAsync(100);
      deliverNavigate("/quota");
      await vi.advanceTimersByTimeAsync(2_000);

      await vi.waitFor(() => expect(refreshButton(target)?.disabled).toBe(false));
      expect(toasts(target)).toContain("Settings and quotas refreshed.");
      expect(toasts(target)).not.toContain("still updating");
      expect(toasts(target)).not.toContain("analytics");
    });

    it("starts the sync a read could not start while Retry was busy", async () => {
      const page = inference(async () => ({ state: "running" }));
      let release: (() => void) | undefined;
      let held = false;
      const settings = page.client.settings;
      page.client.settings = vi.fn(async () => {
        if (held) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return settings();
      });
      const target = mount(page.client);
      await vi.waitFor(() => expect(calls(page.client.quota)).toBeGreaterThan(0));
      held = true;

      refreshButton(target)?.click();
      await vi.waitFor(() => expect(release).toBeDefined());
      deliverNavigate("/models?range=30d");
      await vi.waitFor(() => expect(page.groups).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(refreshButton(target)?.disabled).toBe(true);
      expect(calls(page.client.analyticsRefresh)).toBe(0);
      release?.();

      await vi.waitFor(() => expect(calls(page.client.analyticsRefresh)).toBeGreaterThan(0));
    });

    it("stops waiting on a long sync and says it is still updating", async () => {
      vi.useFakeTimers();
      let running = true;
      const page = inference(async () => {
        if (running) return { state: "running" };
        page.data.stale = false;
        return { state: "done" };
      });
      const target = mountInference(page.client);
      await vi.waitFor(() => expect(label(target)).toBe(UPDATING));

      refreshButton(target)?.click();
      await vi.advanceTimersByTimeAsync(170_000);
      expect(refreshButton(target)?.disabled).toBe(true);
      // Just past the bound, while the toast is still up.
      await vi.advanceTimersByTimeAsync(12_000);

      await vi.waitFor(() => expect(refreshButton(target)?.disabled).toBe(false));
      expect(toasts(target)).toContain("Analytics is still updating.");
      expect(toasts(target)).not.toContain("analytics refreshed.");
      expect(label(target)).toBe(UPDATING);

      running = false;
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(label(target)).toBeUndefined());
    });

    it("forces no sync from a route that shows no analytics", async () => {
      const page = inference(async () => ({ state: "done" }));
      const target = mount(page.client);
      await vi.waitFor(() => expect(calls(page.client.quota)).toBeGreaterThan(0));

      refreshButton(target)?.click();

      await vi.waitFor(() => expect(toasts(target)).toContain("Settings and quotas refreshed."));
      expect(page.client.analyticsRefresh).not.toHaveBeenCalled();
    });
  });

  describe("saving settings", () => {
    type Values = SettingsSnapshot["values"];
    const saveButton = (target: HTMLElement) =>
      [...target.querySelectorAll<HTMLButtonElement>(".qg-savebar button")].at(-1);
    const bar = (target: HTMLElement) =>
      target.querySelector('.qg-savebar [role="alert"]')?.textContent;

    /** A settings file a save can change, moved on or fail to read. */
    function settingsFile() {
      const file = { snapshot: settingsSnapshot(), readable: true };
      const commit = (patch: Partial<Values>) => {
        const next = `revision-${Number(file.snapshot.revision.split("-")[1]) + 1}`;
        file.snapshot = settingsSnapshot({
          revision: next,
          values: { ...file.snapshot.values, ...patch },
        });
        return { revision: next, applied: patch, warnings: [] };
      };
      const settings = vi.fn(async () => {
        if (!file.readable) throw new Error("unreadable");
        return file.snapshot;
      });
      return { file, commit, settings };
    }

    async function openAndEdit(overrides: Parameters<typeof fakeClient>[0]) {
      const target = mount(fakeClient(overrides), { path: "/settings" });
      await vi.waitFor(() => expect(target.querySelector(".qg-settings")).not.toBeNull());
      target.querySelector<HTMLInputElement>('.qg-settings input[type="checkbox"]')?.click();
      await vi.waitFor(() => expect(target.textContent).toContain("1 unsaved change(s)"));
      return target;
    }

    it("reads Saving while a save runs", async () => {
      const { settings } = settingsFile();
      const target = await openAndEdit({
        settings,
        saveSettings: vi.fn(() => new Promise(() => {})),
      });
      saveButton(target)?.click();
      expect(saveButton(target)?.textContent).toBe("Saving…");
      expect(saveButton(target)?.disabled).toBe(true);
    });

    it("treats a lost reply whose edits reached the file as saved", async () => {
      const { commit, settings } = settingsFile();
      const saveSettings = vi.fn(async ({ patch }: { patch: Partial<Values> }) => {
        commit(patch);
        throw new Error("reply lost");
      });
      const target = await openAndEdit({ settings, saveSettings });

      saveButton(target)?.click();

      await vi.waitFor(() => expect(target.textContent).toContain("Global settings saved."));
      expect(target.textContent).toContain("No unsaved changes.");
      expect(saveSettings).toHaveBeenCalledOnce();
      expect(bar(target)).toBeUndefined();
    });

    it("resends once when nothing changed on disk, then keeps the edits and the error", async () => {
      const { settings } = settingsFile();
      const saveSettings = vi.fn(async () => {
        throw new Error("no answer");
      });
      const target = await openAndEdit({ settings, saveSettings });

      saveButton(target)?.click();

      await vi.waitFor(() => expect(bar(target)).toContain("OpenCode did not return"));
      expect(saveSettings).toHaveBeenCalledTimes(2);
      expect(target.textContent).toContain("1 unsaved change(s)");
      // The next edit clears the message.
      target.querySelector<HTMLInputElement>('.qg-settings input[type="checkbox"]')?.click();
      await vi.waitFor(() => expect(bar(target)).toBeUndefined());
    });

    it("drops the save error once a later read holds the edits", async () => {
      const { commit, settings } = settingsFile();
      let patch: Partial<Values> = {};
      const saveSettings = vi.fn(async (input: { patch: Partial<Values> }) => {
        patch = input.patch;
        throw new Error("no answer");
      });
      const target = await openAndEdit({ settings, saveSettings });
      saveButton(target)?.click();
      await vi.waitFor(() => expect(bar(target)).toContain("OpenCode did not return"));

      // The write reached the file after the page had given up on it.
      commit(patch);
      refreshButton(target)?.click();

      await vi.waitFor(() => expect(target.textContent).toContain("No unsaved changes."));
      expect(bar(target)).toBeUndefined();
    });

    it("gets the fresh revision first after a conflict whose re-read failed", async () => {
      const { file, commit, settings } = settingsFile();
      const saveSettings = vi.fn(
        async (input: { patch: Partial<Values>; expectedRevision: string }) => {
          if (input.expectedRevision !== file.snapshot.revision) {
            throw new DashboardError("config-changed", 409, "changed");
          }
          return commit(input.patch);
        },
      );
      const target = await openAndEdit({ settings, saveSettings });
      commit({ minIntervalMs: 1000 });
      file.readable = false;

      saveButton(target)?.click();
      await vi.waitFor(() => expect(bar(target)).toContain("latest file could not be read"));
      expect(saveSettings).toHaveBeenCalledTimes(1);

      // Still unreadable: the old revision is not sent again.
      saveButton(target)?.click();
      await vi.waitFor(() => expect(saveButton(target)?.textContent).toBe("Save"));
      expect(saveSettings).toHaveBeenCalledTimes(1);

      // Readable again, and really changed: review first, then Save.
      file.readable = true;
      saveButton(target)?.click();
      await vi.waitFor(() => expect(bar(target)).toContain("review them"));
      expect(saveSettings).toHaveBeenCalledTimes(1);

      saveButton(target)?.click();
      await vi.waitFor(() => expect(target.textContent).toContain("No unsaved changes."));
      expect(saveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({ expectedRevision: "revision-2" }),
      );
    });
  });
});
