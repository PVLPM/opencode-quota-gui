import { describe, expect, it, vi } from "vitest";
import { createNotificationLayer } from "../src/psychoscript/data/notifications.js";
import type { CacheObserverRuntime } from "../src/shared/cache-observer-runtime.js";
import type { QuotaNotificationPayload } from "../src/shared/quota-notification-presenter.js";

/**
 * The window's notification rules, driven by events instead of a stream.
 *
 * The dedupe bound, the surface choice and the wording are the shared rules'
 * (128 remembered ids, a toast in a focused window, the host's notification
 * otherwise); what these tests pin is that the event transport drives them
 * exactly once per identity, and how the two channels answer a reconnect.
 */

/**
 * The runtime's transition seam, with a hand-driven emitter.
 *
 * The layer subscribes to the cache-observer runtime in production; here the
 * transitions are pushed, because what is under test is the presentation rule,
 * not the comparison that decides a transition.
 */
function createTransitionSource() {
  const listeners = new Set<(transition: never) => void>();
  return {
    source: {
      subscribeModelMismatchTransitions(listener: (transition: never) => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as Pick<CacheObserverRuntime, "subscribeModelMismatchTransitions">,
    emit(transition: { id: string; sessionId: string; status: string }) {
      for (const listener of [...listeners]) {
        listener({
          id: transition.id,
          sessionId: transition.sessionId,
          atMs: 0,
          previous: { status: "matched" },
          current: { status: transition.status },
        } as never);
      }
    },
  };
}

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

function mismatch(id: string, sessionId = "s1") {
  return { id, sessionId, status: "mismatched" };
}

describe("the notification layer", () => {
  it("presents one event id once, on the surface the focus state chooses", () => {
    const host = createHost();
    const focused = createNotificationLayer({
      host,
      focused: () => true,
      source: createTransitionSource().source,
    });

    focused.quota(payload("e1", "exhausted"));
    focused.quota(payload("e1", "exhausted"));

    expect(host.toast.show).toHaveBeenCalledTimes(1);
    expect(host.toast.show).toHaveBeenCalledWith({
      title: "Quota e1",
      description: "Remaining 4%",
      variant: "error",
    });
    expect(host.attention.notify).not.toHaveBeenCalled();

    const background = createNotificationLayer({
      host,
      focused: () => false,
      source: createTransitionSource().source,
    });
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
    const layer = createNotificationLayer({
      host,
      focused: () => true,
      source: createTransitionSource().source,
    });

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
    const layer = createNotificationLayer({
      host,
      focused: () => true,
      source: createTransitionSource().source,
    });

    layer.quota(payload("e1"));
    layer.quota(payload("e1"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);

    layer.reset();
    layer.quota(payload("e1"));
    expect(host.toast.show).toHaveBeenCalledTimes(2);
  });

  it("presents a live mismatch transition once for the session the window shows", () => {
    const host = createHost();
    const push = createTransitionSource();
    // The layer is its subscription: creating it is what listens.
    createNotificationLayer({
      host,
      focused: () => true,
      currentSession: () => ({ id: "s1", builtin: true }),
      source: push.source,
    });

    push.emit(mismatch("t1"));
    push.emit(mismatch("t1"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);
    expect(host.toast.show).toHaveBeenCalledWith({
      title: "Selected model changed",
      description:
        "The selected model differs from the route of the last cache observation. The existing estimate is preserved until new cache activity is observed.",
      variant: "default",
    });

    // Another session's transition, and a matched one, are not this window's.
    push.emit(mismatch("t2", "s2"));
    push.emit({ id: "t3", sessionId: "s1", status: "matched" });
    expect(host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("keeps mismatch identities across a reset, unlike quota ids", () => {
    const host = createHost();
    const push = createTransitionSource();
    const layer = createNotificationLayer({
      host,
      focused: () => true,
      currentSession: () => ({ id: "s1", builtin: true }),
      source: push.source,
    });

    push.emit(mismatch("t1"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);

    // A reconnect forgets quota ids and keeps mismatch identities: the runtime
    // does not re-raise a transition it already raised, so forgetting one could
    // only duplicate a notice, never restore a missing one.
    layer.reset();
    push.emit(mismatch("t1"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);

    // A new identity after the reset is presented.
    push.emit(mismatch("t2"));
    expect(host.toast.show).toHaveBeenCalledTimes(2);
  });

  it("gates a focused-window mismatch toast on the setting, and delivers nothing when stopped", () => {
    const host = createHost();
    const push = createTransitionSource();
    let toastsEnabled = false;
    const layer = createNotificationLayer({
      host,
      focused: () => true,
      currentSession: () => ({ id: "s1", builtin: true }),
      modelChangeToastEnabled: () => toastsEnabled,
      source: push.source,
    });

    push.emit(mismatch("t1"));
    expect(host.toast.show).not.toHaveBeenCalled();
    // The setting gates the toast alone: a focused window is not a reason to
    // suppress the host's own notification when the preference is off... unless
    // the window is in front, which is the surface choice the rule makes.
    expect(host.attention.notify).not.toHaveBeenCalled();

    toastsEnabled = true;
    push.emit(mismatch("t2"));
    expect(host.toast.show).toHaveBeenCalledTimes(1);

    layer.stop();
    push.emit(mismatch("t3"));
    layer.quota(payload("e1"));
    layer.reset();
    expect(host.toast.show).toHaveBeenCalledTimes(1);
    expect(host.attention.notify).not.toHaveBeenCalled();
  });

  it("presents a background mismatch through the host notification whatever the setting says", () => {
    const host = createHost();
    const push = createTransitionSource();
    createNotificationLayer({
      host,
      focused: () => false,
      currentSession: () => ({ id: "s1", builtin: true }),
      // Off: only the focused toast reads this, so the attention service still
      // gets the notice.
      modelChangeToastEnabled: () => false,
      source: push.source,
    });

    push.emit(mismatch("t1"));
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
