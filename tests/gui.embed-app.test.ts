import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMBED_BRIDGE_PROTOCOL } from "../src/contracts/embed-bridge-protocol.js";
import { type EmbedPanelStatus, embedStaleLabel } from "../src/ui/embed/panel-state.js";

/**
 * The embedded app's own decisions, away from the browser: the panel's status
 * label, the route channel the window posts on, and the protocol number the
 * document declares.
 *
 * Mounting the whole app is a DOM test (`gui.embed-transport.test.ts`); what is
 * pinned here is the logic that decides what the panel says and where it goes.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FRESH: EmbedPanelStatus = {
  connection: "live",
  settingsLoaded: true,
  settingsStale: false,
  routeStale: false,
  quotaFailed: false,
  healthFailed: false,
  analyticsUpdating: false,
};

describe("the embedded panel's status label", () => {
  it("says nothing when every read is fresh", () => {
    expect(embedStaleLabel(FRESH)).toBeUndefined();
  });

  it("follows 1.4.0's order: connection, settings, then any other staleness", () => {
    // The connection outranks a settings failure...
    expect(embedStaleLabel({ ...FRESH, connection: "connecting", settingsStale: true })).toBe(
      "Connecting…",
    );
    expect(embedStaleLabel({ ...FRESH, connection: "reconnecting", settingsStale: true })).toBe(
      "Reconnecting…",
    );
    // ...which outranks a stale route, a failed quota read and a failed health read.
    for (const behind of [{ routeStale: true }, { quotaFailed: true }, { healthFailed: true }]) {
      expect(embedStaleLabel({ ...FRESH, ...behind, settingsStale: true })).toBe(
        "Display settings may be stale",
      );
    }
  });

  it("tells a missing settings payload from a stale one", () => {
    expect(embedStaleLabel({ ...FRESH, settingsLoaded: false, settingsStale: true })).toBe(
      "Display settings unavailable",
    );
    expect(embedStaleLabel({ ...FRESH, settingsStale: true })).toBe(
      "Display settings may be stale",
    );
  });

  it("marks every other stale state as possibly old data", () => {
    expect(embedStaleLabel({ ...FRESH, routeStale: true })).toBe("Data may be stale");
    expect(embedStaleLabel({ ...FRESH, quotaFailed: true })).toBe("Data may be stale");
    expect(embedStaleLabel({ ...FRESH, healthFailed: true })).toBe("Data may be stale");
    const aged = { ...FRESH, routeStale: true, analyticsUpdating: true };
    expect(embedStaleLabel(aged)).toBe("Updating analytics…");
    expect(embedStaleLabel({ ...aged, quotaFailed: true })).toBe("Data may be stale");
    expect(embedStaleLabel({ ...aged, connection: "reconnecting" })).toBe("Reconnecting…");
  });
});

describe("the window's route channel", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("keeps the latest route that arrived before the app listened, once", async () => {
    const navigation = await import("../src/ui/embed/navigation.js");

    navigation.deliverNavigate("/settings");
    navigation.deliverNavigate("/session/abc");
    expect(navigation.takePendingNavigate()).toBe("/session/abc");
    expect(navigation.takePendingNavigate()).toBeUndefined();
  });

  it("notifies listeners for later routes and stops after the unsubscribe", async () => {
    const navigation = await import("../src/ui/embed/navigation.js");
    const seen: string[] = [];
    const stop = navigation.onNavigate((route) => seen.push(route));

    navigation.deliverNavigate("/usage");
    stop();
    navigation.deliverNavigate("/quota");

    expect(seen).toEqual(["/usage"]);
    // With no listener, a route waits for the next app instead of being lost.
    expect(navigation.takePendingNavigate()).toBe("/quota");
  });
});

describe("the embed document", () => {
  it("declares the protocol version the code speaks", () => {
    const html = readFileSync(path.join(repoRoot, "src/ui/embed.html"), "utf8");
    const meta = /<meta name="opencode-quota-embed-protocol" content="(\d+)"/u.exec(html);

    expect(meta?.[1]).toBe(String(EMBED_BRIDGE_PROTOCOL));
  });
});
