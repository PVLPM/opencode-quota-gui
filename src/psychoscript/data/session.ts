/**
 * The session this window shows, the interest the observer holds in it, and the
 * focused-toast preference.
 *
 * Two things live here and nothing else. The first is which session the window
 * routes — the host's own record, read the way `lifecycle` reads it ("`Routed`
 * is the session this window shows", `api.md:151`). The second is the policy a
 * focused-window toast obeys, read through the layer's one read seam.
 *
 * What is *not* here is any comparison. 1.4.0's mismatch rule lived in the
 * runtime (`src/shared/cache-observer-runtime.ts`): it owns the selected
 * model, the observed route, the waiting → baselining → armed lifecycle and
 * the transition identity. A window that recomputed a verdict from its own
 * events could disagree with it — two answers to one question — so this module
 * only says which session the window shows and whether a toast is wanted, and
 * `notifications.ts` presents what the runtime reports.
 *
 * The routed session is watched for as long as it stays routed. The
 * notification rule needs live transitions for exactly that session, and the
 * window must keep raising them while every panel and page is closed; a panel
 * that opens later reuses the same interest instead of re-establishing a
 * baseline. A route change releases the old interest and takes the new one —
 * which is also what re-baselines the comparison for the session now shown — and
 * routing no session releases it without taking another, so a tab that merely
 * stays open is watched by nothing (`74e8fcfd:src/native/cache-composer-pill.tsx:421-435`).
 */
import type { SettingsSnapshot } from "../../contracts/dashboard.js";
import type { CacheObserverRuntime } from "../../shared/cache-observer-runtime.js";
import { modelChangeToastPolicy } from "../../shared/model-mismatch-notifications.js";
import type { NotificationSession } from "./notifications.js";
import type { DashboardReads } from "./rpc.js";

/**
 * The routed-session facts this module reads. The host's own record is wider;
 * naming only these keeps the reading off display text, cost and messages.
 */
export interface SessionRecord {
  readonly id: string;
  /** The key of the server that owns it: `local` for the app's own server. */
  readonly serverId: string;
}

/**
 * The part of the host's `Sessions` service this module reads.
 *
 * `Routed` is the whole answer: `Open` is not read behind it, because a tab the
 * user has open is not a session this window shows. The legacy rule read
 * `ctx.sessions.current()` alone (`74e8fcfd:src/native/gui.tsx:145-150`) and the
 * legacy pill released its interest the moment that answered nothing
 * (`74e8fcfd:src/native/cache-composer-pill.tsx:421-435`); a tab taken here would
 * keep the mismatch rule able to announce a session the window is not on. Both
 * signals re-read the route, and neither is read as an event about a model.
 */
export interface SessionSource {
  Routed(): SessionRecord | null;
  readonly Changed: Signal<[SessionRecord]>;
  readonly RoutedChanged: Signal<[SessionRecord | undefined]>;
}

/**
 * The focused-toast policy from the window's own settings read.
 *
 * The policy is unknown until an answer lands, and a window that has not read it
 * yet raises nothing: the preference may be off. The first answer decides.
 *
 * A first read that fails leaves the toast enabled, and that is a deliberate
 * parity choice rather than an oversight: the legacy
 * `createModelChangeToastSetting` starts with the preference on and only ever
 * replaces it with an answer, so a failed first read leaves the toast enabled
 * there too. A window that cannot read the preference then behaves the way the
 * plugin always has instead of silently muting the user's alerts. Every later
 * failure keeps the value it already has, which is the same rule.
 */
interface ModelChangeToastSetting {
  enabled(): boolean;
  /**
   * Reads the policy again; runs once at the start and on every trigger.
   *
   * It answers the read in flight so a caller — a test above all — can wait for
   * the policy it applied instead of guessing how many turns the queue took.
   */
  refresh(): Promise<void>;
  stop(): void;
}

