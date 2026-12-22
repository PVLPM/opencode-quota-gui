import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsSnapshot } from "../src/contracts/dashboard.js";
import {
  createWindowCacheObserver,
  type WindowCacheObserver,
} from "../src/psychoscript/data/cache-observer.js";
import {
  createNotificationLayer,
  type NotificationSession,
} from "../src/psychoscript/data/notifications.js";
import type { DashboardReads } from "../src/psychoscript/data/rpc.js";
import { createWindowSession } from "../src/psychoscript/data/session.js";
import type { ModelMismatchTransitionNotice } from "../src/shared/model-mismatch-notifications.js";

/**
 * The mismatch notices, end to end: runtime → layer → surface.
 *
 * The comparison, its generations and the transition identity are the 1.4.0
 * runtime's (`src/shared/cache-observer-runtime.ts`); the shared rule decides
 * the surface. What this file pins is the behavior the two produce together,
 * which is the behavior the removed window-side verdict used to guess at:
 *
 * - the first reading after the window opens is a **baseline** — establishing
 *   which model the session is on is not a change;
 * - a selected-model change while armed is one notice, not one per observation;
 * - an observation gap puts the session back to waiting, and the recovery
 *   re-establishes the baseline instead of reporting the hole as a change;
 * - routing another session re-baselines that session and forgets the old one,
 *   and routing none releases the interest rather than moving it to a tab the
 *   user left open.
 */

interface SessionRecord {
  readonly id: string;
  readonly serverId: string;
  readonly title?: string;
  readonly parentId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
  readonly busy?: boolean;
  readonly created?: number;
  readonly updated?: number;
}

/** `task.defer` as the VM declares it: one callback per scheduled task. */
function stubTask(): void {
  vi.stubGlobal("task", {
    defer(callback: () => void) {
      callback();
      return { cancel: () => undefined };
    },
  });
}

function settingsSnapshot(modelChangeToastEnabled: boolean): SettingsSnapshot {
  return {
    revision: "r1",
    pathLabel: "/workspace/quota-gui.json",
    values: { nativeQuotaNotifications: { modelChangeToastEnabled } },
    sources: {},
    writable: [],
    dashboard: { port: 0, url: "" },
    visibility: { hiddenCards: [], hiddenRows: [] },
  } as unknown as SettingsSnapshot;
}

/** A routed session's record, from a model selection. */
function record(sessionId: string, providerId: string, modelId: string): SessionRecord {
  return {
    id: sessionId,
    serverId: "local",
    title: sessionId,
    providerId,
    modelId,
    updated: 1_000,
  };
}

/**
 * The host's `Sessions`, with a route the test moves and tabs it holds open.
 *
 * `Open` is the tabs, not the route: a window on the home screen can have any
 * number of them, and none of them is a session the window shows.
 */
function createSessions(
  start: SessionRecord,
  records: () => SessionRecord[],
  openTabs: () => SessionRecord[],
) {
  const listeners = new Set<() => void>();
  const routeListeners = new Set<() => void>();
  let routed: SessionRecord | null = start;
  return {
    Get: vi.fn((sessionId: string) => records().find((it) => it.id === sessionId) ?? null),
    List: vi.fn(() => records()),
    Routed: () => routed,
    Open: () => openTabs(),
    Changed: {
      Connect(listener: () => void) {
        listeners.add(listener);
        return { Disconnect: () => listeners.delete(listener) } as never;
      },
    },
    RoutedChanged: {
      Connect(listener: () => void) {
        routeListeners.add(listener);
        return { Disconnect: () => routeListeners.delete(listener) } as never;
      },
    },
    routeTo(session: SessionRecord | null) {
      routed = session;
      for (const listener of [...routeListeners]) listener();
    },
  };
}

