/**
 * The plugin embed's entry.
 *
 * The same dashboard as the browser entry (`main.tsx`), with one difference that
 * is the whole reason it exists: it always reads through the plugin window
 * (`./embed-bridge.ts`). The page inside `ui.embed` has no origin to fetch from
 * and no cookie of its own (`opencode.d.ts:13496-13500`), so the bridge is not a
 * fallback there, it is the only transport.
 *
 * Keeping this apart from `main.tsx` keeps the bridge out of the bundle the
 * loopback dashboard serves: the browser build's module graph must not contain
 * it (`tests/gui.ui-bundle.test.ts`), and `main.tsx` stays the browser's entry.
 *
 * The embed also has no document URL: the page is handed to the host as a string
 * (`Embeds.CreateAsync({ html })`), not served from a path. So this entry states
 * the route it starts on, and `App` keeps it in memory instead of writing it to
 * a history the document does not have (`./app.tsx`).
 */
import "./opencode-ui";
// The library's fallback palette under the app's scheme rather than the OS's:
// a generated module, answered by `vite.ui.embed.config.mjs`
// (`scripts/build-embed-theme.mjs`).
import "./embed/opencode-theme.css";
// Inter, inlined as a data: @font-face by `vite.ui.embed.config.mjs`: the
// embed's Chromium has no app font of its own, and 1.4.0's text was Inter.
import "./embed/inter-font.css";
import "./styles.css";
import "./base.css";
// 1.4.0's Desktop panel layer, last so its panel rules win over the page's.
import "./embed/panel-root.css";

import { render } from "solid-js/web";
import { DEFAULT_RANGE_KEY } from "../contracts/ranges";
import { App } from "./app";
import { createHttpDashboardClient } from "./dashboard-client";
import { installEmbedClipboard } from "./embed/clipboard";
import { createEmbedTransport, postEmbedCopy } from "./embed-bridge";
import { parseLocation } from "./routing";

const root = document.getElementById("root");
if (root) {
  // The host refuses a clipboard write from a page without a trusted origin,
  // so the page's write becomes a message the window half copies.
  installEmbedClipboard(postEmbedCopy);
  const transport = createEmbedTransport();
  // The embed starts on the dashboard's home route — the same place the panel's
  // first tab opens — because its own navigation takes over from there.
  const location = parseLocation("/quota", DEFAULT_RANGE_KEY);
  const client = createHttpDashboardClient({
    fetchImpl: transport.fetchImpl,
    eventSourceFactory: transport.eventSourceFactory,
  });
  render(
    () => (
      <div class="qg-native qg-panel-root">
        <App
          client={client}
          location={location}
          embedded
          resetTransport={() => transport.reset()}
        />
      </div>
    ),
    root,
  );
}
