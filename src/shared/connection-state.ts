/**
 * A window's dashboard transport state, kept apart from the client that
 * produces it.
 *
 * It lives in its own module so the notification rules — which only follow
 * whether the transport is `live` — can be read by the GUI window's VM, where
 * the dashboard client's DOM and Node dependencies are unavailable.
 */
export type DashboardConnection = "connecting" | "live" | "reconnecting" | "closed";