interface Rig {
  readonly observer: WindowCacheObserver;
  readonly notices: ModelMismatchTransitionNotice[];
  readonly toast: ReturnType<typeof vi.fn>;
  readonly attention: ReturnType<typeof vi.fn>;
  readonly sessions: ReturnType<typeof createSessions>;
  readonly reads: { read: ReturnType<typeof vi.fn> };
  /**
   * The session the window says it shows, as the notice rule reads it.
   *
   * Exposed so a case can ask the one question the rule asks without a
   * delivered transition: a fallback added behind `Routed()` would answer here.
   */
  currentSession(): NotificationSession | undefined;
  /** The sessions the observer holds interest in right now, in order taken. */
  watching(): string[];
  deliver(event: unknown): void;
  /** Waits until the session's baseline read has been applied and settled. */
  armed(sessionId: string, modelId: string): Promise<void>;
  gap(): void;
  recover(): void;
  dispose(): void;
}

function createRig(options: {
  readonly records: () => SessionRecord[];
  /** The tabs the host holds open; none unless a case opens one. */
  readonly open?: () => SessionRecord[];
  readonly policy: () => boolean | undefined;
  readonly focused: () => boolean;
}): Rig {
  stubTask();
  const sessions = createSessions(
    record("ses_one", "openai", "gpt-5"),
    options.records,
    options.open ?? (() => []),
  );
  const toast = vi.fn();
  const attention = vi.fn(async () => undefined);
  const reads = {
    read: vi.fn(async (method: string) => {
      if (method === "settings") {
        const policy = options.policy();
        return policy === undefined
          ? { ok: false, error: { kind: "unreachable", status: 0, message: "no settings" } }
          : { ok: true, data: settingsSnapshot(policy) };
      }
      // No history anywhere in these cases: an older server, or a session whose
      // request is only live. Both are "no history", which the runtime keeps
      // retryable.
      return { ok: false, error: { kind: "unreachable", status: 0, message: "no history" } };
    }),
  };
  const observer = createWindowCacheObserver({
    get: async () => ({ ok: true, status: 200, json: { data: [] }, text: "" }) as never,
    reads: reads as unknown as Pick<DashboardReads, "read">,
    sessions: sessions as never,
    system: { Now: () => 5_000 } as never,
  });
  /**
   * The interest the window takes, recorded as the runtime is asked for it.
   *
   * `subscribe` is the only way a session becomes observed at all, and the
   * release it hands back is the only way one stops being observed, so the
   * window's calls are recorded here before it is built: "the window watches
   * this session" and "it let go of that one" are then plain readings instead of
   * inferences from a delivery that happened to land.
   */
  const watching = new Set<string>();
  const subscribeInterest = observer.runtime.subscribe;
  observer.runtime.subscribe = (sessionId, listener) => {
    watching.add(sessionId);
    const release = subscribeInterest(sessionId, listener);
    return () => {
      watching.delete(sessionId);
      release();
    };
  };
  const session = createWindowSession({
    sessions: sessions as never,
    reads: reads as unknown as Pick<DashboardReads, "read">,
    observer: observer.runtime,
  });
  const notices: ModelMismatchTransitionNotice[] = [];
  observer.runtime.subscribeModelMismatchTransitions((transition) => {
    notices.push({
      id: transition.id,
      sessionId: transition.sessionId,
      current: transition.current,
    });
  });
  createNotificationLayer({
    host: { toast: { show: toast }, attention: { notify: attention } } as never,
    focused: options.focused,
    currentSession: () => session.currentSession(),
    modelChangeToastEnabled: () => session.toastEnabled(),
    source: observer.runtime,
  });

  return {
    observer,
    notices,
    toast,
    attention,
    sessions,
    reads,
    currentSession: () => session.currentSession(),
    watching: () => [...watching],
    deliver: (event) => observer.deliver(event as never),
    async armed(sessionId, modelId) {
      // The applied model is the read's own arrival signal: the baseline settles
      // on the same continuation, so a poll that saw the model has passed it.
      await vi.waitFor(() => expect(observer.runtime.metadata(sessionId)?.model?.id).toBe(modelId));
    },
    gap: () => observer.connectionChanged(false),
    recover: () => {
      observer.connectionChanged(true);
      observer.reconnected();
    },
    dispose: () => {
      session.dispose();
      observer.dispose();
    },
  };
}

