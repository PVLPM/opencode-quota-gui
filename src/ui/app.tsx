import type { JSX } from "solid-js";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { BUILD_IDENTITY } from "../contracts/build-identity";
import {
  type AnalyticsDimension,
  DASHBOARD_CONTRACT_VERSION,
  type DashboardHealth,
  type QuotaSnapshot,
  type SettingsSnapshot,
} from "../contracts/dashboard";
import { isRangeKey, RANGE_KEYS, type RangeKey } from "../contracts/ranges";
import { isUsageRangeKey, USAGE_RANGE_KEYS, type UsageRangeKey } from "../contracts/usage";
import { createAnalyticsPresentationStore } from "./analytics-cache";
import { createAnalyticsSync } from "./analytics-sync";
import { AnalyticsTabs, QuotaUsageTabs } from "./components/analytics-tabs";
import { BuildMismatchStatus } from "./components/build-info";
import { AnalyticsIcon, QuotaIcon, RefreshIcon } from "./components/icons";
import { RangeLabel } from "./components/range-label";
import { ErrorCard, ReloadRequired } from "./components/states";
import { TemporalStatusStrip } from "./components/temporal-status";
import { createToaster, ToastRegion } from "./components/toast";
import type { ActiveViewScope, ConnectionState, DashboardClient } from "./dashboard-client";
import { onNavigate as onHostNavigate, takePendingNavigate } from "./embed/navigation";
import { ANALYTICS_UPDATING_LABEL, embedStaleLabel } from "./embed/panel-state";
import {
  copySettingsDiagnostics,
  settingsDiagnosticsWithServerFacts,
} from "./embed/settings-copy-action";
import { RANGE_LABELS, USAGE_RANGE_LABELS } from "./format";
import { analyticsTabForRoute, viewScopeForRoute } from "./navigation-model";
import { Button, Icon, SegmentedControl, SegmentedControlItem, Tooltip } from "./opencode-ui";
import { createQuery } from "./query";
import { createQuotaQuery } from "./quota-query";
import { AnalyticsViews, QuotaRoute, SettingsRoute, UsageRoute } from "./routes";
import {
  canonicalizeLocation,
  formatPath,
  type Location,
  modelsGroupForRoute,
  parseLocation,
  type Route,
  readStoredRange,
  routeShowsRangeSelector,
  writeStoredRange,
} from "./routing";
import { displayPreferencesFromValues } from "./settings-model";
import {
  buildMismatchMessage,
  contractMismatchMessage,
  describeError,
  isStaleAfterReconnect,
  shouldRefetchOnReconnect,
} from "./view-model";
import { QuotaLoading } from "./views/home";
import {
  catalogFromQuotaSnapshot,
  mergeVisibilityCatalog,
  readVisibilityCatalog,
  type VisibilityCatalog,
  visibilityCatalogEquals,
  writeVisibilityCatalog,
} from "./visibility-catalog";

export { SettingsRoute };

/**
 * Dashboard shell (design spec §10).
 *
 * Owns the history route, the range (URL plus `localStorage`), the SSE connection
 * state, and one settings read that supplies the visibility lists and display
 * preferences. Views stay presentational; each route container owns its own
 * fetch, so a range change refetches range-scoped queries only and the session
 * route never refetches on a range change at all.
 */

/**
 * Applies a route to the document's URL.
 *
 * A document without one to rewrite keeps its route in memory instead, and the
 * embed is that document: the host hands the page to `ui.embed` as a string
 * (`Embeds.CreateAsync({ html })`), so it has no served path, and
 * `history.replaceState` on such a document throws. Its own navigation still
 * works - `navigate` sets the signal either way - it simply has no URL and no
 * back stack, which the embed's own history (`Embeds.Back`) replaces.
 *
 * That is passed in, not guessed from a thrown exception: only the page that
 * supplied its own starting location is the in-memory one, so a browser's
 * history failure stays a failure instead of being hidden in every browser.
 */
function writeHistory(path: string, mode: "push" | "replace", inMemory: boolean): void {
  if (inMemory) return;
  if (mode === "push") window.history.pushState(null, "", path);
  else window.history.replaceState(null, "", path);
}