function startModelChangeToastSetting(
  reads: Pick<DashboardReads, "read">,
): ModelChangeToastSetting {
  let enabled = false;
  let settled = false;
  let version = 0;
  let stopped = false;

  function apply(policy: boolean | undefined): void {
    if (policy !== undefined) enabled = policy;
    // The first answer decides, and a failed one leaves the declared default on:
    // the legacy rule's parity, kept on purpose.
    else if (!settled) enabled = true;
    settled = true;
  }

  function refresh(): Promise<void> {
    if (stopped) return Promise.resolve();
    const read = ++version;
    const settle = (policy: boolean | undefined): void => {
      if (stopped || read !== version) return;
      apply(policy);
    };
    try {
      return reads.read<SettingsSnapshot>("settings").then(
        (outcome) => {
          settle(outcome.ok === false ? undefined : modelChangeToastPolicy(outcome.data));
        },
        () => {
          settle(undefined);
        },
      );
    } catch {
      // A read that cannot even be started settles like a failed one: the first
      // answer decides, and the declared default (on) applies to it.
      settle(undefined);
      return Promise.resolve();
    }
  }

  void refresh();

  return {
    enabled: () => !stopped && enabled,
    refresh,
    stop() {
      if (stopped) return;
      stopped = true;
      version += 1;
    },
  };
}

export interface WindowSessionOptions {
  /** The host's sessions, when it exposes the service. */
  readonly sessions: SessionSource | undefined;
  readonly reads: Pick<DashboardReads, "read">;
  /** The observer that watches the routed session. */
  readonly observer: Pick<CacheObserverRuntime, "subscribe">;
}

export interface WindowSession {
  /** The routed session as the notification rule reads it, or nothing. */
  currentSession(): NotificationSession | undefined;
  /** Whether the toast policy allows a notice right now. */
  toastEnabled(): boolean;
  /** Re-reads the toast policy: the settings changed, or the window reconnected. */
  refreshSetting(): Promise<void>;
  dispose(): void;
}

export function createWindowSession(options: WindowSessionOptions): WindowSession {
  const setting = startModelChangeToastSetting(options.reads);
  const connections: Connection[] = [];
  let releaseInterest: (() => void) | undefined;
  let watched: string | undefined;
  let disposed = false;

  /** The routed session, or nothing while the window routes none. */
  function routed(): SessionRecord | undefined {
    const sessions = options.sessions;
    if (sessions === undefined) return undefined;
    try {
      const current = sessions.Routed();
      return current === undefined || current === null ? undefined : current;
    } catch {
      // A service the host withdrew answers nothing rather than a session.
      return undefined;
    }
  }

  /**
   * Keeps the observer's interest on exactly the routed session.
   *
   * A no-op listener is enough: the runtime notifies its consumers on a status
   * or identity change, and the mismatch rule listens to the transition seam
   * instead, so this interest exists to make the session watched at all.
   *
   * A route that leaves no session releases the interest instead of moving it to
   * some other tab, which is what 1.4.0's pill did when the selection became
   * undefined. Releasing drops the session's baseline with the interest, so
   * routing back to it re-establishes one and announces nothing about the time
   * in between — which is exactly the gap the comparison cannot see across.
   */
  function retarget(): void {
    if (disposed) return;
    const session = routed();
    if (session?.id === watched) return;
    releaseInterest?.();
    releaseInterest = undefined;
    watched = session?.id;
    if (watched === undefined) return;
    try {
      releaseInterest = options.observer.subscribe(watched, () => {});
    } catch {
      // A session the observer refuses leaves the next route change to retry.
      releaseInterest = undefined;
    }
  }

  const follow = (attach: () => Connection): void => {
    try {
      connections.push(attach());
    } catch {
      // A withdrawn signal leaves the route to the readings that do happen.
    }
  };

  const sessions = options.sessions;
  if (sessions !== undefined) {
    follow(() => sessions.RoutedChanged.Connect(() => retarget()));
    follow(() => sessions.Changed.Connect(() => retarget()));
  }
  retarget();

  return {
    currentSession() {
      if (disposed) return undefined;
      const session = routed();
      if (session === undefined) return undefined;
      // The rule notifies for the app's own server only, which the host's own
      // record marks `local`; the legacy flag said the same thing.
      return { id: session.id, builtin: session.serverId === "local" };
    },

    toastEnabled: () => !disposed && setting.enabled(),

    refreshSetting() {
      if (disposed) return Promise.resolve();
      return setting.refresh();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      setting.stop();
      releaseInterest?.();
      releaseInterest = undefined;
      watched = undefined;
      for (const connection of connections) {
        try {
          connection.Disconnect();
        } catch {
          // Disconnecting a dead connection is not an error.
        }
      }
      connections.length = 0;
    },
  };
}
