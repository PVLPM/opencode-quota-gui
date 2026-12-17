/**
 * The model-mismatch verdict, driven by its three real sources.
 *
 * What these tests pin is the rule the old GUI raised on and the rewritten data
 * layer lost: the routed session's selected model against the route the server
 * observed, a notice only when the user asked for it and only once per
 * transition, and a re-evaluation when the window routes another session.
 *
 * Every source here is a stand-in the layer already takes — the host's
 * `Sessions` service, the settings read and the notification layer — so the
 * surface, the wording and the transition memory are the shared rule's, not a
 * restatement of it. Nothing waits on a tick or a timer: the settings read
 * answers the caller and the signals fire synchronously.
 */
import { describe, expect, it, vi } from "vitest";
import type { SettingsSnapshot } from "../src/contracts/dashboard.js";
import type { CacheObservation } from "../src/psychoscript/data/events.js";
import { createNotificationLayer } from "../src/psychoscript/data/notifications.js";
import type { DashboardReads } from "../src/psychoscript/data/rpc.js";
import {
  createSessionVerdict,
  type SessionRecord,
  type SessionSource,
  type SessionVerdict,
} from "../src/psychoscript/data/session.js";
import { createSignalHarness } from "./helpers/psychoscript-signals.js";

function settingsSnapshot(enabled: boolean | undefined): SettingsSnapshot {
  return {
    revision: "r1",
    pathLabel: "/workspace/quota-gui.json",
    values:
      enabled === undefined
        ? {}
        : { nativeQuotaNotifications: { modelChangeToastEnabled: enabled } },
    sources: {},
    writable: [],
    dashboard: { port: 0, url: "" },
    visibility: { hiddenCards: [], hiddenRows: [] },
  } as unknown as SettingsSnapshot;
}

/** One host session record, with only the fields the verdict reads. */
function session(
  id: string,
  providerId?: string,
  modelId?: string,
  overrides: Partial<SessionRecord> = {},
): SessionRecord {
  return { id, serverId: "local", providerId, modelId, ...overrides };
}

/** A started step: the model the server dispatched for that session. */
function started(sessionId: string, providerID: string, id: string, at: number): CacheObservation {
  return {
    type: "session.step.started",
    at,
    event: {
      type: "session.step.started",
      created: at,
      data: {
        sessionID: sessionId,
        assistantMessageID: `msg-${at}`,
        model: { providerID, id },
      },
    },
  };
}

/** A warming inference: the route the server observed, not the selection. */
function warming(sessionId: string, providerID: string, id: string, at: number): CacheObservation {
  return {
    type: "session.cache.warming",
    at,
    event: {
      type: "session.cache.warming",
      data: {
        sessionID: sessionId,
        dispatchMs: at,
        evidence: "warming-inferred",
        route: { providerID, id },
      },
    },
  };
}

/** An observation that carries no route at all. */
function idle(sessionId: string, at: number): CacheObservation {
  return {
    type: "session.status",
    at,
    event: { type: "session.status", created: at, data: { sessionID: sessionId, state: "idle" } },
  };
}

