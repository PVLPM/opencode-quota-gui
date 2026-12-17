/**
 * The quota notification delivery rule, shared by every transport.
 *
 * One event, one surface: the first sight of an id is presented once and
 * remembered; a repeat is dropped. Which surface it lands on, and the wording
 * it carries, stay in `quota-notification-presenter.ts`; this module only owns
 * the "already delivered" decision and the per-payload failure boundary.
 *
 * It is deliberately transport-free: the native window streams events from the
 * host's RPC client, and the Psychoscript window receives them from
 * `Server.OnEvent`, so both drive this rule instead of restating it.
 */
import { createNotificationIdGate, type NotificationIdGate } from "./notification-id-gate.js";
import {
  type NotificationHost,
  presentQuotaNotification,
  type QuotaNotificationPayload,
} from "./quota-notification-presenter.js";

export interface QuotaNotificationDeliveryOptions {
  readonly host: NotificationHost;
  /** Evaluated for each payload, not captured once: focus can change between them. */
  readonly focused: () => boolean;
  /** Runs once per accepted payload, before it is presented. */
  readonly onDelivered?: () => void;
  /** Test seam; production uses the shared bound. */
  readonly gate?: NotificationIdGate;
}

export interface QuotaNotificationDelivery {
  /** Presents `payload` unless this window already showed its id. */
  deliver(payload: QuotaNotificationPayload): boolean;
  /** Forgets every delivered id: a new connection may resend the same identity. */
  reset(): void;
}

export function createQuotaNotificationDelivery(
  options: QuotaNotificationDeliveryOptions,
): QuotaNotificationDelivery {
  const delivered = options.gate ?? createNotificationIdGate();

  return {
    deliver(payload) {
      if (!delivered.accept(payload.id)) return false;
      try {
        options.onDelivered?.();
      } catch {
        // Delivery bookkeeping never blocks the surface.
      }
      try {
        presentQuotaNotification(payload, options.host, options.focused);
      } catch {
        // One host presentation failure never ends the caller's subscription.
      }
      return true;
    },

    reset() {
      delivered.reset();
    },
  };
}
