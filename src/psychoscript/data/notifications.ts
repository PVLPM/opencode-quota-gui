/**
 * The window's notification layer.
 *
 * The rules are the shared ones in `src/shared`, not restated here: one
 * presentation per event id (a bounded 128-entry memory),
 * a toast in a focused window and the host's system notification otherwise,
 * and the wording the server wrote. What changes is the source: the Psychoscript
 * window has no event stream to iterate, so the pump hands each event to this
 * layer instead.
 *
 * Two channels arrive here:
 * - quota notifications, which the server composes and sends as safe payloads;
 * - model-selection mismatch transitions, which `session.ts` detects from a
 *   cache observation and the routed session's own record, and hands to
 *   `modelMismatch`. That the verdict is a mismatch at all, and that the window
 *   is allowed to raise it, is decided there; what is decided here is the
 *   surface and the wording.
 *
 * RPC events are live-only, so `lifecycle` calls `reset()` after a reconnect:
 * the ids and transitions remembered before the gap are forgotten, and a
 * server that resends an identity after reconnecting is presented again.
 */
import {
  type ModelMismatchNotificationSource,
  type ModelMismatchTransitionNotice,
  startModelMismatchNotificationSubscription,
} from "../../shared/model-mismatch-notifications.js";
import { createQuotaNotificationDelivery } from "../../shared/quota-notification-delivery.js";
import type {
  NotificationHost,
  QuotaNotificationPayload,
} from "../../shared/quota-notification-presenter.js";

/** The session this window shows, when it shows a builtin one. */
export interface NotificationSession {
  readonly id: string;
  readonly builtin: boolean;
}

export interface NotificationLayerOptions {
  readonly host: NotificationHost;
  /**
   * Whether this window is in front. Defaults to "no": the host's notification
   * service already shows a notification only when the window is not in front,
   * and the window half has no reading of its front-ness, so a toast here would
   * only duplicate what the host already decided to show.
   */
  readonly focused?: () => boolean;
  /** Defaults to "no session": no mismatch notice without one. */
  readonly currentSession?: () => NotificationSession | undefined;
  /** The focused-window toast preference from the window's settings. */
  readonly modelChangeToastEnabled?: () => boolean;
}

export interface NotificationLayer {
  /** Presents one quota notification unless this window already showed its id. */
  quota(payload: QuotaNotificationPayload): void;
  /** Delivers one live mismatch transition for the session this window shows. */
  modelMismatch(transition: ModelMismatchTransitionNotice): void;
  /** Forgets every delivered identity and transition. */
  reset(): void;
  stop(): void;
}

export function createNotificationLayer(options: NotificationLayerOptions): NotificationLayer {
  const focused = options.focused ?? (() => false);
  const currentSession = options.currentSession ?? (() => undefined);
  const delivery = createQuotaNotificationDelivery({ host: options.host, focused });

  // The shared rule subscribes to a source; this window is that source, fed by
  // the cache observer the session layer runs.
  const transitions = new Set<(transition: ModelMismatchTransitionNotice) => void>();
  const source: ModelMismatchNotificationSource = {
    subscribeModelMismatchTransitions(listener) {
      transitions.add(listener);
      return () => {
        transitions.delete(listener);
      };
    },
  };

  const startMismatch = (): (() => void) =>
    startModelMismatchNotificationSubscription({
      source,
      currentSession,
      host: options.host,
      focused,
      modelChangeToastEnabled: options.modelChangeToastEnabled,
    });

  let stopMismatch = startMismatch();
  let stopped = false;

  return {
    quota(payload) {
      if (stopped) return;
      delivery.deliver(payload);
    },

    modelMismatch(transition) {
      if (stopped) return;
      for (const listener of [...transitions]) {
        try {
          listener(transition);
        } catch {
          // One delivery listener never drops the others.
        }
      }
    },

    reset() {
      if (stopped) return;
      delivery.reset();
      // The subscription owns the remembered transitions; replacing it is what
      // forgets them.
      stopMismatch();
      stopMismatch = startMismatch();
    },

    stop() {
      if (stopped) return;
      stopped = true;
      stopMismatch();
      transitions.clear();
      delivery.reset();
    },
  };
}
