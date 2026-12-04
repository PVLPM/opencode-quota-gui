/**
 * The native panel's shell state (Stage 5).
 *
 * The panel now hosts the full dashboard, so this controller owns only what the
 * shell needs across routes: the settings read that supplies display preferences
 * and visibility, diagnostics, the host recovery anchor, and the per-topic
 * refresh tokens route containers listen to. Quota, analytics and drilldown
 * payloads belong to the shared route containers; this module never duplicates
 * their fetch logic.
 *
 * Visibility fails closed: the panel renders quota cards only from a real
 * settings payload. A later failure keeps the last-known payload and reports it
 * stale with a local retry; an initial failure shows the retry instead of
 * synthesized defaults.
 *
 * The Subscription exists only while the host shows the tab; host loss marks
 * cached data stale and its return reopens the transport once. No timer,
 * heartbeat, URL, history entry or `localStorage` key is involved.
 */
import { type Accessor, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type {
  DashboardEvent,
  DashboardHealth,
  QuotaSnapshot,
  SettingsSnapshot,
} from "../contracts/dashboard.js";
import type { DashboardRpcViewScope } from "../rpc.js";
import { createQuery } from "../ui/query.js";
import { createQuotaQuery, type QuotaQuery } from "../ui/quota-query.js";
import { displayPreferencesFromValues } from "../ui/settings-model.js";
import { buildMismatchMessage, contractMismatchMessage } from "../ui/view-model.js";
import type { NativeDashboardConnection } from "./dashboard-client.js";

export interface DashboardPanelOptions {
  client: DashboardPanelClient;
  /** True while the host shows this panel tab; subscriptions follow it. */
  visible: Accessor<boolean>;
  /** Live connection of the host server; absent or true means not known lost. */
  hostConnected?: Accessor<boolean>;
}

/**
 * The slice of the native client the panel shell owns. Route-specific reads are
 * deliberately absent: the shared route containers perform them.
 */
export interface DashboardPanelClient {
  settings(): Promise<SettingsSnapshot>;
  health(): Promise<DashboardHealth>;
  quota?(input?: { refresh?: boolean }): Promise<QuotaSnapshot>;
  subscribe(listener: (event: DashboardEvent) => void): () => void;
  onConnectionChange(listener: (state: NativeDashboardConnection) => void): () => void;
  onReconnect(listener: () => void): () => void;
  connection(): NativeDashboardConnection;
  reconnect(): Promise<void>;
  suspend?(): void;
  resume?(): Promise<void>;
  /** Live viewer interest; optional so the lifecycle stays testable in isolation. */
  setActiveView?(scope: DashboardRpcViewScope): Promise<void>;
}

export interface DashboardPanelState {
  quotaQuery: QuotaQuery;
  settings: Accessor<SettingsSnapshot | undefined>;
  /** The last settings read failure; a present `settings` is the last known payload. */
  settingsError: Accessor<unknown>;
  /** True when the settings read failed: visibility is last known or unavailable. */
  settingsStale: Accessor<boolean>;
  healthError: Accessor<unknown>;
  connection: Accessor<NativeDashboardConnection>;
  buildWarning: Accessor<string | undefined>;
  contractMismatch: Accessor<string | undefined>;
  /** Display preferences only once a settings payload exists — never defaults. */
  preferences: Accessor<ReturnType<typeof displayPreferencesFromValues> | undefined>;
  /** Bumped after a transport reconnect; route containers refetch on it. */
  reconnectEpoch: Accessor<number>;
  /** Bumped for analytics/drilldown invalidations. */
  reloadToken: Accessor<number>;
  /** Bumped for quota invalidations and for the Quota route. */
  quotaReloadToken: Accessor<number>;
  /** Bumped for usage history and import-setting invalidations. */
  usageReloadToken: Accessor<number>;
  /** Bumped for an analytics generation: only Usage's recorded activity reads. */
  activityReloadToken: Accessor<number>;
  /** Bumped when a local history change added or removed rows Usage shows. */
  usageHistoryToken: Accessor<number>;
  /** True when the host server dropped and no routed read has landed since. */
  hostStale: Accessor<boolean>;
  /** Anchors the current routed payload as fresh for the current host epoch. */
  markFresh: () => void;
  /** Explicit recovery after a transport or host failure. */
  retry: (options?: { refreshQuota?: boolean }) => void;
  /** Reasserts the scope this window needs from the shared runtime. */
  setScope: (scope: DashboardRpcViewScope) => void;
}

export function createDashboardPanelState(options: DashboardPanelOptions): DashboardPanelState {
  const client = options.client;
  const settingsQuery = createQuery<SettingsSnapshot>(() => client.settings());
  const quotaQuery = createQuotaQuery((refresh) => {
    if (!client.quota) return Promise.reject(new Error("Quota is unavailable"));
    return client.quota(refresh ? { refresh: true } : undefined);
  });
  const [health, setHealth] = createSignal<DashboardHealth>();
  const [healthError, setHealthError] = createSignal<unknown>();
  const [connection, setConnection] = createSignal<NativeDashboardConnection>(client.connection());
  const [reconnectEpoch, setReconnectEpoch] = createSignal(0);
  const [freshSettingsEpoch, setFreshSettingsEpoch] = createSignal(0);
  const [reloadToken, setReloadToken] = createSignal(0);
  const [quotaReloadToken, setQuotaReloadToken] = createSignal(0);
  const [usageReloadToken, setUsageReloadToken] = createSignal(0);
  const [activityReloadToken, setActivityReloadToken] = createSignal(0);
  const [usageHistoryToken, setUsageHistoryToken] = createSignal(0);
  const [hostEpoch, setHostEpoch] = createSignal(0);
  const [freshHostEpoch, setFreshHostEpoch] = createSignal(0);
  /** The host epoch a successful transport reconnect has restored. */
  const [recoveredHostEpoch, setRecoveredHostEpoch] = createSignal(0);

  let settingsInFlight: Promise<boolean> | undefined;
  let settingsReadEpoch = 0;
  // `changed` is an invalidation event: the in-flight read may predate it, so
  // one follow-up read is owed. A plain retry just joins the in-flight read.
  function refreshSettings(changed = false): void {
    const epoch = reconnectEpoch();
    if (settingsInFlight) {
      if (changed || settingsReadEpoch !== epoch) {
        void settingsInFlight.then(() => refreshSettings());
      }
      return;
    }
    settingsReadEpoch = epoch;
    settingsInFlight = settingsQuery.run();
    void settingsInFlight.then((applied) => {
      if (applied) setFreshSettingsEpoch(epoch);
      settingsInFlight = undefined;
    });
  }

  let healthInFlight: Promise<void> | undefined;
  async function refreshHealth(): Promise<void> {
    if (healthInFlight) return healthInFlight;
    healthInFlight = (async () => {
      try {
        setHealth(await client.health());
        setHealthError(undefined);
      } catch (error) {
        setHealthError(error);
      }
    })();
    await healthInFlight;
    healthInFlight = undefined;
  }

  function handleEvent(event: DashboardEvent): void {
    if (event.topic === "settings.changed") {
      setUsageReloadToken((token) => token + 1);
      refreshSettings(true);
      return;
    }
    if (event.topic === "quota.changed") {
      setQuotaReloadToken((token) => token + 1);
      setUsageReloadToken((token) => token + 1);
      // A local history change may have added or deleted the rows the panel
      // shows, which a provider poll never does. The payload it revalidates is
      // kept on screen, so an import never blanks the card.
      if (event.scope === "usage-history") setUsageHistoryToken((token) => token + 1);
      return;
    }
    // Session activity invalidates analytics and drilldown payloads, and the
    // Usage enrichment that is fed by the same analytics generation.
    setReloadToken((token) => token + 1);
    setActivityReloadToken((token) => token + 1);
  }

  function resumeClient(): void {
    if (client.resume) void client.resume();
    else void client.reconnect();
  }

  // The host's built-in server ref follows restarts and dropped event streams.
  // A loss marks the routed payload stale at once; its return reopens the
  // transport and refetches once. No timer, heartbeat or polling is involved.
  let hostWasConnected: boolean | undefined;
  createEffect(() => {
    const connected = options.hostConnected?.() ?? true;
    if (!connected) {
      quotaQuery.invalidate();
      hostWasConnected = false;
      setHostEpoch((epoch) => epoch + 1);
      client.suspend?.();
      return;
    }
    if (hostWasConnected === false) {
      hostWasConnected = true;
      // While hidden there is no held viewer to reopen; the show path reconnects
      // if this host epoch is still unanchored.
      if (options.visible()) resumeClient();
      return;
    }
    hostWasConnected = true;
  });

  // Visible-only subscription: the transport holds a viewer and an event
  // stream only while this tab can be seen. Returning to the tab refetches the
  // current route because events during the hidden period were live-only.
  let previousVisible: boolean | undefined;
  createEffect(
    on(options.visible, (visible) => {
      if (!visible) {
        previousVisible = false;
        return;
      }
      const reentered = previousVisible === false;
      previousVisible = true;
      const unsubscribe = client.subscribe(handleEvent);
      refreshHealth();
      refreshSettings();
      if (reentered) {
        setReloadToken((token) => token + 1);
        setQuotaReloadToken((token) => token + 1);
        setUsageReloadToken((token) => token + 1);
        // If the host dropped while this tab was hidden, no viewer existed to
        // reopen; the show path is where that recovery is completed.
        if (hostEpoch() > recoveredHostEpoch() && (options.hostConnected?.() ?? true)) {
          resumeClient();
        }
      }
      onCleanup(unsubscribe);
    }),
  );

  const unsubscribeConnection = client.onConnectionChange((next) => {
    if (next !== "live" && connection() === "live") quotaQuery.invalidate();
    setConnection(next);
  });
  const unsubscribeReconnect = client.onReconnect(() => {
    quotaQuery.reconnected();
    setRecoveredHostEpoch(hostEpoch());
    setReconnectEpoch((epoch) => epoch + 1);
    refreshHealth();
    refreshSettings();
  });
  onCleanup(() => {
    unsubscribeConnection();
    unsubscribeReconnect();
  });

  // Derived only from a real payload: on the first read's failure there is no
  // authoritative preference set, and the Quota route must not render defaults.
  const preferences = createMemo(() => {
    const snapshot = settingsQuery.data();
    return snapshot === undefined ? undefined : displayPreferencesFromValues(snapshot.values);
  });

  let retryReconnecting = false;
  return {
    quotaQuery,
    settings: settingsQuery.data,
    settingsError: settingsQuery.error,
    healthError,
    settingsStale: () =>
      settingsQuery.error() !== undefined || freshSettingsEpoch() < reconnectEpoch(),
    connection,
    buildWarning: () => buildMismatchMessage(health()),
    contractMismatch: () => {
      const current = health();
      return current === undefined ? undefined : contractMismatchMessage(current.contractVersion);
    },
    preferences,
    reconnectEpoch,
    reloadToken,
    quotaReloadToken,
    usageReloadToken,
    activityReloadToken,
    usageHistoryToken,
    hostStale: () => hostEpoch() > freshHostEpoch(),
    markFresh: () => {
      // A response can only anchor freshness after the host has returned and a
      // transport reconnect has succeeded for this host epoch. A read that was
      // already in flight when the host dropped cannot clear the marker.
      if (options.hostConnected?.() === false) return;
      if (hostEpoch() > recoveredHostEpoch()) return;
      setFreshHostEpoch(hostEpoch());
    },
    retry: (retryOptions) => {
      if (options.hostConnected?.() === false) return;
      const retryReads = () => {
        refreshSettings();
        void refreshHealth();
        if (retryOptions?.refreshQuota !== false && client.quota) void quotaQuery.refresh();
        setReloadToken((token) => token + 1);
      };
      if (connection() === "live") retryReads();
      else if (!retryReconnecting) {
        retryReconnecting = true;
        const releaseReads = quotaQuery.holdReads();
        void client
          .reconnect()
          .then(() => {
            if (retryOptions?.refreshQuota !== false && client.quota) void quotaQuery.refresh();
            releaseReads();
          })
          .catch(() => releaseReads())
          .finally(() => {
            retryReconnecting = false;
          });
      }
    },
    setScope: (scope) => {
      const result = client.setActiveView?.(scope);
      void result?.catch(() => undefined);
    },
  };
}
