import type { ConnectionState } from "../dashboard-client";

/**
 * The embedded panel's status label, as 1.4.0's Desktop panel decided it.
 *
 * `native/panel.tsx` at 74e8fcfd checked the connection first, then display
 * settings (which gate the Quota cards), then anything else that may be out of
 * date, and worded each state exactly like this. The embed draws the same
 * panel, so it follows the same order; the browser page has its own, which
 * marks settings stale only on the Settings route.
 */
export interface EmbedPanelStatus {
  readonly connection: ConnectionState;
  /** Whether a settings payload exists (the last-known one survives a failure). */
  readonly settingsLoaded: boolean;
  /** The settings read failed, or its payload predates the last reconnect. */
  readonly settingsStale: boolean;
  /** The current route's payload may be out of date. */
  readonly routeStale: boolean;
  readonly quotaFailed: boolean;
  readonly healthFailed: boolean;
}

export function embedStaleLabel(status: EmbedPanelStatus): string | undefined {
  if (status.connection === "connecting") return "Connecting…";
  if (status.connection === "reconnecting") return "Reconnecting…";
  if (status.settingsStale) {
    return status.settingsLoaded ? "Display settings may be stale" : "Display settings unavailable";
  }
  if (
    status.connection !== "live" ||
    status.routeStale ||
    status.quotaFailed ||
    status.healthFailed
  ) {
    return "Data may be stale";
  }
  return undefined;
}
