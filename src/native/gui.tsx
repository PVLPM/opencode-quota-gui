import {
  Command,
  ComposerPill,
  MenuItem,
  Panel,
  Plugin,
  SettingsPage,
  Slot,
  Style,
  usePanel,
  usePlugin,
} from "@opencode/plugin/gui";
import type { JSX } from "solid-js";
import { createEffect, createSignal, onCleanup } from "solid-js";
import { hostRendersComposerMenuHeading, supportsNativeGui } from "../lib/opencode-version-core.js";
import type { Location } from "../ui/routing.js";
import productCss from "../ui/styles.css?inline";
import { createCacheComposerPill } from "./cache-composer-pill.js";
import {
  createModelChangeToastSetting,
  startModelMismatchNotificationSubscription,
} from "./model-mismatch-notifications.js";
import nativeCss from "./native.css?inline";
import { navigateNative } from "./navigation.js";
import { DashboardPanel } from "./panel.js";
import { revealDashboardPanel } from "./panel-open.js";
import { startQuotaNotificationSubscription, windowHasFocus } from "./quota-notifications.js";
import { createGuiRpcCaller } from "./rpc.js";
import { createNativeDashboardRuntime, type NativeDashboardRuntime } from "./runtime.js";
import headerCss from "./session-header.css?inline";
import { NativeSessionHeader } from "./session-header.js";
import { NativeSettingsPage, SETTINGS_PAGE_ID } from "./settings-page.js";
import { NativeUiProvider } from "./ui.js";

/**
 * OpenCode Desktop GUI entry (Stage 5).
 *
 * One package, one server plugin, one GUI bundle: the host's Vite preset writes
 * `dist/gui-experimental.cjs`, and this file registers only GUI concerns. It
 * imports no server module and no `@opencode/ui`; the shared product UI is
 * reached through the same feature components the browser build uses.
 *
 * The side Panel hosts the full dashboard navigation (Quota, Analytics, Models
 * and their drilldowns) through the shared route containers. Settings is an
 * official `SettingsPage` built from the shared settings view and backend.
 */

const PANEL_ID = "dashboard";
const TAB_ID = "dashboard";

/**
 * `Slot` contents render in ascending `order`, and the host sorts every plugin's
 * item into one row: the rings sit between the plugins that should stay on their
 * left (the default 0, and the live meter at 4) and the host's own context
 * indicator at 10, which the builtin `context` plugin contributes as a slot item
 * of its own. Keeping the value just under that one makes the rings the last
 * plugin item before it; above it, the rings render past the indicator. The host
 * publishes no anchor or priority field, so this band is the whole lever.
 */
const SESSION_HEADER_SLOT_ORDER = 9;

/** Stable objects: the host re-renders tab labels only when a new object appears. */
const DASHBOARD_TAB = { id: TAB_ID, title: "Quota & Usage" } as const;

function NativeDashboardPanel(props: {
  runtime: NativeDashboardRuntime;
  location: () => Location;
  setLocation: (next: Location) => void;
}): JSX.Element {
  const ctx = usePlugin();
  const panel = usePanel();
  // The first Panel open starts the window transport; later mounts reuse it.
  props.runtime.retain();

  // The plugin's server is the app's own (builtin) server. Its ref follows the
  // live connection across restarts, so `connected` is the host-supported
  // recovery signal; no timer or heartbeat is added.
  const hostServer = () =>
    ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .find((server) => server?.builtin);
  const hostConnected = () => hostServer()?.connected ?? true;

  return (
    <NativeUiProvider ui={ctx.ui}>
      <DashboardPanel
        client={props.runtime.client}
        initialLocation={props.runtime.location()}
        externalLocation={props.location}
        onLocationChange={props.setLocation}
        onScopeChange={(scope) => props.runtime.setScope(scope)}
        visible={panel.visible}
        hostConnected={hostConnected}
        onOpenSettings={() => ctx.layout.settings(SETTINGS_PAGE_ID)}
      />
    </NativeUiProvider>
  );
}

/**
 * Reveals the Dashboard tab for one session. `Layout.state` keeps an already
 * visible Panel mounted with its last internal route; a stored/hidden tab is
 * selected or shown, and a closed tab mounts at its default Quota route.
 */
function revealPanel(
  ctx: ReturnType<typeof usePlugin>,
  session: Parameters<typeof revealDashboardPanel>[2],
): void {
  revealDashboardPanel(ctx.layout, `${ctx.id}:${TAB_ID}`, session);
}

/** Opens the Dashboard tab in the routed session's side region. */
function openDashboardPanel(ctx: ReturnType<typeof usePlugin>): void {
  const session = ctx.sessions.current() ?? ctx.sessions.list()[0];
  if (session === undefined) return;
  revealPanel(ctx, session);
}

