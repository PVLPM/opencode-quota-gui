/**
 * The window's notification layer.
 *
 * The rules are the shared ones in `src/shared`, not restated here: one
 * presentation per event id (a bounded 128-entry memory), a toast in a focused
 * window and the host's system notification otherwise, and the wording the
 * server wrote. What changes is the source: the Psychoscript window has no event
 * stream to iterate, so the pump hands each event to this layer instead.
 *
 * Two channels arrive here:
 * - quota notifications, which the server composes and sends as safe payloads;
 * - model-mismatch transitions, which the cache-observer runtime raises itself.
 *   That runtime owns the comparison, its waiting → baselining → armed
 *   lifecycle and the transition identity (1.4.0 semantics), so this layer only
 *   narrows each transition to the fields a notice reads and presents it.
 *
 * The two channels answer a reconnect differently, and that is deliberate.
 * Quota ids are forgotten: RPC events are live-only, a server that resends an
 * identity after reconnecting should be presented again, and a lost id costs one
 * duplicate. Mismatch transitions are kept: the runtime does not re-raise a
 * transition it already raised, so forgetting one could not produce a notice —
 * it could only re-present the same identity if the same comparison happened to
 * recur, which the runtime's own generations already prevent.
 */

import type { CacheObserverRuntime } from "../../shared/cache-observer-runtime.js";
import {
  type ModelMismatchNotificationSource,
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
  /**
   * The runtime whose live transitions are presented. Its transition carries
   * more than a notice reads (the two comparisons and the time), so the layer
   * narrows it rather than the shared rule learning the runtime's shape.
   */
  readonly source: Pick<CacheObserverRuntime, "subscribeModelMismatchTransitions">;
}

export interface NotificationLayer {
  /** Presents one quota notification unless this window already showed its id. */
  quota(payload: QuotaNotificationPayload): void;
  /** Forgets every delivered quota id; mismatch identities are kept. */
  reset(): void;
  stop(): void;
}

export function createNotificationLayer(options: NotificationLayerOptions): NotificationLayer {
  const focused = options.focused ?? (() => false);
  const currentSession = options.currentSession ?? (() => undefined);
  const delivery = createQuotaNotificationDelivery({ host: options.host, focused });

  // The shared rule takes a source of notices; the runtime raises wider
  // transitions, so the two are joined here, once.
  const source: ModelMismatchNotificationSource = {
    subscribeModelMismatchTransitions(listener) {
      return options.source.subscribeModelMismatchTransitions((transition) => {
        listener({
          id: transition.id,
          sessionId: transition.sessionId,
          current: { status: transition.current.status },
        });
      });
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

  const stopMismatch = startMismatch();
  let stopped = false;

  return {
    quota(payload) {
      if (stopped) return;
      delivery.deliver(payload);
    },

    reset() {
      if (stopped) return;
      delivery.reset();
    },

    stop() {
      if (stopped) return;
      stopped = true;
      stopMismatch();
      delivery.reset();
    },
  };
}
