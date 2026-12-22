/**
 * Quota notification presentation.
 *
 * One event, one surface: a focused window gets a toast, an unfocused one gets
 * a system notification. The presenter never falls back to a toast when the
 * host suppresses the notification, so a user who turned notifications off is
 * not notified through another channel, and it passes no duration, sound,
 * persistent flag, actions or session: those stay with the host's settings and
 * the app's own defaults.
 *
 * The caller owns the payload's wording and its stable event id. That id is
 * forwarded unchanged to the host's notification, which uses it to show one
 * notification at most once across the app's windows.
 */

export type QuotaNotificationKind = "low" | "exhausted" | "reset" | "provider-error";

/** The event the quota layer hands to the presenter. */
export interface QuotaNotificationPayload {
  /** Stable event id; forwarded unchanged to the host notification. */
  readonly id: string;
  readonly kind: QuotaNotificationKind;
  readonly title: string;
  readonly description?: string;
}

const QUOTA_NOTIFICATION_KINDS = [
  "low",
  "exhausted",
  "reset",
  "provider-error",
] as const satisfies readonly QuotaNotificationKind[];

/**
 * Reads one quota notification payload off a transport.
 *
 * It answers "is this the shape the presenter accepts?" and nothing more: the
 * server's own RPC schema bounds and sanitizes the strings it sends, so a
 * window only has to reject a payload it cannot present — an unknown kind or a
 * missing id — instead of restating the wire limits. A rejected payload is
 * dropped rather than presented with a guessed kind.
 */
export function readQuotaNotificationPayload(value: unknown): QuotaNotificationPayload | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record: Record<string, unknown> = value as Record<string, unknown>;
  const { id, title, description } = record;
  if (typeof id !== "string" || id.length === 0) return undefined;
  if (typeof title !== "string" || title.length === 0) return undefined;
  if (description !== undefined && typeof description !== "string") return undefined;
  const kind = QUOTA_NOTIFICATION_KINDS.find((candidate) => candidate === record.kind);
  if (kind === undefined) return undefined;
  if (typeof description !== "string") return { id, kind, title };
  return { id, kind, title, description };
}

/**
 * The only two host methods a notification needs, in the shapes the dropped GUI
 * contract supplied as `ctx.toast` and `ctx.attention`. Contract 1.21 has
 * neither member: the Psychoscript adapter binds them through `Toast.Show` and
 * the `Notifications` service, whose `Notify` returns nothing.
 */
export interface NotificationHost {
  readonly toast: {
    show(options: {
      readonly title: string;
      readonly description?: string;
      readonly variant: "default" | "success" | "error";
    }): unknown;
  };
  readonly attention: {
    notify(options: {
      readonly id: string;
      readonly title: string;
      readonly message?: string;
      readonly variant: "default" | "error";
    }): Promise<unknown>;
  };
}

/** Which surface received the event. */
export type QuotaNotificationDelivery = "toast" | "notification";

function toastVariant(kind: QuotaNotificationKind): "default" | "success" | "error" {
  switch (kind) {
    case "reset":
      return "success";
    case "low":
      return "default";
    case "exhausted":
    case "provider-error":
      return "error";
  }
}

function notificationVariant(kind: QuotaNotificationKind): "default" | "error" {
  return kind === "provider-error" ? "error" : "default";
}

/**
 * Presents one quota notification on the surface that fits the focus state.
 *
 * `host.attention.notify` is intentionally not awaited: it waits for the app
 * interface before it can send, and a suppressed notification (`notification:
 * false`) is not replaced by a toast. Its rejection is swallowed rather than
 * left unhandled, so a host that fails to send cannot surface as an unhandled
 * rejection in the window that asked for it.
 */
export function presentQuotaNotification(
  payload: QuotaNotificationPayload,
  host: NotificationHost,
  focused: () => boolean,
): QuotaNotificationDelivery {
  if (focused()) {
    host.toast.show({
      title: payload.title,
      description: payload.description,
      variant: toastVariant(payload.kind),
    });
    return "toast";
  }

  void host.attention
    .notify({
      id: payload.id,
      title: payload.title,
      message: payload.description,
      variant: notificationVariant(payload.kind),
    })
    .catch(() => undefined);
  return "notification";
}
