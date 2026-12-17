/**
 * The model-mismatch verdict, and the sources it reads.
 *
 * The rule is narrow: the model the routed session is set to differs from the
 * route of the last cache observation the server sent for that session. Two of
 * those facts are the server's — the route arrives inside a cache observation —
 * and one is the window's: which session it routes, and the model that session
 * is set to. This module joins exactly those, and infers nothing they do not
 * carry.
 *
 * The selection is the host's own session record, not a selection event, so a
 * switch is a re-evaluation rather than a stale verdict: the routing signal
 * re-runs the comparison, and a change to the routed session's record re-runs
 * it too, which is what dates a notice when the user picks another model
 * without sending a request.
 *
 * Only the newest route evidence is remembered, and only as one record. A table
 * of per-session routes would need a bound this layer has no source for, so a
 * switch to a session whose evidence was replaced compares nothing rather than
 * guessing at it.
 *
 * The window raises a notice only when the toast policy is on and a routed
 * session exists. The notification layer's transition memory then decides
 * whether that identity has already been presented.
 */
import type { DashboardRpcCacheObserverEvent } from "../../contracts/cache-observer.js";
import { encodeIdentityKey } from "../../contracts/collision-safe-key.js";
import type { SettingsSnapshot } from "../../contracts/dashboard.js";
import {
  type ModelMismatchTransitionNotice,
  modelChangeToastPolicy,
} from "../../shared/model-mismatch-notifications.js";
import type { CacheObservation } from "./events.js";
import type { NotificationSession } from "./notifications.js";
import type { DashboardReads } from "./rpc.js";

/** The verdict every notice reports. */
type MismatchStatus = "unknown" | "matched" | "mismatched";

