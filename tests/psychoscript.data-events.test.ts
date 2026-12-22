import { describe, expect, it } from "vitest";
import type { DashboardEvent } from "../src/contracts/dashboard.js";
import {
  INVALIDATED_EVENT_TYPE,
  PLUGIN_UPDATED_EVENT_TYPE,
  QUOTA_NOTIFICATION_EVENT_TYPE,
  startDataEvents,
} from "../src/psychoscript/data/events.js";
import { createDataTokens, DATA_READ_TOPICS } from "../src/psychoscript/data/tokens.js";
import { createSignalHarness, serverEvent } from "./helpers/psychoscript-signals.js";

/**
 * The invalidation and notification channels of the Psychoscript window.
 *
 * Everything here is synchronous: the drain is the callback the pump handed to
 * its injected `defer`, so the test decides when the batch ends.
 */

describe("the data event pump", () => {
  it("bumps only the tokens one invalidated topic invalidates", () => {
    const tokens = createDataTokens();
    tokens.invalidate({ topic: "settings.changed", at: 1 });
    expect(tokens.count("usage")).toBe(1);
    expect(tokens.count("settings")).toBe(1);
    expect(tokens.count("quota")).toBe(0);
    expect(tokens.count("history")).toBe(0);
    expect(tokens.count("analytics")).toBe(0);
    expect(tokens.count("drilldown")).toBe(0);

    tokens.invalidate({ topic: "quota.changed", at: 2 });
    expect(tokens.count("quota")).toBe(1);
    expect(tokens.count("usage")).toBe(2);
    expect(tokens.count("history")).toBe(0);

    tokens.invalidate({ topic: "quota.changed", at: 3, scope: "usage-history" });
    expect(tokens.count("history")).toBe(1);

    tokens.invalidate({ topic: "sessions.changed", at: 4 });
    expect(tokens.count("analytics")).toBe(1);
    expect(tokens.count("drilldown")).toBe(1);
    // Activity never invalidates quota: both quota bumps above are the quota
    // events' own, and the history-scoped one also invalidates quota.
    expect(tokens.count("quota")).toBe(2);
  });

  it("moves every counter once per bumpAll", () => {
    const tokens = createDataTokens();
    tokens.bumpAll();
    for (const topic of DATA_READ_TOPICS) expect(tokens.count(topic)).toBe(1);
  });

  it("keeps a version string that changes with the counters it covers", () => {
    const tokens = createDataTokens();
    const before = tokens.version(["quota", "usage"]);
    tokens.invalidate({ topic: "quota.changed", at: 1 });
    expect(tokens.version(["quota", "usage"])).not.toBe(before);
    // The same set reads the same whatever order it was named in.
    expect(tokens.version(["usage", "quota"])).toBe(tokens.version(["quota", "usage"]));
    // A topic the version does not cover leaves it alone.
    const withoutSettings = tokens.version(["quota"]);
    tokens.invalidate({ topic: "settings.changed", at: 2 });
    expect(tokens.version(["quota"])).toBe(withoutSettings);
  });

  it("drains a burst of invalidations once, after the batch", () => {
    const harness = createSignalHarness<[ServerEvent]>();
    const tokens = createDataTokens();
    const scheduled: Array<() => void> = [];
    const drained: DashboardEvent[] = [];
    startDataEvents({
      source: { OnEvent: () => harness.signal, Connected: createSignalHarness<[boolean]>().signal },
      tokens,
      defer: (drain) => {
        scheduled.push(drain);
      },
      onInvalidated: (event) => {
        drained.push(event);
      },
    });

    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "settings.changed", at: 10 }));
    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "settings.changed", at: 11 }));
    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: 12 }));

    // Nothing moved yet: one drain is scheduled for the whole burst.
    expect(scheduled).toHaveLength(1);
    expect(tokens.count("usage")).toBe(0);

    scheduled.shift()?.();

    expect(drained).toEqual([
      { topic: "settings.changed", at: 11 },
      { topic: "quota.changed", at: 12 },
    ]);
    expect(tokens.count("settings")).toBe(1);
    // settings.changed and quota.changed both invalidate usage.
    expect(tokens.count("usage")).toBe(2);
    expect(tokens.count("quota")).toBe(1);

    // The next batch schedules its own drain.
    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "sessions.changed", at: 13 }));
    expect(scheduled).toHaveLength(1);
  });

  it("clears the pending set before it bumps, so a re-entrant event is its own batch", () => {
    const harness = createSignalHarness<[ServerEvent]>();
    const tokens = createDataTokens();
    const scheduled: Array<() => void> = [];
    startDataEvents({
      source: { OnEvent: () => harness.signal, Connected: createSignalHarness<[boolean]>().signal },
      tokens,
      defer: (drain) => {
        scheduled.push(drain);
      },
      onInvalidated: (event) => {
        // An invalidation listener that triggers another invalidation, as a
        // nested write would: it must not be swallowed by the batch in flight.
        if (event.topic === "quota.changed" && tokens.count("analytics") === 0) {
          harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "sessions.changed", at: 99 }));
        }
      },
    });

    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: 1 }));
    scheduled.shift()?.();
    expect(tokens.count("analytics")).toBe(0);
    expect(scheduled).toHaveLength(1);
    scheduled.shift()?.();
    expect(tokens.count("analytics")).toBe(1);
  });

  it("ignores a payload of another type, an unknown topic and a malformed payload", () => {
    const harness = createSignalHarness<[ServerEvent]>();
    const tokens = createDataTokens();
    startDataEvents({
      source: { OnEvent: () => harness.signal, Connected: createSignalHarness<[boolean]>().signal },
      tokens,
      defer: () => {
        throw new Error("nothing may be scheduled");
      },
    });

    harness.emit(
      serverEvent("rpc.opencode-quota-gui.dashboard.invalidated.extra", {
        topic: "quota.changed",
        at: 1,
      }),
    );
    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "sessions.deleted", at: 1 }));
    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: -1 }));
    harness.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: 1, scope: "everything" }),
    );
    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, null));

    for (const topic of DATA_READ_TOPICS) expect(tokens.count(topic)).toBe(0);
  });

  it("hands a cache observation on as it arrives, without moving a read token", () => {
    const harness = createSignalHarness<[ServerEvent]>();
    const tokens = createDataTokens();
    const scheduled: Array<() => void> = [];
    const observed: Array<{ type: string }> = [];
    startDataEvents({
      source: { OnEvent: () => harness.signal, Connected: createSignalHarness<[boolean]>().signal },
      tokens,
      defer: (drain) => {
        scheduled.push(drain);
      },
      onCacheObserver: (event) => {
        observed.push(event);
      },
    });

    // The `cache.observer` topic is not part of the dashboard event topics, so
    // the invalidation guard rejects it; the pump reads it with the RPC
    // contract's own guard instead of dropping the observation.
    harness.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, {
        topic: "cache.observer",
        at: 10,
        cacheObserverEvent: {
          type: "session.status",
          created: 10,
          data: { sessionID: "s1", state: "busy" },
        },
      }),
    );
    expect(observed).toHaveLength(1);
    expect(observed[0].type).toBe("session.status");

    // Never coalesced: a second observation in the same batch arrives too, so a
    // burst cannot hide the transitions between its members.
    harness.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, {
        topic: "cache.observer",
        at: 11,
        cacheObserverEvent: {
          type: "session.status",
          created: 11,
          data: { sessionID: "s1", state: "idle" },
        },
      }),
    );
    expect(observed).toHaveLength(2);

    // A payload without the shape this seam forwards is dropped, not guessed
    // at: no payload, no object, and no type to name the observation.
    harness.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "cache.observer", at: 12 }));
    harness.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, {
        topic: "cache.observer",
        at: 13,
        cacheObserverEvent: {},
      }),
    );
    harness.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, {
        topic: "cache.observer",
        at: 14,
        cacheObserverEvent: { type: "" },
      }),
    );
    expect(observed).toHaveLength(2);

    // No token stands for an observation, so it schedules no drain either.
    expect(scheduled).toHaveLength(0);
    for (const topic of DATA_READ_TOPICS) expect(tokens.count(topic)).toBe(0);
  });

  it("delivers a quota notification only when its payload is presentable", () => {
    const harness = createSignalHarness<[ServerEvent]>();
    const delivered: Array<{ id: string; kind: string }> = [];
    startDataEvents({
      source: {
        OnEvent: () => harness.signal,
        Connected: createSignalHarness<[boolean]>().signal,
      },
      tokens: createDataTokens(),
      onQuotaNotification: (payload) => {
        delivered.push(payload);
      },
    });

    harness.emit(
      serverEvent(QUOTA_NOTIFICATION_EVENT_TYPE, { id: "e1", kind: "low", title: "Low quota" }),
    );
    harness.emit(
      serverEvent(QUOTA_NOTIFICATION_EVENT_TYPE, { id: "e2", kind: "panic", title: "?" }),
    );
    harness.emit(serverEvent(QUOTA_NOTIFICATION_EVENT_TYPE, { kind: "low", title: "No id" }));
    harness.emit(
      serverEvent(QUOTA_NOTIFICATION_EVENT_TYPE, { id: "e3", kind: "reset", title: "" }),
    );
    harness.emit(serverEvent(QUOTA_NOTIFICATION_EVENT_TYPE, "not an object"));
    harness.emit(
      serverEvent(INVALIDATED_EVENT_TYPE, { id: "e4", kind: "low", title: "Wrong channel" }),
    );

    expect(delivered).toEqual([{ id: "e1", kind: "low", title: "Low quota" }]);
  });

  it("disconnects every signal and drops a pending drain", () => {
    const invalidated = createSignalHarness<[ServerEvent]>();
    const notifications = createSignalHarness<[ServerEvent]>();
    const pluginUpdated = createSignalHarness<[ServerEvent]>();
    const connected = createSignalHarness<[boolean]>();
    const tokens = createDataTokens();
    const scheduled: Array<() => void> = [];
    let edges = 0;

    const pump = startDataEvents({
      source: {
        OnEvent: (prefix) => {
          if (prefix === QUOTA_NOTIFICATION_EVENT_TYPE) return notifications.signal;
          if (prefix === PLUGIN_UPDATED_EVENT_TYPE) return pluginUpdated.signal;
          return invalidated.signal;
        },
        Connected: connected.signal,
      },
      tokens,
      defer: (drain) => {
        scheduled.push(drain);
      },
    });
    pump.onConnected(() => {
      edges += 1;
    });

    invalidated.emit(serverEvent(INVALIDATED_EVENT_TYPE, { topic: "quota.changed", at: 1 }));
    expect(invalidated.listeners()).toBe(1);
    expect(notifications.listeners()).toBe(1);
    expect(pluginUpdated.listeners()).toBe(1);
    expect(connected.listeners()).toBe(1);

    pump.dispose();

    expect(invalidated.listeners()).toBe(0);
    expect(notifications.listeners()).toBe(0);
    expect(pluginUpdated.listeners()).toBe(0);
    expect(connected.listeners()).toBe(0);

    // A drain that runs after disposal does not move a token.
    for (const drain of scheduled.splice(0)) drain();
    expect(tokens.count("quota")).toBe(0);

    connected.emit(true);
    expect(edges).toBe(0);
  });

  it("forwards every connection edge it is given", () => {
    const connected = createSignalHarness<[boolean]>();
    const seen: boolean[] = [];
    const pump = startDataEvents({
      source: {
        OnEvent: () => createSignalHarness<[ServerEvent]>().signal,
        Connected: connected.signal,
      },
      tokens: createDataTokens(),
      defer: () => undefined,
    });
    pump.onConnected((value) => {
      seen.push(value);
    });
    connected.emit(true);
    connected.emit(false);
    connected.emit(true);
    expect(seen).toEqual([true, false, true]);
  });

  it("reports a plugin reload by its exact event type, and no other", () => {
    const pluginUpdated = createSignalHarness<[ServerEvent]>();
    let calls = 0;
    const pump = startDataEvents({
      source: {
        OnEvent: (prefix) =>
          prefix === PLUGIN_UPDATED_EVENT_TYPE
            ? pluginUpdated.signal
            : createSignalHarness<[ServerEvent]>().signal,
        Connected: createSignalHarness<[boolean]>().signal,
      },
      tokens: createDataTokens(),
      defer: () => undefined,
    });
    pump.onPluginUpdated(() => {
      calls += 1;
    });

    // `OnEvent` matches by prefix, so a longer type under the same prefix is
    // not the server's plugin event and must not trigger a re-read.
    pluginUpdated.emit(serverEvent(`${PLUGIN_UPDATED_EVENT_TYPE}.extra`, {}));
    expect(calls).toBe(0);
    pluginUpdated.emit(serverEvent(PLUGIN_UPDATED_EVENT_TYPE, {}));
    expect(calls).toBe(1);

    // The release stops the listener with the rest.
    pump.dispose();
    pluginUpdated.emit(serverEvent(PLUGIN_UPDATED_EVENT_TYPE, {}));
    expect(calls).toBe(1);
  });
});
