/**
 * The embedded dashboard's life in the window half.
 *
 * The panel draws the 1.4.0 dashboard inside a `ui.embed` node
 * (`opencode.d.ts:11310-11386`), which needs an embed id before it can draw
 * anything, and the id only exists after `Embeds.CreateAsync`
 * (`opencode.d.ts:13504-13505`) resolves. So this host owns that one
 * asynchronous step: the panel asks for `id()` on every frame, the first call
 * starts the attempt, and the resolution asks the window for one more frame —
 * the node is drawn by the frame that has an id.
 *
 * It is a small state machine rather than one attempt, because every way the
 * page can be lost is recoverable: a plugin reload makes the RPC answer
 * `rpc.unavailable` for a while, the host can close the embed, and the engine
 * may not be there yet. `idle → loading → ready`, `loading → waiting → loading`,
 * `waiting → failed(reason)` and `ready → waiting` on a close. A failure with no
 * signal waits 1, 2, 4, 8 and 15 seconds; a signal (`plugin.updated`, a recovery),
 * Retry, and the first answer the page accepted reset that budget. A generation
 * counter drops the answer of an attempt that was replaced, so a late create is
 * closed rather than shown.
 *
 * The page it creates is a complete document read from this package's own
 * build output through the plugin's RPC (`./document.ts`), so the embed loads
 * with no network, no origin and no dashboard server — which is what makes it
 * work on a remote OpenCode server too, where the loopback dashboard does not
 * exist on this machine. Everything the page reads comes back through
 * `./relay.ts`.
 *
 * The document is checked for the bridge protocol it states, not for the build
 * that wrote it: a page of the same protocol renders even from another build,
 * and the page's own health read reports a build mismatch to the reader. The
 * host states no theme: the page is fixed dark, as 1.4.0's Desktop panel was.
 */

import { BUILD_IDENTITY } from "../../contracts/build-identity.js";
import { DASHBOARD_RPC_ID } from "../../contracts/dashboard.js";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeConnection,
  type EmbedBridgeEvent,
  type EmbedBridgeHost,
  type EmbedBridgeMessage,
  type EmbedBridgeNavigate,
} from "../../contracts/embed-bridge-protocol.js";
import { documentProtocol, EMBED_DOCUMENT_METHOD } from "../../contracts/embed-document.js";
import { type DashboardRpcRequest, requestOptions } from "../data/rpc.js";
import { embedDocumentFrom } from "./document.js";
import { createEmbedRelay, type EmbedRelay } from "./relay.js";

/**
 * What the panel may draw right now.
 *
 * `waiting` is a failure with a retry still to come: the loader stays up.
 * `failed` is the notice, and `failure()` says which one.
 */
export type EmbedHostState = "idle" | "loading" | "waiting" | "ready" | "failed";

/** Why the page is not there, as the panel's notices name it. */
export type EmbedFailure =
  /** The host has no web embed engine; no retry brings one. */
  | "unavailable"
  /** The document read or the create failed: the plugin's server did not answer. */
  | "server"
  /** The document speaks another bridge protocol: this window and it disagree. */
  | "protocol";

/**
 * The waits before a retry, in order, when no signal announced a change.
 *
 * A failure with no signal waits the next one; the last wait is the final
 * grace period before the notice, so five silent failures end in it. Any signal
 * (a plugin reload, a recovery), Retry or the page's first accepted answer
 * empties the budget again.
 */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

/**
 * The waits between a ready page's `health` probes while the plugin reloads; the
 * last one repeats. A reload takes 5 to 10 s.
 */
const PROBE_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

/** When a recovery stops waiting and lets the page read anyway. */
const RECOVERY_LIMIT_MS = 60_000;

/**
 * The wait after a recovery before an `rpc.unavailable` answer may start the
 * next one. It is remembered, not dropped, because reloads come in bursts and
 * `health` can answer between two of them. The wait doubles per consecutive
 * recovery up to the maximum.
 */
