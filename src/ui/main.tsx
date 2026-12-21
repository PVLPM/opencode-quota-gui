/**
 * Browser entry (design spec §11.1).
 *
 * Import order matters: the wrapper pulls in the library stylesheet first, so
 * the library's tokens and component styles lead the cascade and this
 * dashboard's own rules can only fill the gaps the library leaves. The
 * document-level resets come last: they describe the page, and the same
 * product stylesheet is injected into a foreign document by the native GUI.
 *
 * The same bundle runs in two places. In a browser it is the dashboard the
 * loopback server serves and it fetches from its own origin. Inside the plugin's
 * `ui.embed` node it is the panel's whole surface: the host installs
 * `window.opencode` there and nothing else, so the presence of that one API is
 * what selects the bridge transport (`./embed-bridge.ts`). A browser has no such
 * global, so its behaviour is unchanged — and an embed page that somehow lacked
 * it would fall back to same-origin fetches, which is what it did before.
 *
 * The embed also has no document URL: the page is handed to the host as a string,
 * not served from a path. So the entry states the route it starts on, and `App`
 * keeps it in memory instead of writing it to a history the document does not
 * have.
 */
import "./opencode-ui";
import "./styles.css";
import "./base.css";

import { render } from "solid-js/web";
import { DEFAULT_RANGE_KEY } from "../contracts/ranges";
import { App } from "./app";
import { createHttpDashboardClient, type DashboardClient } from "./dashboard-client";
import { createEmbedTransport, hasEmbedBridge } from "./embed-bridge";
import { parseLocation } from "./routing";

const root = document.getElementById("root");
if (root) {
  const transport = hasEmbedBridge() ? createEmbedTransport() : undefined;
  // The embed starts on the dashboard's home route — the same place the panel's
  // first tab opens — because its own navigation takes over from there.
  const location = transport === undefined ? undefined : parseLocation("/quota", DEFAULT_RANGE_KEY);
  const client: DashboardClient =
    transport === undefined
      ? createHttpDashboardClient()
      : createHttpDashboardClient({
          fetchImpl: transport.fetchImpl,
          eventSourceFactory: transport.eventSourceFactory,
        });
  render(() => <App client={client} location={location} />, root);
}