/** One model identity: a provider, a model and the effort it runs with. */
interface ModelRef {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

/**
 * The routed-session facts the verdict reads. The host's own record is wider;
 * naming only these keeps the comparison off display text, cost and messages.
 */
export interface SessionRecord {
  readonly id: string;
  /** The key of the server that owns it: `local` for the app's own server. */
  readonly serverId: string;
  /** The provider of the model the session runs with, when the host reports it. */
  readonly providerId?: string;
  /** The model the session runs with, when the host reports it. */
  readonly modelId?: string;
  /** Its variant; `null | undefined` for the model's default. */
  readonly variant?: string;
}

/**
 * The part of the host's `Sessions` service the verdict reads.
 *
 * `Routed` is the session this window shows and falls back to the first open
 * tab, which is what the legacy rule did before a session was routed. Both
 * signals re-evaluate: a routing change and a change to the record itself.
 */
export interface SessionSource {
  Routed(): SessionRecord | null;
  Open(): SessionRecord[];
  readonly Changed: Signal<[SessionRecord]>;
  readonly RoutedChanged: Signal<[SessionRecord | undefined]>;
}

/** The route the server observed, and the observation that carried it. */
interface RouteEvidence {
  readonly sessionId: string;
  readonly route: ModelRef;
  /** The envelope's `at`, which dates the comparison. */
  readonly at: number;
}

/** One comparison of the routed session's selection with that route. */
interface Comparison {
  readonly sessionId: string;
  readonly status: MismatchStatus;
  /** Composite identity keys; one is absent when its side is unknown. */
  readonly selected: string | undefined;
  readonly route: string | undefined;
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

export interface SessionVerdictOptions {
  /** The host's sessions, when it exposes the service. */
  readonly sessions: SessionSource | undefined;
  readonly reads: Pick<DashboardReads, "read">;
  /** Where one detected mismatch transition goes. */
  readonly notifications: { modelMismatch(transition: ModelMismatchTransitionNotice): void };
}

export interface SessionVerdict {
  /** The routed session as the notification rule reads it, or nothing. */
  currentSession(): NotificationSession | undefined;
  /** Whether the toast policy allows a notice right now. */
  toastEnabled(): boolean;
  /** One live cache observation. */
  observe(observation: CacheObservation): void;
  /** Re-reads the toast policy: the settings changed, or the window reconnected. */
  refreshSetting(): Promise<void>;
  dispose(): void;
}

/**
 * The route a cache observation proves, when it carries one.
 *
 * A started step carries the model it dispatched, and a warming observation
 * carries the route it was inferred from; both are route evidence and neither is
 * the session's selection. Every other observation — status, metadata, ended
 * steps, identity changes — says nothing about a route and is not read as one.
 */
function observedRoute(
  event: DashboardRpcCacheObserverEvent,
): { readonly sessionId: string; readonly route: ModelRef } | undefined {
  if (event.type === "session.step.started") {
    return { sessionId: event.data.sessionID, route: identityOf(event.data.model) };
  }
  if (event.type === "session.cache.warming" && event.data.route !== undefined) {
    return { sessionId: event.data.sessionID, route: identityOf(event.data.route) };
  }
  return undefined;
}

/** The relayed model identity, under the verdict's own field names. */
function identityOf(model: {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}): ModelRef {
  return {
    providerId: model.providerID,
    modelId: model.id,
    ...(model.variant === undefined ? {} : { variant: model.variant }),
  };
}

/**
 * One side of the comparison, as the contract layer's collision-safe key.
 *
 * Length-prefixed parts are what keep a raw id containing a separator from
 * forging a pair, and `default` is OpenCode's spelling of "no variant" — its
 * resolver omits the variant — so a record that spells it out is compared as the
 * default model rather than as a different one. The relayed route is already
 * normalized that way by the server's projection; the host's record is read
 * under the same rule.
 */
function identityKey(
  providerId: string | undefined,
  modelId: string | undefined,
  variant: string | undefined,
): string | undefined {
  if (providerId === undefined || modelId === undefined) return undefined;
  return encodeIdentityKey([providerId, modelId, variant === "default" ? undefined : variant]);
}

/**
 * Compares one selection with one route.
 *
 * Either side missing leaves the verdict `unknown`: an absent model is not
 * evidence of a mismatch.
 */
function compare(session: SessionRecord, evidence: RouteEvidence | undefined): Comparison {
  const selected = identityKey(session.providerId, session.modelId, session.variant);
  const route =
    evidence === undefined
      ? undefined
      : identityKey(evidence.route.providerId, evidence.route.modelId, evidence.route.variant);
  const status: MismatchStatus =
    selected === undefined || route === undefined
      ? "unknown"
      : selected === route
        ? "matched"
        : "mismatched";
  return { sessionId: session.id, status, selected, route };
}

/**
 * Stable across windows, compact, and free of displayable session or model text:
 * the identity the legacy native rule derived from the session, the observation
 * the comparison rests on and the selected model.
 */
function transitionId(sessionId: string, atMs: number, selected: string | undefined): string {
  const input = `${sessionId}\0${atMs}\0${selected ?? ""}`;
  let hash = 2_166_136_261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `model-mismatch:${atMs.toString(36)}:${(hash >>> 0).toString(36)}`;
}

export function createSessionVerdict(options: SessionVerdictOptions): SessionVerdict {
  const setting = startModelChangeToastSetting(options.reads);
  const connections: Connection[] = [];
  let evidence: RouteEvidence | undefined;
  let last: Comparison | undefined;
  let disposed = false;

  /** The routed session, then a tab the user already has open. */
  function routed(): SessionRecord | undefined {
    const sessions = options.sessions;
    if (sessions === undefined) return undefined;
    try {
      const current = sessions.Routed();
      if (current !== undefined && current !== null) return current;
      return sessions.Open()[0];
    } catch {
      // A service the host withdrew answers nothing rather than a session.
      return undefined;
    }
  }

  function evaluate(): void {
    if (disposed) return;
    const session = routed();
    if (session === undefined) return;
    const held = evidence !== undefined && evidence.sessionId === session.id ? evidence : undefined;
    const comparison = compare(session, held);
    const changed =
      last === undefined ||
      last.sessionId !== comparison.sessionId ||
      last.status !== comparison.status ||
      last.selected !== comparison.selected ||
      last.route !== comparison.route;
    // The transition is remembered whether or not it is raised: enabling the
    // policy later must not resurrect a change the window already passed.
    last = comparison;
    if (comparison.status !== "mismatched" || held === undefined || !changed) return;
    if (!setting.enabled()) return;
    try {
      options.notifications.modelMismatch({
        id: transitionId(comparison.sessionId, held.at, comparison.selected),
        sessionId: comparison.sessionId,
        current: { status: "mismatched" },
      });
    } catch {
      // One host failure never breaks the observation stream.
    }
  }

  const follow = (attach: () => Connection): void => {
    try {
      connections.push(attach());
    } catch {
      // A withdrawn signal leaves the verdict to the observations that arrive.
    }
  };

  const sessions = options.sessions;
  if (sessions !== undefined) {
    follow(() => sessions.RoutedChanged.Connect(() => evaluate()));
    follow(() => sessions.Changed.Connect(() => evaluate()));
  }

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

    observe(observation) {
      if (disposed) return;
      const observed = observedRoute(observation.event);
      if (observed !== undefined) {
        evidence = { sessionId: observed.sessionId, route: observed.route, at: observation.at };
      }
      evaluate();
    },

    refreshSetting() {
      if (disposed) return Promise.resolve();
      return setting.refresh();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      setting.stop();
      for (const connection of connections) {
        try {
          connection.Disconnect();
        } catch {
          // Disconnecting a dead connection is not an error.
        }
      }
      connections.length = 0;
      evidence = undefined;
      last = undefined;
    },
  };
}