const RECOVERY_COOLDOWN_MS = 5_000;
const RECOVERY_COOLDOWN_MAX_MS = 30_000;

/**
 * After this many in a row no more start by themselves, so a method that stays
 * unavailable while `health` answers cannot loop. A `plugin.updated` signal, a
 * server switch, the user's Retry or a quiet cooldown starts the count again.
 */
const MAX_AUTOMATIC_RECOVERIES = 5;

/** The document request's deadline in seconds (`ServerRequestOptions.timeout`). */
const DOCUMENT_TIMEOUT_SECONDS = 30;

/** The create's deadline in milliseconds: the same 30 s the document read gets. */
const CREATE_TIMEOUT_MS = DOCUMENT_TIMEOUT_SECONDS * 1_000;

/** What the create's deadline rejects with, told apart from a host refusal. */
const CREATE_TIMED_OUT = Object.freeze({ timedOut: true });

export interface EmbedHostOptions {
  readonly embeds: EmbedsService;
  /** The host call the relay makes, and the one this half reads the page with. */
  readonly request: DashboardRpcRequest;
  /**
   * The window's event connection as it stands right now, or nothing when the
   * host cannot say: the page draws the same three states its own stream would
   * (`src/ui/dashboard-client.ts:102`), so the first thing it is told is where
   * the connection already is.
   */
  readonly connectedNow: () => boolean | undefined;
  readonly warn: (message: string) => void;
  /** Asks the window for one frame, so a resolved id reaches the panel. */
  readonly fire: () => void;
  /** Puts page text on the system clipboard (`System.CopyText`). */
  readonly copy?: (text: string) => void;
  /** A route to open once the page is ready; a later `navigate` replaces it. */
  readonly initialPath?: string;
  /** The backoff's clock, injectable so a test owns time. Defaults to `setTimeout`. */
  readonly setTimer?: (run: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  /**
   * The host call awaited between relay posts, so each starts in a fresh VM
   * time slice; `./init.ts` wires `task.wait` in. Absent posts back to back.
   */
  readonly pause?: () => Promise<unknown>;
}

export interface EmbedHost {
  /** What the panel may draw right now. */
  state(): EmbedHostState;
  /** Which notice `failed` means. */
  failure(): EmbedFailure | undefined;
  /** The embed's id, starting an attempt when the panel is drawn and none runs. */
  id(): string | undefined;
  /** The notice's Retry: a fresh budget and an attempt now. */
  retry(): void;
  /** Opens a route in the page, or keeps it until the page is ready. */
  navigate(path: string): void;
  /** One invalidation, as the window's event pump received it. */
  event(event: unknown): void;
  /** The window's event connection went up or down. */
  connected(connected: boolean): void;
  /**
   * Makes the page run its reconnect refetch: a synthetic drop and recovery.
   *
   * Used when the data behind the page moved without any connection edge: a
   * server switch, or a plugin reload with a ready page. The recovery is claimed
   * only when the window really is connected; a down connection is left down.
   */
  refetch(): void;
  /** The server reloaded a plugin: a held read may answer again now. */
  pluginUpdated(): void;
  dispose(): void;
}

export function createEmbedHost(options: EmbedHostOptions): EmbedHost {
  const setTimer =
    options.setTimer ?? ((run: () => void, delayMs: number) => setTimeout(run, delayMs));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as number));

  let phase: EmbedHostState = "idle";
  let failure: EmbedFailure | undefined;
  let embedId: string | undefined;
  /** The route the page should open; the latest one wins. */
  let pendingPath: string | undefined = options.initialPath;
  /** Backoffs spent since the last signal, retry or ready. */
  let retries = 0;
  let retryHandle: unknown;
  let retryScheduled = false;
  /** A document read or a create is in flight. */
  let inFlight = false;
  /** The panel asked for an id since the last attempt started. */
  let wanted = false;
  /** The relay of this page has answered at least once: its budget is spent. */
  let answered = false;
  /** Moves on every attempt that replaces or drops an earlier one. */
  let generation = 0;
  /** The page's listener is attached: only then can a message reach it. */
  let pageListening = false;
  /** The relay of the current page; a new embed gets a new one. */
  let relay: EmbedRelay | undefined;
  let messages: Connection | undefined;
  let changed: Connection | undefined;
  let disposed = false;
  /** One probe chain at a time; the object's identity is what its callbacks check. */
  let recovery: { probe?: unknown; limit?: unknown } | undefined;
  /** The wait after a recovery, and whether an unavailable answer arrived in it. */
  let cooldown: { timer?: unknown; unavailable: boolean } | undefined;
  /** Recoveries that unavailable answers started since the last count reset. */
  let automatic = 0;

  function cancel(handle: unknown): void {
    if (handle === undefined) return;
    try {
      clearTimer(handle);
    } catch {
      // A timer the host already ran.
    }
  }

  function stopCooldown(): void {
    cancel(cooldown?.timer);
    cooldown = undefined;
  }

  function startCooldown(): void {
    const wait: { timer?: unknown; unavailable: boolean } = { unavailable: false };
    cooldown = wait;
    const delay = Math.min(
      RECOVERY_COOLDOWN_MS * 2 ** Math.max(automatic - 1, 0),
      RECOVERY_COOLDOWN_MAX_MS,
    );
    wait.timer = setTimer(() => {
      if (cooldown !== wait) return;
      cooldown = undefined;
      if (!wait.unavailable) automatic = 0;
      else if (automatic < MAX_AUTOMATIC_RECOVERIES) recoverFromUnavailable();
      // Out of recoveries: keep watching for the quiet cooldown that resets them.
      else startCooldown();
    }, delay);
  }

  function recoverFromUnavailable(): void {
    if (cooldown !== undefined) {
      cooldown.unavailable = true;
      return;
    }
    if (recovery !== undefined) return;
    automatic += 1;
    recover();
  }

  function stopRecovery(): void {
    cancel(recovery?.probe);
    cancel(recovery?.limit);
    recovery = undefined;
  }

  /**
   * Brings a ready page back from a plugin reload: tells it the connection
   * dropped, waits for the plugin to answer `health`, then tells it the
   * connection returned, so it re-reads once.
   */
  function recover(): void {
    if (disposed || recovery !== undefined || !pageListening) return;
    const run: { probe?: unknown; limit?: unknown } = {};
    recovery = run;
    stopCooldown();
    postConnection(false);
    const finish = () => {
      if (recovery !== run) return;
      stopRecovery();
      startCooldown();
      // A down connection is left to the window's own edge.
      if (options.connectedNow() === true) postConnection(true);
    };
    const wait = (attempts: number) => {
      const delay = PROBE_DELAYS_MS[Math.min(attempts, PROBE_DELAYS_MS.length - 1)];
      run.probe = setTimer(async () => {
        run.probe = undefined;
        let ok = false;
        try {
          const response = await options.request(
            DASHBOARD_RPC_ID,
            "health",
            {},
            requestOptions("health", undefined),
          );
          ok = response?.ok === true;
        } catch {
          // Not back yet.
        }
        if (recovery !== run) return;
        if (ok) finish();
        else wait(attempts + 1);
      }, delay);
    };
    run.limit = setTimer(finish, RECOVERY_LIMIT_MS);
    wait(0);
  }

  function postConnection(connected: boolean): void {
    const message: EmbedBridgeConnection = {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "connection",
      connected,
    };
    post(message);
  }

  function post(message: EmbedBridgeMessage): boolean {
    if (embedId === undefined || disposed) return false;
    try {
      // `false` is the host refusing this payload: over the 1 MiB cap, or an
      // embed that closed between the write and this message
      // (`embeds/service.rs:120-141` at v2.6.4).
      return options.embeds.PostMessage(embedId, message) === true;
    } catch {
      // A closed embed swallows its messages; the page is gone with it.
      return false;
    }
  }

  /** Stops the embed and every signal tied to it; the id is gone afterwards. */
  function release(): void {
    try {
      messages?.Disconnect();
    } catch {
      // A signal the host already withdrew.
    }
    messages = undefined;
    relay = undefined;
    pageListening = false;
    stopRecovery();
    stopCooldown();
    automatic = 0;
    if (embedId === undefined) return;
    try {
      options.embeds.Close(embedId);
    } catch {
      // The host closed it with the window.
    }
    embedId = undefined;
  }

  /** Drops the backoff: a signal, Retry or a ready page makes it moot. */
  function resetBudget(): void {
    retries = 0;
    if (!retryScheduled) return;
    retryScheduled = false;
    const handle = retryHandle;
    retryHandle = undefined;
    if (handle === undefined) return;
    try {
      clearTimer(handle);
    } catch {
      // A timer the host already ran.
    }
  }

  /**
   * The embed went away under this half: a close, an error or a refused post.
   *
   * It is a failed attempt like any other: it charges the backoff budget and
   * waits its turn, so a page that closes as soon as it opens is not rebuilt on
   * every frame for ever. A page that had answered once starts over from the
   * first wait (its budget was emptied by the answer). Nothing is recreated
   * here: the retry timer (or, with no wait left, the notice) is all that
   * follows, and the next `id()` call is what builds the surface again.
   */
  function lost(): void {
    if (disposed) return;
    generation += 1;
    inFlight = false;
    release();
    failed("server", true);
  }

  /** One attempt's outcome that may be retried: a wait, or the notice when none is left. */
  function failed(reason: EmbedFailure, retryable: boolean, error?: unknown): void {
    if (disposed) return;
    if (error !== undefined) {
      options.warn(`The embedded dashboard could not be loaded: ${describe(error)}`);
    }
    const delay = retryable ? RETRY_DELAYS_MS[retries] : undefined;
    if (delay === undefined) {
      phase = "failed";
      failure = reason;
      options.fire();
      return;
    }
    retries += 1;
    phase = "waiting";
    failure = reason;
    retryScheduled = true;
    try {
      retryHandle = setTimer(() => {
        retryScheduled = false;
        retryHandle = undefined;
        if (disposed) return;
        // Nothing was drawn since the attempt: no surface is built behind a
        // closed panel. The next `id()` starts the attempt, and the budget it
        // has left still applies to it.
        if (!wanted) {
          phase = "loading";
          return;
        }
        // Every wait has been spent: the last one is the grace period before
        // the notice, not another attempt.
        if (retries >= RETRY_DELAYS_MS.length) {
          phase = "failed";
          options.fire();
          return;
        }
        void attempt();
      }, delay);
    } catch {
      // No timer can be set: the notice is the honest state, and Retry is left.
      retryScheduled = false;
      phase = "failed";
      failure = reason;
    }
    options.fire();
  }

  /** Reads the page, with the one deadline the document request carries. */
  async function loadDocument(): Promise<string> {
    const response = await options.request(
      DASHBOARD_RPC_ID,
      EMBED_DOCUMENT_METHOD,
      {},
      {
        timeout: DOCUMENT_TIMEOUT_SECONDS,
      },
    );
    return embedDocumentFrom(response).document;
  }

  /** One creation, from the engine check to the id. */
  async function attempt(): Promise<void> {
    if (disposed || inFlight) return;
    const run = ++generation;
    inFlight = true;
    wanted = false;
    phase = "loading";
    failure = undefined;
    options.fire();

    let available = false;
    try {
      available = options.embeds.Available();
    } catch {
      available = false;
    }
    if (run !== generation || disposed) return;
    if (!available) {
      inFlight = false;
      failed("unavailable", false);
      return;
    }

    let html: string;
    try {
      html = await loadDocument();
    } catch (error) {
      if (run !== generation || disposed) return;
      inFlight = false;
      failed("server", true, error);
      return;
    }
    if (run !== generation || disposed) return;

    // The protocol is the whole contract between the two halves: a page that
    // speaks another one would drop every message, so it is refused here.
    if (documentProtocol(html) !== EMBED_BRIDGE_PROTOCOL) {
      inFlight = false;
      failed("protocol", false);
      return;
    }

    let created: Promise<string>;
    try {
      created = options.embeds.CreateAsync({
        html,
        title: "Quota & Usage",
        // 1.4.0's own page background, so the first painted frame is not white.
        backgroundColor: "#0a0a0a",
      });
    } catch (error) {
      inFlight = false;
      failed("server", true, error);
      return;
    }
    let id: string;
    try {
      id = await withinDeadline(created);
    } catch (error) {
      if (disposed) return;
      if (error === CREATE_TIMED_OUT) {
        // The create is abandoned: a surface that arrives for it later is
        // closed by `withinDeadline`, and no continuation of this attempt may
        // draw anything.
        generation += 1;
        inFlight = false;
        failed("server", true, new Error("The embedded dashboard did not open in time"));
        return;
      }
      if (run !== generation) return;
      inFlight = false;
      failed("server", true, error);
      return;
    }
    if (run !== generation || disposed) {
      // A replaced or disposed attempt owns no surface: the one it made is
      // closed here rather than left behind an id nothing draws.
      closeEmbed(id);
      return;
    }
    inFlight = false;
    ready(id);
  }

  /**
   * Awaits the host's create, giving up at the deadline.
   *
   * `CreateAsync` resolves as soon as the embed's entry and browser tab exist
   * (`embeds/create.rs:88-106`, `service.rs:165-181` at v2.6.6): it does not
   * wait for the browser engine to download or the page to load, so a promise
   * still pending after this deadline is a lost request, not a slow page. An
   * embed that resolves after it is closed, never drawn.
   */
  async function withinDeadline(created: Promise<string>): Promise<string> {
    let expired = false;
    let handle: unknown;
    const deadline = new Promise<string>((_resolve, reject) => {
      handle = setTimer(() => {
        expired = true;
        reject(CREATE_TIMED_OUT);
      }, CREATE_TIMEOUT_MS);
    });
    created.then(
      (late) => {
        if (expired) closeEmbed(late);
      },
      () => undefined,
    );
    try {
      return await Promise.race([created, deadline]);
    } finally {
      if (!expired) {
        try {
          clearTimer(handle);
        } catch {
          // A timer the host already ran.
        }
      }
    }
  }

  /** Closes one embed the window no longer draws. */
  function closeEmbed(id: string): void {
    try {
      options.embeds.Close(id);
    } catch {
      // The host closed it with the window.
    }
  }

  /** The page exists: listen to it, and draw it. */
  function ready(id: string): void {
    embedId = id;
    phase = "ready";
    failure = undefined;
    answered = false;
    // One relay per page: its in-flight ids and its aborted flag belong to the
    // embed they were posted to, so a recreated page starts unanswered and
    // listening rather than inheriting a dead transport.
    relay = createEmbedRelay({
      request: options.request,
      post: (message) => {
        // This relay belongs to `id`. A page that replaced it must never
        // receive its answers (their request ids are the old page's), and an
        // old answer is not the new page's proof that it works.
        if (embedId !== id) return false;
        const accepted = post(message);
        // The first answer the page accepted is what proves this embed works:
        // only then is the retry budget spent, never on a page that merely
        // loaded.
        if (accepted && !answered) {
          answered = true;
          resetBudget();
        }
        return accepted;
      },
      // A queued read is the page's, not this relay's: once another embed is
      // current, or this one is released, it is never sent.
      alive: () => embedId === id,
      unavailable: () => {
        if (embedId === id) recoverFromUnavailable();
      },
      ...(options.pause === undefined ? {} : { pause: options.pause }),
      // Every post this relay makes is under a quarter of the host's
      // per-message cap, so a refusal is a closed embed rather than an
      // oversized payload (`embeds/service.rs:120-141` at v2.6.4). A page
      // waiting for an answer it can never be given should not be drawn.
      abort: () => {
        // A released page's abort is not a new failure: its close already
        // charged the budget, and charging it again would overwrite the wait
        // that is running and kill a newer attempt's generation.
        if (embedId === id) lost();
      },
    });
    try {
      messages = options.embeds.Message.Connect((from, payload) => {
        if (from !== embedId) return;
        // The page says it is listening; that is the one moment this half can
        // tell it anything the page would otherwise have missed.
        if (isReady(payload)) {
          onPageReady();
          return;
        }
        if (isCopy(payload)) {
          copy(payload.text);
          return;
        }
        // The user's Retry: recoveries may start by themselves again.
        if (isReset(payload)) automatic = 0;
        relay?.receive(payload);
      });
    } catch {
      // A host that refuses the signal still renders the page; it just hears nothing.
    }
    options.fire();
  }

  /** Answers the page's handshake with the state the window already holds. */
  function onPageReady(): void {
    pageListening = true;
    // Not a budget reset: a page that loads and then closes at once must still
    // count against the backoff. Its first accepted answer is the reset.
    const host: EmbedBridgeHost = {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "host",
      version: BUILD_IDENTITY.version,
    };
    post(host);
    // Always, even with no value yet: the page is waiting to be told where the
    // connection stands, and "nothing" is not connected.
    const connection: EmbedBridgeConnection = {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "connection",
      connected: options.connectedNow() === true,
    };
    post(connection);
    const path = pendingPath;
    if (path === undefined) return;
    const navigate: EmbedBridgeNavigate = {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "navigate",
      path,
    };
    // Kept until the host takes it: a refused post is a page that will need it
    // again after it is recreated.
    if (post(navigate)) pendingPath = undefined;
  }

  /** One page→window copy, bounded by the host's message cap already. */
  function copy(text: unknown): void {
    if (typeof text !== "string" || options.copy === undefined) return;
    try {
      options.copy(text);
    } catch {
      // A clipboard that refuses is not a transport failure.
    }
  }

  /** Abandons whatever runs and starts over with a fresh budget. */
  function restart(): void {
    if (disposed) return;
    resetBudget();
    generation += 1;
    inFlight = false;
    void attempt();
  }

  /** A host signal that may have unblocked the page. */
  function signal(): void {
    if (disposed || phase === "ready") return;
    // A read in flight is left alone by a connection edge; only a reload is
    // known to invalidate it, and that path calls `restart` itself.
    if (phase !== "waiting" && phase !== "failed") return;
    resetBudget();
    if (!wanted) {
      // Nothing is drawn: the next id() starts the attempt.
      phase = "loading";
      failure = undefined;
      return;
    }
    restart();
  }

  /**
   * The page's own reconnect refetch: a drop, then a recovery.
   *
   * The recovery is sent only when the window really is connected: a page told
   * "live" while the stream is down would refetch into failures and then draw a
   * connection it does not have. A page that is not listening is left alone, and
   * one already recovering from a reload gets its one refetch from that.
   */
  function refetchPage(): void {
    automatic = 0;
    if (!pageListening || recovery !== undefined) return;
    postConnection(false);
    if (options.connectedNow() !== true) return;
    postConnection(true);
  }

  // The embed's own status is the other way the page disappears: the host can
  // close it (engine restart, window policy) without the page saying anything.
  try {
    changed = options.embeds.Changed.Connect((id: string) => {
      if (disposed || id !== embedId) return;
      let status: EmbedState["status"] | undefined;
      try {
        status = options.embeds.State(id).status;
      } catch {
        return;
      }
      if (status === "closed" || status === "error") lost();
    });
  } catch {
    // A host without the signal keeps the embed until this half is disposed.
  }

  return {
    state: () => phase,

    failure: () => failure,

    id() {
      if (disposed) return undefined;
      // The panel is drawn: an attempt that nothing else would start begins
      // here, which is what keeps a recreation off a closed panel.
      wanted = true;
      if (phase === "idle" || (phase === "loading" && !inFlight)) void attempt();
      return phase === "ready" ? embedId : undefined;
    },

    retry() {
      if (disposed || phase === "ready") return;
      restart();
    },

    navigate(path: string): void {
      if (disposed) return;
      if (pageListening) {
        const navigate: EmbedBridgeNavigate = {
          protocol: EMBED_BRIDGE_PROTOCOL,
          kind: "navigate",
          path,
        };
        // Only a delivered route is dropped: one the host refused is sent
        // again once the page is recreated.
        if (post(navigate)) {
          pendingPath = undefined;
          return;
        }
      }
      // The page is not listening yet: the latest route is the one it opens.
      pendingPath = path;
    },

    event(event: unknown): void {
      const message: EmbedBridgeEvent = {
        protocol: EMBED_BRIDGE_PROTOCOL,
        kind: "event",
        event,
      };
      post(message);
    },

    connected(connectedNow: boolean): void {
      // A recovery posts the one "connected" itself, once the plugin answers.
      if (!connectedNow || recovery === undefined) postConnection(connectedNow);
      if (connectedNow) signal();
    },

    refetch: refetchPage,

    pluginUpdated(): void {
      if (disposed) return;
      resetBudget();
      automatic = 0;
      if (phase === "ready") {
        // The page is up: a read that failed during the reload keeps its error
        // unless the page re-reads, and nothing else tells it to. Our plugin is
        // usually not back yet, so the re-read waits until it answers.
        recover();
        return;
      }
      if (!wanted) {
        // The panel is not drawn: no surface is built here. The next id()
        // starts the attempt, with the budget this reload emptied.
        phase = "loading";
        failure = undefined;
        return;
      }
      // A reload invalidates a read in flight too: it is answered by a plugin
      // that was disposed, so it is abandoned and a fresh attempt starts now.
      restart();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation += 1;
      resetBudget();
      release();
      try {
        changed?.Disconnect();
      } catch {
        // The host may already have dropped the signal.
      }
      changed = undefined;
      phase = "idle";
    },
  };
}

