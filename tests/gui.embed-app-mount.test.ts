import { createComponent } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_CONTRACT_VERSION,
  type QuotaSnapshot,
  type SettingsSnapshot,
} from "../src/contracts/dashboard.js";
import { DEFAULT_RANGE_KEY } from "../src/contracts/ranges.js";
import { App } from "../src/ui/app.js";
import type { ConnectionState, DashboardClient } from "../src/ui/dashboard-client.js";
import { deliverNavigate, takePendingNavigate } from "../src/ui/embed/navigation.js";
import { parseLocation } from "../src/ui/routing.js";
import { settingsSnapshot } from "./fixtures/gui-ui-fixtures";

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
    options: { embedded?: boolean; path?: string } = {},
  ): HTMLElement {
    const target = document.createElement("div");
    document.body.append(target);
    const dispose = render(
      () =>
        createComponent(App, {
          client,
          location: parseLocation(options.path ?? "/quota", DEFAULT_RANGE_KEY),
          embedded: options.embedded ?? true,
        }),
      target,
    );
    mounted.push(() => {
      dispose();
      target.remove();
    });
    return target;
  }

  /** The settings gear marks the route in the top bar. */
  function settingsOpen(target: HTMLElement): boolean {
    return target.querySelector('a[aria-label="Settings"][aria-current="page"]') !== null;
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
});