/** The route the server observed for a session. */
function started(sessionId: string, at: number, providerID: string, id: string) {
  return {
    type: "session.step.started",
    created: at,
    data: {
      sessionID: sessionId,
      assistantMessageID: `msg_${at}`,
      model: { providerID, id },
      started: at,
    },
  };
}

/**
 * Its completion. The route a comparison reads is the retained invocation's,
 * so it takes a completed step: a started step alone proves no counters.
 */
function ended(sessionId: string, at: number, read = 30) {
  return {
    type: "session.step.ended",
    created: at + 100,
    data: {
      sessionID: sessionId,
      assistantMessageID: `msg_${at}`,
      tokens: { input: 10, cache: { read, write: 0 } },
    },
  };
}

/** A live model-selection change, as the relay forwards it. */
function selection(sessionId: string, at: number, providerID: string, id: string) {
  return {
    type: "session.metadata",
    created: at,
    data: { sessionID: sessionId, model: { providerID, id } },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the mismatch notices", () => {
  it("takes the first reading after the window opens as a baseline", async () => {
    const rig = createRig({
      // Newer than every field event below: the read's own arrival is the
      // baseline settling, and the activity stamp is what makes it observable.
      records: () => [{ ...record("ses_one", "openai", "gpt-5"), updated: 2_000 }],
      policy: () => true,
      focused: () => true,
    });

    // Everything delivered before the window has read the session is
    // pre-baseline: the route the server observed differs from the model, but
    // nothing has been established yet, so nothing is announced. The selection
    // that arrives while the read is in flight is part of that baseline — an
    // event that arrives after a read began wins over it, which is why the
    // baseline here is `gpt-5-mini` and not the record's `gpt-5`.
    rig.deliver(started("ses_one", 1_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_000));
    rig.deliver(selection("ses_one", 1_050, "openai", "gpt-5-mini"));
    expect(rig.notices).toEqual([]);
    expect(rig.toast).not.toHaveBeenCalled();

    // The read lands (its `updated` is what it contributes); the model stays the
    // one the newer field event carried, and the baseline is that.
    await vi.waitFor(() =>
      expect(rig.observer.runtime.metadata("ses_one")?.updatedAtMs).toBe(2_000),
    );
    expect(rig.sessions.Get).toHaveBeenCalledOnce();
    expect(rig.observer.runtime.metadata("ses_one")?.model?.id).toBe("gpt-5-mini");
    expect(rig.notices).toEqual([]);

    // Armed: the next change now is a change.
    rig.deliver(selection("ses_one", 1_200, "openai", "gpt-5-nano"));
    expect(rig.notices).toHaveLength(1);
    expect(rig.toast).toHaveBeenCalledTimes(1);

    rig.dispose();
  });

  it("announces one selected-model change once, while armed", async () => {
    const rig = createRig({
      records: () => [record("ses_one", "openai", "gpt-5")],
      policy: () => true,
      focused: () => true,
    });
    rig.deliver(started("ses_one", 1_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_000));
    await rig.armed("ses_one", "gpt-5");

    rig.deliver(selection("ses_one", 1_100, "openai", "gpt-5-mini"));
    // The same selection again is not another change, and neither is an older
    // event that carries a model the field already moved past.
    rig.deliver(selection("ses_one", 1_200, "openai", "gpt-5-mini"));
    rig.deliver(selection("ses_one", 1_150, "openai", "gpt-5"));
    expect(rig.notices).toHaveLength(1);
    expect(rig.toast).toHaveBeenCalledTimes(1);

    // A third model is a third change, not a re-announcement of the first.
    rig.deliver(selection("ses_one", 1_300, "openai", "gpt-5-nano"));
    expect(rig.notices).toHaveLength(2);
    expect(rig.toast).toHaveBeenCalledTimes(2);

    rig.dispose();
  });

  it("goes back to waiting on a gap and re-establishes the baseline on recovery", async () => {
    let current = record("ses_one", "openai", "gpt-5");
    const rig = createRig({
      records: () => [current],
      policy: () => true,
      focused: () => true,
    });
    rig.deliver(started("ses_one", 1_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_000));
    await rig.armed("ses_one", "gpt-5");

    // A drop: the window may have missed a selection, so nothing observed across
    // it can be reported as a change.
    rig.gap();
    rig.deliver(selection("ses_one", 1_100, "openai", "gpt-5-mini"));
    expect(rig.notices).toEqual([]);

    // The recovery re-reads the session, which is the new baseline; the change
    // that arrived while the window was blind is not announced retroactively.
    // The newer record is what the read answers with, so its arrival is the
    // signal that the baseline landed.
    current = { ...record("ses_one", "openai", "gpt-5"), updated: 2_000 };
    rig.recover();
    await vi.waitFor(() =>
      expect(rig.observer.runtime.metadata("ses_one")?.updatedAtMs).toBe(2_000),
    );
    expect(rig.sessions.Get).toHaveBeenCalledTimes(2);
    expect(rig.notices).toEqual([]);

    rig.deliver(selection("ses_one", 1_200, "openai", "gpt-5-nano"));
    expect(rig.notices).toHaveLength(1);
    expect(rig.toast).toHaveBeenCalledTimes(1);

    rig.dispose();
  });

  it("re-baselines when the window routes another session", async () => {
    const second = record("ses_two", "openai", "gpt-5");
    const rig = createRig({
      records: () => [record("ses_one", "openai", "gpt-5"), second],
      policy: () => true,
      focused: () => true,
    });
    await rig.armed("ses_one", "gpt-5");

    // The other session starts with its own baseline read.
    rig.sessions.routeTo(second);
    await rig.armed("ses_two", "gpt-5");

    // A change for the session no longer shown is not the window's.
    rig.deliver(started("ses_two", 2_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_two", 2_000));
    rig.deliver(selection("ses_one", 2_100, "openai", "gpt-5-mini"));
    expect(rig.notices).toEqual([]);

    // The session now shown is baselined and armed: its own change is announced.
    rig.deliver(selection("ses_two", 2_200, "openai", "gpt-5-mini"));
    expect(rig.notices).toHaveLength(1);
    expect(rig.notices[0]?.sessionId).toBe("ses_two");

    rig.dispose();
  });

  it("releases its interest when nothing is routed, and stays silent for the tab it left open", async () => {
    const one = record("ses_one", "openai", "gpt-5");
    const rig = createRig({
      records: () => [one],
      // The session is still an open tab after the window leaves it: the route
      // moved, the tab did not close.
      open: () => [one],
      policy: () => true,
      focused: () => true,
    });
    rig.deliver(started("ses_one", 1_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_000));
    await rig.armed("ses_one", "gpt-5");
    expect(rig.watching()).toEqual(["ses_one"]);

    // The window routes nothing — the home screen. 1.4.0's pill released its
    // observation here (`74e8fcfd:src/native/cache-composer-pill.tsx:421-435`)
    // and its rule answered `undefined` to the notice.
    rig.sessions.routeTo(null);
    expect(rig.watching()).toEqual([]);

    // Everything an announcement is made of arrives below, and none of it is
    // observed: no interest, no route, no comparison, no notice.
    rig.deliver(started("ses_one", 1_100, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_100));
    rig.deliver(selection("ses_one", 1_150, "openai", "gpt-5-mini"));
    expect(rig.notices).toEqual([]);
    expect(rig.toast).not.toHaveBeenCalled();
    expect(rig.attention).not.toHaveBeenCalled();

    rig.dispose();
  });

  it("takes no interest in an open tab that is not the routed session", async () => {
    const one = record("ses_one", "openai", "gpt-5");
    const two = record("ses_two", "openai", "gpt-5");
    const rig = createRig({
      records: () => [one, two],
      // A different session is the open tab while nothing is routed. `Open` is
      // not the route, so this one is not watched in place of the window's.
      open: () => [two],
      policy: () => true,
      focused: () => true,
    });
    await rig.armed("ses_one", "gpt-5");
    expect(rig.watching()).toEqual(["ses_one"]);

    rig.sessions.routeTo(null);
    expect(rig.watching()).toEqual([]);

    // An open tab that changes a model is no business of a window that shows
    // none: the rule has no current session to match the transition against.
    rig.deliver(started("ses_two", 2_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_two", 2_000));
    rig.deliver(selection("ses_two", 2_100, "openai", "gpt-5-mini"));
    expect(rig.notices).toEqual([]);
    expect(rig.toast).not.toHaveBeenCalled();
    expect(rig.attention).not.toHaveBeenCalled();

    rig.dispose();
  });

  it("takes the interest back when the window routes the session again", async () => {
    const one = record("ses_one", "openai", "gpt-5");
    const rig = createRig({
      records: () => [one],
      open: () => [one],
      policy: () => true,
      focused: () => true,
    });
    rig.deliver(started("ses_one", 1_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_000));
    await rig.armed("ses_one", "gpt-5");

    rig.sessions.routeTo(null);
    expect(rig.watching()).toEqual([]);

    // Back on the same session: a fresh interest, and with it a fresh baseline.
    // The time the window spent away is not a change it observed.
    rig.sessions.routeTo(one);
    expect(rig.watching()).toEqual(["ses_one"]);
    await rig.armed("ses_one", "gpt-5");
    rig.deliver(started("ses_one", 1_200, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_200));
    expect(rig.notices).toEqual([]);

    // Armed once more, so the rule behaves as it did before the route left: one
    // selected-model change is one notice, and no more.
    rig.deliver(selection("ses_one", 1_300, "openai", "gpt-5-mini"));
    expect(rig.notices).toHaveLength(1);
    expect(rig.notices[0]?.sessionId).toBe("ses_one");
    expect(rig.toast).toHaveBeenCalledTimes(1);

    rig.dispose();
  });

  it("keeps the toast off while the policy says so, and still uses the attention service", async () => {
    const rig = createRig({
      records: () => [record("ses_one", "openai", "gpt-5")],
      policy: () => false,
      focused: () => false,
    });
    rig.deliver(started("ses_one", 1_000, "anthropic", "claude-cache"));
    rig.deliver(ended("ses_one", 1_000));
    await rig.armed("ses_one", "gpt-5");

    rig.deliver(selection("ses_one", 1_100, "openai", "gpt-5-mini"));
    // The setting gates the focused toast only: a background window still hands
    // the notice to the host's permission-aware notification service.
    expect(rig.toast).not.toHaveBeenCalled();
    expect(rig.attention).toHaveBeenCalledTimes(1);

    rig.dispose();
  });

  it("shows the routed session only, with no open tab for a fallback", () => {
    // The host keeps the tab open while the window routes nothing; `Open` is
    // never the route (`74e8fcfd:src/native/gui.tsx:145-150`).
    const routed = record("ses_routed", "openai", "gpt-5");
    const openTab = { ...record("ses_open", "openai", "gpt-5"), serverId: "remote" };
    const rig = createRig({
      records: () => [routed, openTab],
      open: () => [openTab],
      policy: () => true,
      focused: () => true,
    });
    rig.sessions.routeTo(routed);

    // The routed session, on the app's own server (`src/psychoscript/data/session.ts:222-228`).
    expect(rig.currentSession()).toEqual({ id: "ses_routed", builtin: true });
    // A routed session on another server keeps its own server's notice out of
    // the app's built-in path.
    rig.sessions.routeTo(openTab);
    expect(rig.currentSession()).toEqual({ id: "ses_open", builtin: false });

    // Nothing routed: no session to show, though one tab is still open. A
    // fallback such as `Open()[0]` would answer `ses_open` here.
    rig.sessions.routeTo(null);
    expect(rig.currentSession()).toBeUndefined();
    expect(rig.watching()).toEqual([]);

    rig.dispose();
  });
});