/** The data-layer reports every embedded dashboard hears. */
export interface EmbedReports {
  readonly invalidated: (event: unknown) => void;
  readonly connected: (connected: boolean) => void;
  readonly serverSwitched: () => void;
  readonly pluginUpdated: () => void;
}

/**
 * One report per channel, sent to every host in `hosts`.
 *
 * The list is read at each report rather than captured once, so a host the
 * window adds later (the settings dialog) hears the next one. This is the
 * fan-out `init.ts` wires, kept here so it can be tested without a window.
 */
export function embedReports(hosts: readonly EmbedHost[]): EmbedReports {
  return {
    invalidated: (event) => {
      for (const host of hosts) host.event(event);
    },
    connected: (connected) => {
      for (const host of hosts) host.connected(connected);
    },
    serverSwitched: () => {
      for (const host of hosts) host.refetch();
    },
    pluginUpdated: () => {
      for (const host of hosts) host.pluginUpdated();
    },
  };
}

/** The page's handshake, as its payload arrives. */
function isReady(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const candidate = payload as { protocol?: unknown; kind?: unknown };
  return candidate.protocol === EMBED_BRIDGE_PROTOCOL && candidate.kind === "ready";
}

/** The page dropping its pending reads, for the user's Retry. */
function isReset(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const candidate = payload as { protocol?: unknown; kind?: unknown };
  return candidate.protocol === EMBED_BRIDGE_PROTOCOL && candidate.kind === "reset";
}

/** The page asking for text on the system clipboard. */
function isCopy(payload: unknown): payload is { readonly text?: unknown } {
  if (typeof payload !== "object" || payload === null) return false;
  const candidate = payload as { protocol?: unknown; kind?: unknown };
  return candidate.protocol === EMBED_BRIDGE_PROTOCOL && candidate.kind === "copy";
}

/** A thrown value's own sentence, for the one warning the window writes. */
function describe(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "the host refused the embed";
}
