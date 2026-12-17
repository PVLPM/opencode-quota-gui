import { describe, expect, it, vi } from "vitest";
import { createNotificationLayer } from "../src/psychoscript/data/notifications.js";
import type { ModelMismatchTransitionNotice } from "../src/shared/model-mismatch-notifications.js";
import type { QuotaNotificationPayload } from "../src/shared/quota-notification-presenter.js";

/**
 * The window's notification rules, driven by events instead of a stream.
 *
 * The dedupe bound, the surface choice and the wording are the shared rules'
 * (128 remembered ids, a toast in a focused window, the host's notification
 * otherwise); what these tests pin is that the event transport drives them
 * exactly once per identity, and that a reconnect's reset forgets them.
 */

function createHost() {
  return {
    toast: { show: vi.fn() },
    attention: { notify: vi.fn(async () => undefined) },
  };
}

function payload(
  id: string,
  kind: QuotaNotificationPayload["kind"] = "low",
): QuotaNotificationPayload {
  return { id, kind, title: `Quota ${id}`, description: "Remaining 4%" };
}

function mismatch(id: string, sessionId = "s1"): ModelMismatchTransitionNotice {
  return { id, sessionId, current: { status: "mismatched" } };
}

describe("the notification layer", () => {
  it("presents one event id once, on the surface the focus state chooses", () => {
    const host = createHost();
    const focused = createNotificationLayer({ host, focused: () => true });

    focused.quota(payload("e1", "exhausted"));
    focused.quota(payload("e1", "exhausted"));

    expect(host.toast.show).toHaveBeenCalledTimes(1);
    expect(host.toast.show).toHaveBeenCalledWith({
      title: "Quota e1",
      description: "Remaining 4%",
      variant: "error",
    });
    expect(host.attention.notify).not.toHaveBeenCalled();

    const background = createNotificationLayer({ host, focused: () => false });
    background.quota(payload("e2"));
    expect(host.attention.notify).toHaveBeenCalledTimes(1);
    expect(host.attention.notify).toHaveBeenCalledWith({
      id: "e2",
      title: "Quota e2",
      message: "Remaining 4%",
      variant: "default",
    });
    expect(host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("keeps the shared 128-entry memory, so the oldest id is presented again", () => {
    const host = createHost();
    const layer = createNotificationLayer({ host, focused: () => true });

    for (let index = 1; index <= 128; index += 1) layer.quota(payload(`e${index}`));
    expect(host.toast.show).toHaveBeenCalledTimes(128);

    // Still remembered: a repeat is not presented twice.
    layer.quota(payload("e1"));
    expect(host.toast.show).toHaveBeenCalledTimes(128);

    // The 129th id evicts the first, so the first is presentable again.
    layer.quota(payload("e129"));
    expect(host.toast.show).toHaveBeenCalledTimes(129);
    layer.quota(payload("e1"));
    expect(host.toast.show).toHaveBeenCalledTimes(130);

    // A neighbour that was never evicted still is remembered.
    layer.quota(payload("e3"));
    expect(host.toast.show).toHaveBeenCalledTimes(130);
  });

  it("forgets delivered ids on a reset, so a reconnecting server is presented again", () => {
    const host = createHost();
    const layer = createNotificationLayer({ host, focused: () => true });

    layer.quota(payload("e1"));
    layer.quota(payload("e1"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);

    layer.reset();
    layer.quota(payload("e1"));
    expect(host.toast.show).toHaveBeenCalledTimes(2);
  });

  it("delivers a live mismatch transition once for the session the window shows", () => {
    const host = createHost();
    const layer = createNotificationLayer({
      host,
      focused: () => true,
      currentSession: () => ({ id: "s1", builtin: true }),
    });

    layer.modelMismatch(mismatch("t1"));
    layer.modelMismatch(mismatch("t1"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);
    expect(host.toast.show).toHaveBeenCalledWith({
      title: "Selected model changed",
      description:
        "The selected model differs from the route of the last cache observation. The existing estimate is preserved until new cache activity is observed.",
      variant: "default",
    });

    // Another session's transition, and a matched one, are not this window's.
    layer.modelMismatch(mismatch("t2", "s2"));
    layer.modelMismatch({ id: "t3", sessionId: "s1", current: { status: "matched" } });
    expect(host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("forgets delivered transitions on a reset and on a rebuild", () => {
    const host = createHost();
    const layer = createNotificationLayer({
      host,
      focused: () => true,
      currentSession: () => ({ id: "s1", builtin: true }),
    });

    layer.modelMismatch(mismatch("t1"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);

    layer.reset();
    layer.modelMismatch(mismatch("t1"));
    expect(host.toast.show).toHaveBeenCalledTimes(2);

    layer.reset();
    layer.modelMismatch(mismatch("t1"));
    expect(host.toast.show).toHaveBeenCalledTimes(3);
  });

  it("gates a focused-window mismatch toast on the setting, and delivers nothing when stopped", () => {
    const host = createHost();
    let toastsEnabled = false;
    const layer = createNotificationLayer({
      host,
      focused: () => true,
      currentSession: () => ({ id: "s1", builtin: true }),
      modelChangeToastEnabled: () => toastsEnabled,
    });

    layer.modelMismatch(mismatch("t1"));
    expect(host.toast.show).not.toHaveBeenCalled();

    toastsEnabled = true;
    layer.modelMismatch(mismatch("t2"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);

    layer.stop();
    layer.modelMismatch(mismatch("t3"));
    layer.quota(payload("e1"));
    layer.reset();
    expect(host.toast.show).toHaveBeenCalledTimes(1);
    expect(host.attention.notify).not.toHaveBeenCalled();
  });

  it("presents a background mismatch through the host notification only", () => {
    const host = createHost();
    const layer = createNotificationLayer({
      host,
      focused: () => false,
      currentSession: () => ({ id: "s1", builtin: true }),
    });

    layer.modelMismatch(mismatch("t1"));
    expect(host.toast.show).not.toHaveBeenCalled();
    expect(host.attention.notify).toHaveBeenCalledWith({
      id: "t1",
      title: "Selected model changed",
      message:
        "The selected model differs from the route of the last cache observation. The existing estimate is preserved until new cache activity is observed.",
      variant: "default",
    });
  });
});
