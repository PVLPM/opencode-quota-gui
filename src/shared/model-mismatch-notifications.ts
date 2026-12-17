import type { SettingsSnapshot } from "../contracts/dashboard.js";
import type { DashboardConnection } from "./connection-state.js";
import { createNotificationIdGate } from "./notification-id-gate.js";
import type { NotificationHost } from "./quota-notification-presenter.js";

const TITLE = "Selected model changed";
const DESCRIPTION =
  "The selected model differs from the route of the last cache observation. The existing estimate is preserved until new cache activity is observed.";

/**
 * The transition fields a notice reads.
 *
 * The observation layer's transition carries more (`atMs`, the previous and
 * current comparisons); naming only what a notice uses keeps this rule free of
 * the observation runtime's transport and Node dependencies, so the GUI
 * window's VM can present a mismatch too.
 */
export interface ModelMismatchTransitionNotice {
  readonly id: string;
  readonly sessionId: string;
  readonly current: { readonly status: "unknown" | "matched" | "mismatched" };
}

export interface ModelMismatchNotificationSource {
  subscribeModelMismatchTransitions(
    listener: (transition: ModelMismatchTransitionNotice) => void,
  ): () => void;
}

export interface ModelChangeToastSettingsSource {
  settings(): Promise<SettingsSnapshot>;
  connection(): DashboardConnection;
  onConnectionChange(listener: (state: DashboardConnection) => void): () => void;
  subscribeSettingsChanged(listener: () => void): () => void;
  onReconnect(listener: () => void): () => void;
}

/**
 * The focused-toast policy a settings snapshot declares, or nothing when it does
 * not say.
 *
 * The value is nested in the notification policy object and may be absent on an
 * older server, so a caller keeps the preference it already has instead of
 * reading a missing field as "off". Both the transports that follow the
 * settings lifecycle and the window that reads them on demand share this read.
 */
export function modelChangeToastPolicy(snapshot: SettingsSnapshot): boolean | undefined {
  const policy = snapshot.values.nativeQuotaNotifications;
  if (typeof policy !== "object" || policy === null || Array.isArray(policy)) return undefined;
  const flag = (policy as Record<string, unknown>).modelChangeToastEnabled;
  return typeof flag === "boolean" ? flag : undefined;
}

/** Keeps the focused-toast preference in step with the window's live settings lifecycle. */
export function createModelChangeToastSetting(source: ModelChangeToastSettingsSource): {
  enabled: () => boolean;
  stop: () => void;
} {
  let enabled = true;
  let stopped = false;
  let pending = false;
  let readVersion = 0;
  let hasConnected = source.connection() === "live";

  const refresh = () => {
    const version = ++readVersion;
    pending = true;
    try {
      void source.settings().then(
        (snapshot) => {
          if (stopped || version !== readVersion) return;
          const policy = modelChangeToastPolicy(snapshot);
          if (policy !== undefined) enabled = policy;
          pending = false;
        },
        () => {
          if (stopped || version !== readVersion) return;
          pending = false;
        },
      );
    } catch {
      // A failed settings read keeps the last known policy/default-on behavior.
      if (!stopped && version === readVersion) pending = false;
    }
  };

  const unsubscribe = source.subscribeSettingsChanged(refresh);
  const unsubscribeConnection = source.onConnectionChange((state) => {
    if (state !== "live" || hasConnected) return;
    hasConnected = true;
    refresh();
  });
  const unsubscribeReconnect = source.onReconnect(() => {
    hasConnected = true;
    refresh();
  });
  refresh();

  return {
    enabled: () => !pending && enabled,
    stop: () => {
      if (stopped) return;
      stopped = true;
      readVersion += 1;
      pending = false;
      unsubscribe();
      unsubscribeConnection();
      unsubscribeReconnect();
    },
  };
}

/**
 * Delivers only live mismatch transitions for the selected builtin session.
 * Focused windows use a toast; background windows defer to the host's
 * permission-aware attention service without falling back when it suppresses.
 */
export function startModelMismatchNotificationSubscription(options: {
  readonly source: ModelMismatchNotificationSource;
  readonly currentSession: () => { readonly id: string; readonly builtin: boolean } | undefined;
  readonly host: NotificationHost;
  readonly focused: () => boolean;
  /** Gates only the focused-window toast; detection and background notifications stay active. */
  readonly modelChangeToastEnabled?: () => boolean;
}): () => void {
  let stopped = false;
  const delivered = createNotificationIdGate();

  const release = options.source.subscribeModelMismatchTransitions((transition) => {
    if (stopped || transition.current.status !== "mismatched") return;
    let current: ReturnType<typeof options.currentSession>;
    try {
      current = options.currentSession();
    } catch {
      return;
    }
    if (current?.builtin !== true || current.id !== transition.sessionId) return;
    if (!delivered.accept(transition.id)) return;

    let focused = false;
    try {
      focused = options.focused();
    } catch {
      // Unknown focus is treated like background so host notification settings apply.
    }
    if (focused) {
      try {
        if (options.modelChangeToastEnabled?.() === false) return;
      } catch {
        // Keep the existing default-on toast behavior if settings cannot be read.
      }
      options.host.toast.show({ title: TITLE, description: DESCRIPTION, variant: "default" });
      return;
    }
    void options.host.attention
      .notify({
        id: transition.id,
        title: TITLE,
        message: DESCRIPTION,
        variant: "default",
      })
      .catch(() => undefined);
  });

  return () => {
    if (stopped) return;
    stopped = true;
    delivered.reset();
    release();
  };
}