export default Plugin.define({
  setup(ctx) {
    // The GUI host exposes its version through the public app context. Older
    // hosts may not provide it; unknown versions fail closed without affecting
    // the separate server-plugin browser fallback.
    if (!supportsNativeGui(ctx.app?.version)) return;

    // Contribution order is cascade order: the product sheet first, then the
    // host-only additions. Both are inert outside `.qg-native`/`.qg-panel-root`
    // except for the namespaced `--qg-*` custom properties on `:root`.
    ctx.add(Style, productCss);
    ctx.add(Style, nativeCss);
    ctx.add(Style, headerCss);

    // One transport and one in-memory navigation map live for the window: a
    // Settings route change unmounts the Panel without ending this setup.
    const runtime = createNativeDashboardRuntime(ctx);
    const [location, setLocationSignal] = createSignal(runtime.location());
    const setLocation = (next: Location) => {
      runtime.setLocation(next);
      setLocationSignal(next);
    };
    const modelChangeToastSetting = createModelChangeToastSetting(runtime.client);
    const modelMismatchNotifications = startModelMismatchNotificationSubscription({
      source: runtime.cacheObserver,
      currentSession: () => {
        const current = ctx.sessions.current();
        return current === undefined
          ? undefined
          : { id: current.id, builtin: current.server.builtin };
      },
      host: ctx,
      focused: windowHasFocus,
      modelChangeToastEnabled: modelChangeToastSetting.enabled,
    });
    onCleanup(modelMismatchNotifications);
    onCleanup(modelChangeToastSetting.stop);
    ctx.add(
      ComposerPill,
      createCacheComposerPill(
        ctx.sessions,
        runtime,
        ctx.ui,
        (session, sessionId) => {
          const next = navigateNative(
            runtime.location(),
            `/session/${encodeURIComponent(sessionId)}`,
          );
          if (next === undefined) return;
          setLocation(next);
          revealPanel(ctx, session);
        },
        { hostRendersMenuHeading: hostRendersComposerMenuHeading(ctx.app?.version) },
      ),
    );

    // Notifications are a window-lifetime concern: setup runs once per window,
    // so alerts keep arriving while the panel, slot and settings page are
    // closed. The host's builtin-server `connected` ref is the only recovery
    // signal; only a failed connected stream gets a one-shot health probe.
    const rpc = createGuiRpcCaller(ctx);
    const quotaNotifications = startQuotaNotificationSubscription({
      events: rpc.events,
      health: rpc.health,
      host: ctx,
      focused: windowHasFocus,
      signal: ctx.signal,
    });
    const hostConnected = () =>
      ctx.servers
        .list()
        .map((id) => ctx.servers.get(id))
        .find((server) => server?.builtin)?.connected ?? true;
    createEffect(() => quotaNotifications.setConnected(hostConnected()));
    onCleanup(quotaNotifications.stop);

    ctx.add(Slot, {
      at: "session.header",
      order: SESSION_HEADER_SLOT_ORDER,
      render: (input) => (
        <NativeSessionHeader input={input} onOpenPanel={(session) => revealPanel(ctx, session)} />
      ),
    });

    ctx.add(Panel, {
      id: PANEL_ID,
      region: "side",
      mobile: { title: "Quota & Usage", order: 20, kind: "menu", icon: "sliders" },
      list: ({ open }) => (open.includes(TAB_ID) ? [DASHBOARD_TAB] : []),
      render: () => (
        <NativeDashboardPanel runtime={runtime} location={location} setLocation={setLocation} />
      ),
    });

    ctx.add(SettingsPage, {
      id: SETTINGS_PAGE_ID,
      title: "Quota & analytics",
      icon: "sliders",
      entries: [
        {
          id: SETTINGS_PAGE_ID,
          title: "Quota & analytics",
          description: "Shared product settings for quota cards, analytics and the web dashboard",
          keywords:
            "quota providers analytics visibility order temporal pricing web dashboard enabled port",
        },
      ],
      render: () => <NativeSettingsPage ctx={ctx} />,
    });

    ctx.add(Command, {
      id: "open-dashboard",
      title: "Open dashboard panel",
      description: "Show quota, analytics and model usage in the side region",
      keywords: "dashboard quota analytics models providers limits usage panel",
      section: "navigation",
      group: "Navigation",
      run: () => openDashboardPanel(ctx),
    });

    ctx.add(MenuItem, {
      menu: "session.panel",
      id: "open-dashboard",
      title: "Quota & Usage",
      icon: "sliders",
      run: () => openDashboardPanel(ctx),
    });
  },
});