function createWindow(options: {
  readonly enabled?: boolean | undefined;
  readonly routed?: SessionRecord | null;
  readonly open?: readonly SessionRecord[];
  /**
   * The notification layer's own answer to the toast preference. It asks the
   * verdict by default, as the window wires them; a test passes `true` to take
   * that second check out of the way, so a toast it never sees can only be the
   * verdict's own gate holding the transition back.
   */
  readonly layerAllowsToast?: boolean;
}) {
  const changed = createSignalHarness<[SessionRecord]>();
  const routedChanged = createSignalHarness<[SessionRecord | undefined]>();
  let routed = options.routed ?? null;
  let open = [...(options.open ?? [])];
  let policy = options.enabled;

  const sessions: SessionSource = {
    Routed: () => routed,
    Open: () => open,
    Changed: changed.signal,
    RoutedChanged: routedChanged.signal,
  };
  const read = vi.fn(async () => ({ ok: true, data: settingsSnapshot(policy) }));
  const host = {
    toast: { show: vi.fn() },
    attention: { notify: vi.fn(async () => undefined) },
  };

  // The layer asks the verdict for its session and policy, and the verdict hands
  // its transitions back: one late binding, exactly as the window wires them.
  let verdict: SessionVerdict | undefined;
  const notifications = createNotificationLayer({
    host,
    focused: () => true,
    currentSession: () => verdict?.currentSession(),
    modelChangeToastEnabled:
      options.layerAllowsToast === true ? () => true : () => verdict?.toastEnabled() === true,
  });
  const decided = createSessionVerdict({
    sessions,
    reads: { read } as unknown as Pick<DashboardReads, "read">,
    notifications,
  });
  verdict = decided;

  return {
    verdict: decided,
    host,
    read,
    changed,
    routedChanged,
    /** The policy this window's settings read answers with. */
    policy(enabled: boolean | undefined) {
      policy = enabled;
    },
    /** Routes a session, mutating what `Routed`/`Open` answer. */
    route(next: SessionRecord | null, nextOpen: readonly SessionRecord[] = []) {
      routed = next;
      open = [...nextOpen];
    },
    /** Lets the policy read in flight land. */
    settle: () => decided.refreshSetting(),
  };
}