function initialLocation(): Location {
  const fallback = readStoredRange(browserStorage());
  if (typeof window === "undefined") return parseLocation("/quota", fallback);
  const initial = canonicalizeLocation(window.location, fallback);
  if (window.location.pathname + window.location.search + window.location.hash !== initial.path) {
    writeHistory(initial.path, "replace", false);
  }
  writeStoredRange(browserStorage(), initial.location.range);
  return initial.location;
}

function browserStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export function App(props: {
  client: DashboardClient;
  location?: Location;
  /**
   * Set by the plugin embed (`embed-main.tsx`): the page runs inside
   * `ui.embed`, not in a browser of its own.
   */
  embedded?: boolean;
  /** The embed's transport reset: abandons every read that is still out. */
  resetTransport?: () => void;
}): JSX.Element {
  // A page that was handed its own starting route is the embed: its document has
  // no URL to rewrite, so every route is kept in memory (`writeHistory`).
  const inMemoryHistory = props.location !== undefined;
  const [location, setLocation] = createSignal<Location>(props.location ?? initialLocation());
  const [connection, setConnection] = createSignal<ConnectionState>(props.client.connection());
  const [navTooltip, setNavTooltip] = createSignal<
    "home" | "analytics" | "refresh" | "settings" | undefined
  >();

  /** Opens a navigation link's tooltip on hover or focus, and closes it again. */
  const navTooltipHandlers = (name: NonNullable<ReturnType<typeof navTooltip>>) => ({
    onFocus: () => setNavTooltip(name),
    onBlur: () => setNavTooltip(undefined),
    onPointerEnter: () => setNavTooltip(name),
    onPointerLeave: () => setNavTooltip(undefined),
    onClick: () => setNavTooltip(undefined),
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Escape") setNavTooltip(undefined);
    },
  });
  const [diagnosticsCopied, setDiagnosticsCopied] = createSignal(false);
  const [health, setHealth] = createSignal<DashboardHealth | undefined>(undefined);
  const [healthError, setHealthError] = createSignal<unknown>();
  const [contractMismatch, setContractMismatch] = createSignal<string | undefined>(undefined);
  const [reloadToken, setReloadToken] = createSignal(0);
  const [quotaReloadToken, setQuotaReloadToken] = createSignal(0);
  /** Usage reloads on quota observations and on settings/import changes. */
  const [usageReloadToken, setUsageReloadToken] = createSignal(0);
  /** Bumped for an analytics generation: only Usage's recorded activity reads. */
  const [activityReloadToken, setActivityReloadToken] = createSignal(0);
  /** Bumped when a local history change may have removed rows Usage shows. */
  const [usageHistoryToken, setUsageHistoryToken] = createSignal(0);
  const analyticsStore = createAnalyticsPresentationStore((input) => props.client.home(input), {
    owner: () => props.client,
  });
  const [homeSnapshot, setHomeSnapshot] = createSignal<QuotaSnapshot | undefined>(undefined);
  const quotaQuery = createQuotaQuery((refresh) =>
    props.client.quota(refresh ? { refresh: true } : undefined),
  );
  createEffect(() => {
    const snapshot = quotaQuery.data();
    if (snapshot) setHomeSnapshot(snapshot);
  });
  const [routeStale, setRouteStale] = createSignal(false);
  const [routeSyncable, setRouteSyncable] = createSignal(false);
  const reportStale = (stale: boolean, syncable = false): void => {
    batch(() => {
      setRouteStale(stale);
      setRouteSyncable(syncable);
    });
  };
  /** Bumped on every reconnection: it refetches each route and anchors staleness. */
  const [reconnectEpoch, setReconnectEpoch] = createSignal(0);
  const [settingsFreshEpoch, setSettingsFreshEpoch] = createSignal(0);

  const toaster = createToaster();
  onCleanup(() => analyticsStore.dispose());

  const range = () => location().range;
  const route = () => location().route;
  const usageRoute = (): Extract<Route, { name: "usage" }> | undefined => {
    const current = route();
    return current.name === "usage" ? current : undefined;
  };
  // Diagnostic only: never the argument to the contract/load-state gate below.
  const buildWarning = createMemo(() => buildMismatchMessage(health()));
  const analyticsTab = (): "analytics" | "models" | undefined => analyticsTabForRoute(route());
  const modelsDimension = (): AnalyticsDimension | undefined => {
    return modelsGroupForRoute(route());
  };
  // Inference links elsewhere in the Analytics section return to the last grouping
  // the user chose, while the URL remains the source of truth on Inference itself.
  const [rememberedModelsDimension, setRememberedModelsDimension] =
    createSignal<AnalyticsDimension>("provider");
  createEffect(() => {
    const dimension = modelsDimension();
    if (dimension !== undefined) setRememberedModelsDimension(dimension);
  });
  const activeScope = createMemo<ActiveViewScope>(() => viewScopeForRoute(route()));

  async function signalActiveView(scope: ActiveViewScope): Promise<void> {
    try {
      await props.client.setActiveView?.(scope);
    } catch {
      // Older servers may not expose this advisory endpoint; reads still work.
    }
  }

  createEffect(() => {
    const scope = activeScope();
    if (connection() !== "live") return;
    // Surface changes and each stream opening reassert interest; reads, range
    // updates and signal completion do not feed this effect or retry it.
    void signalActiveView(scope);
  });

  const settingsQuery = createQuery<SettingsSnapshot>(() => props.client.settings());
  const preferences = createMemo(() =>
    displayPreferencesFromValues(settingsQuery.data()?.values ?? {}),
  );

  let latestSettings: Promise<boolean> | undefined;
  /**
   * The one settings read: whoever asks, an applied payload is fresh for the
   * reconnect epoch it was asked in. A read another one superseded answers with
   * that one's outcome.
   */
  function readSettings(): Promise<boolean> {
    const epoch = reconnectEpoch();
    const read: Promise<boolean> = settingsQuery.run().then((applied) => {
      if (applied) {
        setSettingsFreshEpoch(epoch);
        return true;
      }
      return latestSettings === read ? false : (latestSettings ?? false);
    });
    latestSettings = read;
    return read;
  }

  createEffect(
    on([() => route().name, () => quotaReloadToken()], ([routeName, token], previous) => {
      if (routeName !== "settings") return;
      // Entry loads the optional catalog only when nothing is cached. A quota
      // tick while Settings is open refreshes it so temporal rows stay live.
      const tokenChanged = previous !== undefined && previous[1] !== token;
      if (!tokenChanged && homeSnapshot()) return;
      void quotaQuery.read({ changed: tokenChanged });
    }),
  );

  /**
   * The visibility section names individual cards, including cards hidden on
   * Quota. The bounded cache also remembers absent cards through failed or
   * incomplete reads, navigation and reload. Ids are configuration keys only,
   * never display labels; the empty state lasts until either source has cards.
   */
  const [catalogCache, setCatalogCache] = createSignal<VisibilityCatalog>(
    readVisibilityCatalog(browserStorage()),
  );
  const quotaCatalog = createMemo(() => catalogFromQuotaSnapshot(homeSnapshot()));
  const catalog = createMemo(() => mergeVisibilityCatalog(quotaCatalog(), catalogCache()));

  // Compare before writing: the cache signal feeds the merged catalog, so a
  // blind set would rerun this effect forever.
  createEffect(() => {
    const merged = catalog();
    if (visibilityCatalogEquals(merged, catalogCache())) return;
    setCatalogCache(merged);
    writeVisibilityCatalog(browserStorage(), merged);
  });

  function updateRange(next: RangeKey): void {
    navigate(formatPath(route(), next));
  }

  /** Usage keeps its own range vocabulary; the Analytics range is untouched. */
  function updateUsageRange(next: UsageRangeKey): void {
    navigate(formatPath({ name: "usage", usageRange: next }, range()));
  }

  function navigate(path: string): void {
    const next = parseLocation(path, range());
    if (next.route.name === "not-found") return;
    const canonical = formatPath(next.route, next.range);
    if (window.location.pathname + window.location.search === canonical) return;
    writeHistory(canonical, "push", inMemoryHistory);
    writeStoredRange(browserStorage(), next.range);
    setLocation(next);
  }

  /**
   * OpenCode's Settings opens the page in a dialog for its settings alone: the
   * window sends `/settings` there and nowhere else, so that route from the
   * host, unlike the page's own gear, leaves no way to the other views.
   */
  const [openedForSettings, setOpenedForSettings] = createSignal(false);
  const settingsOnly = (): boolean => openedForSettings() && route().name === "settings";

  function navigateFromHost(path: string): void {
    setOpenedForSettings(parseLocation(path, range()).route.name === "settings");
    navigate(path);
  }

  if (props.embedded) {
    // The window may have sent a route before this app existed (it answers the
    // page's `ready`, which is posted before the first render). Apply it once,
    // then follow every later one through the same parse-and-navigate path.
    const queued = takePendingNavigate();
    if (queued !== undefined) navigateFromHost(queued);
    onCleanup(onHostNavigate(navigateFromHost));
  }

  /** True when the settings payload is failed or older than the last reconnect. */
  const settingsStale = (): boolean =>
    settingsQuery.error() !== undefined ||
    isStaleAfterReconnect(reconnectEpoch(), settingsFreshEpoch());

  /** What the page marks stale: the value SettingsRoute shows and a copy records. */
  const settingsPageStale = (): boolean =>
    connection() !== "live" || isStaleAfterReconnect(reconnectEpoch(), settingsFreshEpoch());

  /** 1.4.0's quota staleness: the read failed, or the server flagged the payload. */
  const quotaStale = (): boolean =>
    quotaQuery.error() !== undefined || quotaQuery.data()?.stale === true;

  /**
   * The one status label.
   *
   * The embed follows 1.4.0's Desktop panel (`native/panel.tsx` at 74e8fcfd):
   * connection first, then display settings (which gate the Quota cards), then
   * anything else that may be out of date. The browser page keeps its own
   * order, and marks settings stale only while the Settings route is open, so
   * `embedded` selects between the two and the browser dashboard does not move.
   */
  const staleLabel = (): string | undefined => {
    if (props.embedded) {
      return embedStaleLabel({
        connection: connection(),
        settingsLoaded: settingsQuery.data() !== undefined,
        settingsStale: settingsStale(),
        // Settings is the one route that reports no staleness of its own, so the
        // marker there would be the previous route's.
        routeStale: route().name !== "settings" && routeStale(),
        quotaFailed: quotaQuery.error() !== undefined,
        healthFailed: healthError() !== undefined,
        analyticsUpdating:
          analyticsSync !== undefined &&
          analyticsTab() !== undefined &&
          routeSyncable() &&
          !analyticsSync.spent(),
      });
    }
    if (
      connection() !== "live" ||
      quotaQuery.error() !== undefined ||
      healthError() !== undefined ||
      (route().name === "settings" ? settingsStale() : routeStale())
    ) {
      return connection() === "connecting"
        ? "Connecting…"
        : connection() === "reconnecting"
          ? "Reconnecting…"
          : "Data may be stale";
    }
    return undefined;
  };

  let latestHealth: Promise<boolean> | undefined;
  let healthRun = 0;
  /** Re-reads the build/contract diagnostic; the latest asked one wins. */
  function readHealth(): Promise<boolean> {
    const run = ++healthRun;
    const read: Promise<boolean> = (async () => {
      try {
        const currentHealth = await props.client.health();
        if (run !== healthRun) return latestHealth ?? true;
        setHealth(currentHealth);
        setHealthError(undefined);
        setContractMismatch(contractMismatchMessage(currentHealth.contractVersion));
        return true;
      } catch (error) {
        if (run !== healthRun) return latestHealth ?? false;
        setHealthError(error);
        return false;
      }
    })();
    latestHealth = read;
    return read;
  }

  const [refreshing, setRefreshing] = createSignal(false);
  /** The label as it was when a refresh started, so it does not flicker mid-run. */
  const [heldStale, setHeldStale] = createSignal<string>();
  const shownStale = (): string | undefined => (refreshing() ? heldStale() : staleLabel());

  // The embed only: the browser dashboard has no forced sync to ask for.
  const askAnalyticsRefresh = props.embedded
    ? props.client.analyticsRefresh?.bind(props.client)
    : undefined;
  const analyticsSync =
    askAnalyticsRefresh &&
    createAnalyticsSync({
      ask: askAnalyticsRefresh,
      reload: () => setReloadToken((token) => token + 1),
      stale: routeStale,
      automatic: () =>
        analyticsTab() !== undefined && connection() === "live" && routeSyncable() && !refreshing(),
      range,
    });
  createEffect(
    on([() => formatPath(route(), range()), reconnectEpoch], () => analyticsSync?.reset(), {
      defer: true,
    }),
  );
  onCleanup(() => analyticsSync?.reset());

  /**
   * The panel's Retry and Refresh: everything still out is abandoned, then the
   * settings, health, a forced quota read and the active route are read again.
   *
   * Every route token is bumped, but only the mounted route reads on them
   * (`native/panel-state.ts:280-305` at 74e8fcfd). On an analytics route the
   * index is synced too, and the route reads once more when that has ended.
   */
  async function retryEmbedded(): Promise<void> {
    if (refreshing()) return;
    setHeldStale(staleLabel());
    setRefreshing(true);
    try {
      // A forced read that is stuck must not be the one joined below.
      quotaQuery.invalidate();
      props.resetTransport?.();
      // Lets the abandoned reads fail before anything asks again.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // A read the connection retired says nothing: the one after it does.
      const quota = quotaQuery
        .refresh()
        .then((applied) =>
          applied || quotaQuery.error() !== undefined ? applied : quotaQuery.read(),
        );
      const reads = Promise.all([readSettings(), readHealth(), quota]);
      setReloadToken((token) => token + 1);
      setQuotaReloadToken((token) => token + 1);
      setUsageReloadToken((token) => token + 1);
      setActivityReloadToken((token) => token + 1);
      const synced = analyticsTab() === undefined ? undefined : analyticsSync?.run(range());
      const [settingsRead, healthRead, quotaRead] = await reads;
      const analytics = await synced;
      const failures = [
        settingsRead ? "" : `Display settings: ${describeError(settingsQuery.error())}`,
        healthRead ? "" : `Server check: ${describeError(healthError())}`,
        quotaRead ? "" : `Quota: ${describeError(quotaQuery.error())}`,
      ].filter((failure) => failure !== "");
      const unrefreshed = analytics === "failed" ? "Analytics could not be refreshed." : "";
      const updating = analytics === "running" ? "Analytics is still updating." : "";
      const partial = quotaQuery.data()?.stale
        ? "Some providers could not be refreshed. Their last known values are shown."
        : "";
      const sentences = (...parts: string[]) => parts.filter((part) => part !== "").join(" ");
      if (failures.length > 0) {
        toaster.push("error", sentences("Refresh failed.", ...failures, unrefreshed));
      } else if (unrefreshed) {
        toaster.push(
          "error",
          sentences(unrefreshed, partial || "Settings and quotas were refreshed."),
        );
      } else if (partial) {
        toaster.push("info", sentences(partial, updating));
      } else if (updating) {
        toaster.push("info", sentences("Settings and quotas refreshed.", updating));
      } else {
        toaster.push(
          "success",
          analytics === "done"
            ? "Settings, quotas and analytics refreshed."
            : "Settings and quotas refreshed.",
        );
      }
    } finally {
      setRefreshing(false);
      analyticsSync?.check();
    }
  }

  /**
   * 1.4.0's About action: copy a privacy-safe diagnostics summary.
   *
   * Server facts are read on demand through the bridge and never cached, so a
   * copy always reports the build, runtime (OpenCode's own version included)
   * and store facts the server has right now. A failed read keeps every other
   * section and says the server facts are unavailable.
   */
  function copyDiagnostics(): void {
    setDiagnosticsCopied(false);
    const clipboard = globalThis.navigator?.clipboard;
    const appVersion = BUILD_IDENTITY.version === "unknown" ? undefined : BUILD_IDENTITY.version;
    const build = BUILD_IDENTITY.build === "unknown" ? undefined : BUILD_IDENTITY.build;
    void copySettingsDiagnostics(
      () =>
        settingsDiagnosticsWithServerFacts(
          () => props.client.diagnostics(),
          homeSnapshot(),
          settingsQuery.data(),
          settingsPageStale(),
          {
            appVersion,
            build,
            dashboardContractVersion: DASHBOARD_CONTRACT_VERSION,
            quotaUnavailable: homeSnapshot() === undefined && quotaStale(),
            settingsUnavailable:
              settingsQuery.data() === undefined && settingsQuery.error() !== undefined,
          },
        ),
      clipboard?.writeText?.bind(clipboard),
      (tone, message) => {
        setDiagnosticsCopied(tone === "success");
        toaster.push(tone, message);
      },
    );
  }

  const diagnosticsAction = (): JSX.Element => (
    <Button
      variant="ghost-muted"
      size="small"
      aria-label="Copy diagnostics"
      title="Copy diagnostics"
      onClick={copyDiagnostics}
    >
      <Icon name={diagnosticsCopied() ? "check" : "copy"} size="small" />
      <span>Copy diagnostics</span>
    </Button>
  );

  /** Grouping is view state, so it replaces the current history entry, not adds one. */
  function replaceModelsDimension(dimension: AnalyticsDimension): void {
    const current = location();
    if (current.route.name !== "models") return;
    const next: Location = { ...current, route: { name: "models", dimension } };
    const path = formatPath(next.route, next.range);
    if (window.location.pathname + window.location.search === path) return;
    writeHistory(path, "replace", inMemoryHistory);
    setLocation(next);
  }

  // One delegated listener also covers the presentational project/session links.
  // Preserve native new-tab, download, external and modifier-click behavior.
  function onNavigate(event: MouseEvent): void {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const anchor = (event.target as Element | null)?.closest?.("a");
    const href = anchor?.getAttribute("href");
    if (
      !anchor ||
      !href ||
      !href.startsWith("/") ||
      href.startsWith("//") ||
      anchor.hasAttribute("download") ||
      (anchor.getAttribute("target") && anchor.getAttribute("target") !== "_self") ||
      parseLocation(href, range()).route.name === "not-found"
    )
      return;
    event.preventDefault();
    navigate(href);
  }

  /**
   * Connection transitions (spec §10 States). Returning from a drop is the one
   * transition that lost data — the server keeps no replay — so it refetches
   * every route and the settings read, and the stale marker stays up until those
   * refetches actually land (`settingsFreshEpoch` here, a fresh epoch inside each
   * route container). The first connect is deliberately excluded: the initial
   * load is already fetching, and both toasting and refetching there would be a
   * spurious duplicate.
   */
  let previousConnection: ConnectionState | undefined;
  createEffect(() => {
    const state = connection();
    if (previousConnection === state) return;
    const previous = previousConnection;
    previousConnection = state;
    if (previous === "live" && state !== "live") quotaQuery.invalidate();
    if (!shouldRefetchOnReconnect(previous, state)) return;
    quotaQuery.reconnected();
    setReconnectEpoch(reconnectEpoch() + 1);
    // Health is not a route read, so no token re-runs it: without this a
    // plugin reload or a server switch would keep the old build/contract
    // diagnostic on screen.
    void readHealth();
    void readSettings();
  });

  onMount(() => {
    const onPopState = () => {
      const next = parseLocation(
        window.location.pathname + window.location.search,
        readStoredRange(browserStorage()),
      );
      writeStoredRange(browserStorage(), next.range);
      setLocation(next);
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("click", onNavigate);
    const unsubscribeConnection = props.client.onConnectionChange(setConnection);
    const unsubscribeEvents = props.client.subscribe((event) => {
      // Invalidation is silent by design: only meaningful events toast.
      if (event.topic === "settings.changed") {
        // Import opt-in/opt-out changes what Usage serves, even when the
        // settings read itself is still in flight.
        setUsageReloadToken((token) => token + 1);
        void readSettings();
        return;
      }
      if (event.topic === "quota.changed") {
        setQuotaReloadToken((token) => token + 1);
        setUsageReloadToken((token) => token + 1);
        // A local history change may have added or deleted the rows the view
        // shows, which a provider poll never does. The payload it revalidates
        // stays on screen, so an import never blanks the card.
        if (event.scope === "usage-history") setUsageHistoryToken((token) => token + 1);
        return;
      }
      setReloadToken((token) => token + 1);
      setActivityReloadToken((token) => token + 1);
    });
    void readHealth().then(() => readSettings());
    onCleanup(() => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("click", onNavigate);
      unsubscribeConnection();
      unsubscribeEvents();
    });
  });

  return (
    <div class="qg-app" data-grey-usage={preferences().greyDashboardUsage ? "true" : undefined}>
      <Show when={!settingsOnly() || shownStale() || buildWarning()}>
        <header class="qg-chrome">
          <Show when={!settingsOnly()}>
            <nav class="qg-topbar__brand" aria-label="Views">
              <Tooltip value="Quota" forceOpen={navTooltip() === "home"}>
                <a
                  class="qg-topbar__link qg-nav-icon"
                  aria-label="Quota"
                  {...navTooltipHandlers("home")}
                  aria-current={route().name === "home" ? "page" : undefined}
                  href={formatPath({ name: "home" }, range())}
                >
                  <QuotaIcon />
                </a>
              </Tooltip>
              <Tooltip value="Analytics" forceOpen={navTooltip() === "analytics"}>
                <a
                  class="qg-topbar__link qg-nav-icon"
                  aria-label="Analytics"
                  data-section-active={analyticsTab() === undefined ? undefined : "true"}
                  href={formatPath({ name: "analytics" }, range())}
                  {...navTooltipHandlers("analytics")}
                >
                  <AnalyticsIcon />
                </a>
              </Tooltip>
            </nav>
          </Show>
          <div class="qg-topbar__actions">
            <BuildMismatchStatus message={buildWarning()} />
            <Show when={shownStale()}>
              {(label) => (
                <Show
                  when={props.embedded}
                  fallback={
                    <span class="qg-stale" aria-live="polite">
                      {label()}
                    </span>
                  }
                >
                  <div class="qg-stale-group">
                    <span class="qg-stale" aria-live="polite">
                      {label()}
                    </span>
                    <Show
                      when={connection() !== "connecting" && label() !== ANALYTICS_UPDATING_LABEL}
                    >
                      <button
                        type="button"
                        class="qg-stale__retry"
                        aria-label={refreshing() ? "Refreshing…" : "Retry dashboard data"}
                        aria-busy={refreshing()}
                        disabled={refreshing()}
                        onClick={() => void retryEmbedded()}
                      >
                        {refreshing() ? "Refreshing…" : "Retry"}
                      </button>
                    </Show>
                  </div>
                </Show>
              )}
            </Show>
            <Show when={props.embedded && (!settingsOnly() || shownStale())}>
              <Tooltip value="Refresh" forceOpen={navTooltip() === "refresh"}>
                <button
                  type="button"
                  class="qg-topbar__link"
                  aria-label="Refresh"
                  {...navTooltipHandlers("refresh")}
                  aria-busy={refreshing()}
                  disabled={refreshing()}
                  onClick={() => {
                    setNavTooltip(undefined);
                    void retryEmbedded();
                  }}
                >
                  <RefreshIcon />
                </button>
              </Tooltip>
            </Show>
            <Show when={!settingsOnly()}>
              <Tooltip value="Settings" forceOpen={navTooltip() === "settings"}>
                <a
                  class="qg-topbar__link"
                  aria-label="Settings"
                  {...navTooltipHandlers("settings")}
                  aria-current={route().name === "settings" ? "page" : undefined}
                  href={formatPath({ name: "settings" }, range())}
                >
                  <Icon name="settings-gear" />
                </a>
              </Tooltip>
            </Show>
          </div>
        </header>
      </Show>
      <div class="qg-frame">
        <header class="qg-topbar">
          <div class="qg-topbar__left">
            <Show
              when={analyticsTab()}
              fallback={
                <Show
                  when={route().name === "home" || route().name === "usage"}
                  fallback={
                    <span class="qg-frame-tab">
                      {route().name === "settings" ? "Settings" : "Dashboard"}
                    </span>
                  }
                >
                  <QuotaUsageTabs
                    active={route().name === "usage" ? "usage" : "quota"}
                    range={range()}
                    usageRange={usageRoute()?.usageRange}
                  />
                </Show>
              }
            >
              {(tab) => (
                <AnalyticsTabs
                  active={tab()}
                  range={range()}
                  modelsDimension={modelsDimension() ?? rememberedModelsDimension()}
                />
              )}
            </Show>
          </div>
          <div class="qg-topbar__actions">
            <Show when={route().name === "home" ? homeSnapshot()?.temporal : undefined}>
              {(temporal) => (
                <TemporalStatusStrip
                  providers={temporal().providers}
                  overrides={preferences().temporalProviderOverrides}
                />
              )}
            </Show>
            <Show when={usageRoute()}>
              {(usageRoute) => (
                <SegmentedControl
                  class="qg-range qg-usage-range"
                  aria-label="Usage range"
                  value={usageRoute().usageRange}
                  onChange={(value) => {
                    if (isUsageRangeKey(value)) updateUsageRange(value);
                  }}
                >
                  {USAGE_RANGE_KEYS.map((key) => (
                    <SegmentedControlItem value={key}>
                      {USAGE_RANGE_LABELS[key] ?? key}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              )}
            </Show>
            <Show when={routeShowsRangeSelector(route())}>
              <SegmentedControl
                class="qg-range"
                aria-label="Time range"
                value={range()}
                onChange={(value) => {
                  if (isRangeKey(value)) updateRange(value);
                }}
              >
                {RANGE_KEYS.map((key) => (
                  <SegmentedControlItem value={key}>
                    <RangeLabel
                      label={RANGE_LABELS[key] ?? key}
                      pending={analyticsStore.pending().has(key)}
                    />
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </Show>
          </div>
        </header>

        <main class="qg-main" data-settings={route().name === "settings" ? "true" : undefined}>
          <Show
            when={contractMismatch() === undefined}
            fallback={<ReloadRequired message={contractMismatch() ?? ""} />}
          >
            <Switch>
              <Match when={route().name === "home"}>
                {/*
                  The embed waits for the first settings read, as 1.4.0's panel
                  did: hidden cards and display preferences come only from a real
                  payload, so mounting earlier would draw defaults. A failed first
                  read shows the retry instead; a later failure keeps the
                  last-known payload and the route stays.
                */}
                <Show
                  when={!props.embedded || settingsQuery.data() !== undefined}
                  fallback={
                    <Show when={settingsQuery.error() !== undefined} fallback={<QuotaLoading />}>
                      <ErrorCard
                        message="Display settings could not be loaded. Quota cards are unavailable until the settings read succeeds."
                        retryable
                        onRetry={retryEmbedded}
                      />
                    </Show>
                  }
                >
                  <QuotaRoute
                    client={props.client}
                    quotaQuery={quotaQuery}
                    reloadToken={quotaReloadToken()}
                    reconnectEpoch={reconnectEpoch()}
                    preferences={preferences()}
                    hiddenCards={settingsQuery.data()?.visibility.hiddenCards ?? []}
                    hiddenRows={settingsQuery.data()?.visibility.hiddenRows ?? []}
                    onSnapshot={setHomeSnapshot}
                    onStale={reportStale}
                    onRetryShell={() => {
                      void readSettings();
                      setReloadToken((token) => token + 1);
                      void readHealth();
                    }}
                  />
                </Show>
              </Match>
              <Match when={usageRoute()}>
                {(usageRoute) => (
                  <UsageRoute
                    client={props.client}
                    route={usageRoute()}
                    reloadToken={usageReloadToken()}
                    activityReloadToken={activityReloadToken()}
                    usageHistoryToken={usageHistoryToken()}
                    reconnectEpoch={reconnectEpoch()}
                    preferences={preferences()}
                    quotaQuery={quotaQuery}
                    cards={homeSnapshot()?.providers.cards}
                    cardsStale={homeSnapshot()?.stale}
                    onStale={reportStale}
                  />
                )}
              </Match>
              <Match when={analyticsTab() !== undefined}>
                <AnalyticsViews
                  client={props.client}
                  store={analyticsStore}
                  connection={connection()}
                  route={route()}
                  range={range()}
                  reloadToken={reloadToken()}
                  reconnectEpoch={reconnectEpoch()}
                  onStale={reportStale}
                  onRead={analyticsSync?.onRead}
                  onModelsDimensionChange={replaceModelsDimension}
                />
              </Match>

              <Match when={route().name === "settings"}>
                <SettingsRoute
                  client={props.client}
                  query={settingsQuery}
                  onReload={readSettings}
                  catalog={catalog()}
                  temporal={homeSnapshot()?.temporal}
                  toaster={toaster}
                  stale={settingsPageStale()}
                  onRetry={props.embedded ? retryEmbedded : undefined}
                  webDashboardToggle={props.embedded ? true : undefined}
                  nativeQuotaAlerts={props.embedded ? true : undefined}
                  aboutAction={props.embedded ? diagnosticsAction() : undefined}
                />
              </Match>

              <Match when={true}>
                <div class="qg-error-card" role="alert">
                  <span>That address does not match a dashboard page.</span>
                  <a href={formatPath({ name: "home" }, range())}>Go home</a>
                </div>
              </Match>
            </Switch>
          </Show>
        </main>
      </div>

      <ToastRegion toaster={toaster} />
    </div>
  );
}