describe("the model-mismatch verdict", () => {
  it("raises one notice when the routed session's model differs from the observed route", async () => {
    const window = createWindow({ enabled: true, routed: session("s1", "openai", "gpt-5") });
    await window.settle();

    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));

    // A focused window takes the shared rule's toast, once, with its own wording.
    expect(window.host.toast.show).toHaveBeenCalledTimes(1);
    expect(window.host.attention.notify).not.toHaveBeenCalled();
  });

  it("treats a second observation of the same mismatch as the same transition", async () => {
    const window = createWindow({ enabled: true, routed: session("s1", "openai", "gpt-5") });
    await window.settle();

    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));
    // Another step on the same route: the pair of models did not change.
    window.verdict.observe(started("s1", "anthropic", "claude-cache", 20));

    expect(window.host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("raises nothing while the toast policy is off, and nothing it already passed when it turns on", async () => {
    // The layer's own preference check answers "yes" here, so a toast can only
    // appear if the verdict handed the transition on: the gate this test pins is
    // the verdict's, not the shared subscription's second reading of it.
    const window = createWindow({
      enabled: false,
      routed: session("s1", "openai", "gpt-5"),
      layerAllowsToast: true,
    });
    await window.settle();

    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));
    expect(window.host.toast.show).not.toHaveBeenCalled();

    window.policy(true);
    await window.settle();
    // Enabling the policy is not itself a transition.
    expect(window.host.toast.show).not.toHaveBeenCalled();

    // The next change is a new transition, and the policy allows it.
    window.verdict.observe(warming("s1", "anthropic", "claude-opus", 20));
    expect(window.host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("raises nothing at all while the policy has not been read yet", async () => {
    const window = createWindow({ enabled: true, routed: session("s1", "openai", "gpt-5") });

    // The read is in flight: an unknown preference is not a licence to notify.
    expect(window.verdict.toastEnabled()).toBe(false);
    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));
    expect(window.host.toast.show).not.toHaveBeenCalled();
  });

  it("raises nothing without a routed session, and compares the evidence it holds once one exists", async () => {
    const window = createWindow({ enabled: true });
    await window.settle();

    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));
    expect(window.verdict.currentSession()).toBeUndefined();
    expect(window.host.toast.show).not.toHaveBeenCalled();

    // Routing the session the observation named makes the comparison possible.
    const next = session("s1", "openai", "gpt-5");
    window.route(next);
    window.routedChanged.emit(next);
    expect(window.host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("falls back to the first open session when nothing is routed", async () => {
    const window = createWindow({
      enabled: true,
      open: [session("s1", "openai", "gpt-5")],
    });
    await window.settle();

    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));

    expect(window.verdict.currentSession()).toEqual({ id: "s1", builtin: true });
    expect(window.host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("compares nothing for an observation that carries no route", async () => {
    const window = createWindow({ enabled: true, routed: session("s1", "openai", "gpt-5") });
    await window.settle();

    window.verdict.observe(idle("s1", 10));
    expect(window.host.toast.show).not.toHaveBeenCalled();

    // The same observation after a route was observed keeps the known verdict.
    window.verdict.observe(started("s1", "openai", "gpt-5", 11));
    window.verdict.observe(idle("s1", 12));
    expect(window.host.toast.show).not.toHaveBeenCalled();
  });

  it("re-evaluates when the window routes another session and back", async () => {
    const window = createWindow({ enabled: true, routed: session("s1", "openai", "gpt-5") });
    await window.settle();

    // The routed session runs the model it is set to: nothing to report.
    window.verdict.observe(started("s1", "openai", "gpt-5", 10));
    expect(window.host.toast.show).not.toHaveBeenCalled();

    // Another session is routed and has no route evidence of its own.
    const other = session("s2", "openai", "gpt-5");
    window.route(other);
    window.routedChanged.emit(other);
    expect(window.host.toast.show).not.toHaveBeenCalled();

    // Back to the first: its selection changed while the window was elsewhere,
    // so the verdict is the switch's, not the old observation's.
    const changedSelection = session("s1", "anthropic", "claude-opus");
    window.route(changedSelection);
    window.routedChanged.emit(changedSelection);
    expect(window.host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("re-evaluates when the routed session's own record changes", async () => {
    const window = createWindow({ enabled: true, routed: session("s1", "openai", "gpt-5") });
    await window.settle();

    window.verdict.observe(started("s1", "openai", "gpt-5", 10));
    expect(window.host.toast.show).not.toHaveBeenCalled();

    // Picking another model changes the record, not the observation.
    const reselected = session("s1", "anthropic", "claude-opus");
    window.route(reselected);
    window.changed.emit(reselected);
    expect(window.host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("leaves a session on another server to the host's own rule", async () => {
    const window = createWindow({
      enabled: true,
      routed: session("s1", "openai", "gpt-5", { serverId: "remote" }),
    });
    await window.settle();

    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));

    // The verdict is a mismatch, but the shared rule notifies for the app's own
    // server only, which is what the host's `serverId` marks as `local`.
    expect(window.verdict.currentSession()).toEqual({ id: "s1", builtin: false });
    expect(window.host.toast.show).not.toHaveBeenCalled();
    expect(window.host.attention.notify).not.toHaveBeenCalled();
  });

  it("reads an explicit default variant as the model's default, and a real effort as another model", async () => {
    const explicitDefault = createWindow({
      enabled: true,
      routed: session("s1", "openai", "gpt-5", { variant: "default" }),
    });
    await explicitDefault.settle();
    explicitDefault.verdict.observe(started("s1", "openai", "gpt-5", 10));
    expect(explicitDefault.host.toast.show).not.toHaveBeenCalled();

    // The effort the session runs with is part of the identity, so a route that
    // dispatched without one is a different model.
    const effort = createWindow({
      enabled: true,
      routed: session("s1", "openai", "gpt-5", { variant: "high" }),
    });
    await effort.settle();
    effort.verdict.observe(started("s1", "openai", "gpt-5", 10));
    expect(effort.host.toast.show).toHaveBeenCalledTimes(1);
  });

  it("ends its signals and its policy read on dispose", async () => {
    const window = createWindow({ enabled: true, routed: session("s1", "openai", "gpt-5") });
    await window.settle();
    const reads = window.read.mock.calls.length;

    window.verdict.dispose();

    expect(window.changed.listeners()).toBe(0);
    expect(window.routedChanged.listeners()).toBe(0);
    expect(window.verdict.toastEnabled()).toBe(false);
    expect(window.verdict.currentSession()).toBeUndefined();

    window.verdict.observe(started("s1", "anthropic", "claude-cache", 10));
    expect(window.host.toast.show).not.toHaveBeenCalled();

    // Disposing twice is not an error, and nothing reads on afterwards.
    window.verdict.dispose();
    await window.verdict.refreshSetting();
    expect(window.read.mock.calls.length).toBe(reads);
  });
});
