/**
 * The window half of the embedded dashboard's transport.
 *
 * The page inside `ui.embed` cannot reach the OpenCode server itself: it is an
 * isolated context with no cookies, no origin of its own and no knowledge of
 * which server the window is working with (`opencode.d.ts:13496-13500`). So it
 * asks this relay, and the relay makes the call the window half already knows
 * how to make: a method of the plugin's typed dashboard RPC through
 * `Server.RpcAsync` (`opencode.d.ts:12329-12333`), which the plugin declares
 * `server-rpc` for (`plugin.toml`).
 *
 * Three rules make this a relay rather than a proxy:
 *
 * 1. Only `EMBED_READ_METHODS` is answered. An unknown name is refused here,
 *    before any host call, so the page cannot reach a method this plugin also
 *    exposes to the server but never to a page.
 * 2. The call's options are the method's own, read from the same table the
 *    native layer uses (`REQUEST_OPTIONS` in `../data/rpc.js`). The page cannot
 *    name a server, a directory or a timeout, so it cannot scope a read to
 *    another workspace or another server than the window's.
 * 3. The input crosses unchanged and is validated by the RPC definition on the
 *    server — the same schema the native panel's calls meet.
 *
 * Every request is one `embedRead` call, whose answer is the method's output
 * already serialized and gzipped as base64 (`../../contracts/embed-read.ts`).
 * This half never parses or re-serializes that text: it extracts `data`, drops
 * the response, and slices it into host-size pieces. That is what keeps a
 * large answer inside the VM's 64 MiB heap and 250 ms slice.
 *
 * The failure half is unchanged and shaped like the loopback dashboard's HTTP
 * answer (`src/gui/server.ts`), because the page decodes it with the code it
 * already had: `{ error: { code, message, details? } }`
 * (`src/ui/dashboard-client.ts:2332-2356`). The RPC's failure is a `RpcError`
 * carrying `{ type, message, data? }` with status 400 or 500
 * (`packages/protocol/src/errors.ts:21-39` at v2.6.4); it is translated into
 * the page's vocabulary, and the message is always the dashboard's fixed one:
 * the host's own sentence never reaches the page.
 *
 * One `Embeds.PostMessage` payload is capped at 1 MiB of JSON
 * (`packages/desktop/apps/desktop/src/plugin_host/native/embeds/bridge.rs:39-40`,
 * enforced at `embeds/service.rs:120-127`), and a send over the cap is refused
 * with `false` rather than delivered. Chunks are a quarter of the cap, and the
 * relay awaits a host call (`pause`) between posts so each post starts in a
 * fresh VM time slice.
 */

import { DASHBOARD_RPC_ID } from "../../contracts/dashboard.js";
import { DASHBOARD_ERROR_MESSAGES } from "../../contracts/dashboard-errors.js";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeChunk,
  type EmbedBridgeMessage,
  type EmbedBridgeResponse,
} from "../../contracts/embed-bridge-protocol.js";
import { EMBED_READ_METHODS, isEmbedReadPackedOutput } from "../../contracts/embed-read.js";
import { dashboardFailureFromRpc, decodeRpcOutput } from "../../contracts/rpc-response.js";
import {
  type DashboardRpcRequest,
  type DataReadMethod,
  HEAVY_READS,
  requestOptions,
} from "../data/rpc.js";

/**
 * Every method the embedded page may ask for.
 *
 * The list itself is the shared contract (`../../contracts/embed-read.ts`):
 * the server refuses the same set one `embedRead` may run, so what this relay
 * accepts and what it can get answered are one decision. Typed here as the
 * window's read names so a typo fails to compile.
 */
const RELAY_METHODS: readonly DataReadMethod[] = EMBED_READ_METHODS;

/**
 * The ids a request may carry.
 *
 * The id is echoed back inside a host message and kept as a key on both sides,
 * so it is bounded and limited to a charset with no naming significance: the
 * page mints `embed-<n>` (`../../ui/embed-bridge.ts`), and nothing longer than
 * this could name a request that page made. An id outside the shape is dropped
 * without an answer — answering it would reflect an unbounded string back into
 * the page, which is the one thing this bound exists to prevent.
 */
const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/u;

/** What the relay hands back when it refuses a request of its own accord. */
const BAD_REQUEST = "bad-request";
const BAD_REQUEST_MESSAGE = DASHBOARD_ERROR_MESSAGES[BAD_REQUEST];

/**
 * The largest serialized payload `Embeds.PostMessage` accepts: 1 MiB
 * (`embeds/bridge.rs:39-40` at v2.6.4, checked in `embeds/service.rs:120-127`).
 */
const HOST_MESSAGE_BYTES = 1024 * 1024;

/**
 * The largest message this relay posts.
 *
 * A quarter of the host's cap, not the cap itself: the host re-serializes the
 * payload with its own writer before comparing sizes
 * (`embeds/service.rs:120-127`), and the two encodings need not be byte-equal —
 * escaping, numbers and non-ASCII text can all differ. At a quarter, a
 * fourfold difference between the two encoders still fits, and a body worth
 * presenting is delivered in a handful of messages.
 */
const POST_LIMIT_BYTES = HOST_MESSAGE_BYTES / 4;

/** Room for the chunk message's own fields: protocol, kind, id, index, total. */
const CHUNK_ENVELOPE_BYTES = 512;

/** The part budget one chunk's text may use. */
const CHUNK_PART_BYTES = POST_LIMIT_BYTES - CHUNK_ENVELOPE_BYTES;

/**
 * How many heavy reads run at once, across every relay of one window.
 *
 * `Server.RpcAsync` blocks a thread of the host's shared plugin-worker pool for
 * the whole request (`tasks.rs:48-52` at v2.6.6), and the panel and the
 * settings dialog each own a relay in the same window. Two is the most one
 * window should ever take there; the rest wait in order.
 */
const HEAVY_LIMIT = 2;

/** One heavy read waiting for a slot. */
interface HeavyWait {
  /** Told whether a slot was granted; a dropped wait is never sent. */
  start(granted: boolean): void;
  /** Whether the page that asked is gone. */
  dropped(): boolean;
}

let heavyRunning = 0;
const heavyQueue: HeavyWait[] = [];

/** Starts queued heavy reads while slots are free, dropping the dead ones. */
function drainHeavy(): void {
  while (heavyRunning < HEAVY_LIMIT && heavyQueue.length > 0) {
    const next = heavyQueue.shift();
    if (next === undefined) return;
    if (next.dropped()) {
      next.start(false);
      continue;
    }
    heavyRunning += 1;
    next.start(true);
  }
}

/** Runs `start` now when a heavy slot is free, otherwise when one frees. */
function takeHeavySlot(dropped: () => boolean, start: (granted: boolean) => void): void {
  heavyQueue.push({ start, dropped });
  drainHeavy();
}

/** Frees the slot one heavy read took, and lets the next one in. */
function releaseHeavy(): void {
  heavyRunning = Math.max(0, heavyRunning - 1);
  drainHeavy();
}

export interface EmbedRelayOptions {
  /** The host call the native layer makes too: `Server.RpcAsync` narrowed. */
  readonly request: DashboardRpcRequest;
  /** Posts one message into the page; the host's `Embeds.PostMessage`, whose result it reports. */
  readonly post: (message: EmbedBridgeMessage) => boolean;
  /**
   * Whether the page this relay serves still exists.
   *
   * A queued heavy read (`HEAVY_READS`) belongs to a page that may close before
   * its turn comes; the relay asks this before it sends it, so a closed embed
   * never starts a request nobody can answer. Absent means always alive.
   */
  readonly alive?: () => boolean;
  /**
   * Called once when the embed stops accepting messages.
   *
   * Every message this half posts is smaller than a quarter of the host's
   * per-message cap (`POST_LIMIT_BYTES`), so a refusal is not a payload the host
   * thought was too large: it is an embed that has closed. Nothing this half
   * sends can arrive after that, and a page waiting for an answer would wait
   * forever, so the window half is told to drop the surface (`./host.ts`).
   */
  readonly abort?: () => void;
  /**
   * Called when an answer says the plugin's RPC is not registered
   * (`rpc.unavailable`), which is what a plugin reload looks like.
   */
  readonly unavailable?: () => void;
  /**
   * A host call that ends this VM's time slice, awaited between posts.
   *
   * Slicing a multi-megabyte answer is frames of work in one entry; without a
   * real await the 250 ms CPU limit kills the VM mid-answer. `task.wait()`
   * resolves on the next frame and costs no CPU (`opencode.d.ts`, `TaskLibrary`),
   * and `./init.ts` wires it in. Absent (a test) posts back to back.
   */
  readonly pause?: () => Promise<unknown>;
}

export interface EmbedRelay {
  /** Takes one payload the page posted, and answers it. */
  receive(payload: unknown): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The envelope the page's error decoder reads, built from fixed text. */
function refusal(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } };
}

function answer(id: string, status: number, body?: unknown): EmbedBridgeResponse {
  return {
    protocol: EMBED_BRIDGE_PROTOCOL,
    kind: "response",
    id,
    status,
    ...(body === undefined ? {} : { body }),
  };
}

export function createEmbedRelay(options: EmbedRelayOptions): EmbedRelay {
  /** The ids the host is working on; a second request under one is refused. */
  const inFlight = new Set<string>();

  /** Moves on each page reset: a heavy read queued before it is not sent. */
  let resets = 0;

  /** Set once the embed refused a message: no later message can arrive either. */
  let aborted = false;

  /** The host call between posts; a test's default posts back to back. */
  const pause = options.pause ?? (() => Promise.resolve());

  /** One raw post, reporting only whether the host accepted it. */
  function raw(message: EmbedBridgeMessage): boolean {
    try {
      return options.post(message) === true;
    } catch {
      // A closed embed swallows its messages.
      return false;
    }
  }

  /** Declares the transport dead, once; the host drops the surface. */
  function abortOnce(): void {
    if (aborted) return;
    aborted = true;
    try {
      options.abort?.();
    } catch {
      // The window is going anyway.
    }
  }

  /**
   * Posts one piece of an answer, giving up on the whole answer when refused.
   *
   * The last thing tried is a small terminal error: if the host refused a piece
   * because of its size the page can still be told, and its read fails instead
   * of waiting; if even that is refused the embed is gone and only the host can
   * be told (`abortOnce`).
   */
  function postPiece(id: string, message: EmbedBridgeMessage): boolean {
    if (aborted) return false;
    if (raw(message)) return true;
    const terminal = answer(id, 500, refusal("internal", DASHBOARD_ERROR_MESSAGES.internal));
    if (raw(terminal)) return false;
    abortOnce();
    return false;
  }

  /** The refusal the page reads as its own 400 for a malformed request. */
  const badRequest = (id: string) =>
    postPiece(id, answer(id, 400, refusal(BAD_REQUEST, BAD_REQUEST_MESSAGE)));

  /** One failure, in the page's vocabulary and at the page's own status. */
  function postFailure(id: string, status: number, json: unknown): void {
    const failure = dashboardFailureFromRpc(status, json);
    const down = isRecord(json) && json.type === "rpc.unavailable";
    postPiece(
      id,
      answer(id, failure.status, {
        error: {
          code: failure.code,
          message: failure.message,
          ...(failure.details === undefined ? {} : { details: failure.details }),
        },
      }),
    );
    // After the answer: the page hears its own failure before the drop.
    if (down) options.unavailable?.();
  }

  /**
   * One success: the packed text as chunk messages, then the answer that
   * carries their count.
   *
   * `data` is base64, so one character is one byte of JSON and slicing by
   * character never splits an escape. Consecutive posts are separated by
   * `pause`, a host call that starts the next one in a fresh time slice, and
   * the page is checked before every send so a dead page is never posted to.
   */
  async function postPacked(id: string, status: number, data: string): Promise<void> {
    const total = Math.max(1, Math.ceil(data.length / CHUNK_PART_BYTES));
    for (let index = 0; index <= total; index += 1) {
      if (index > 0) {
        try {
          await pause();
        } catch {
          // The host call failed: the VM is going, and the page gets the one
          // small terminal error it can still read.
          postPiece(id, answer(id, 500, refusal("internal", DASHBOARD_ERROR_MESSAGES.internal)));
          return;
        }
      }
      if (aborted || options.alive?.() === false) return;
      if (index < total) {
        const chunk: EmbedBridgeChunk = {
          protocol: EMBED_BRIDGE_PROTOCOL,
          kind: "chunk",
          id,
          index,
          total,
          part: data.slice(index * CHUNK_PART_BYTES, (index + 1) * CHUNK_PART_BYTES),
        };
        // A refusal part way through leaves the page holding a body that can
        // never be finished, so `postPiece` ends the answer itself.
        if (!postPiece(id, chunk)) return;
        continue;
      }
      postPiece(id, {
        protocol: EMBED_BRIDGE_PROTOCOL,
        kind: "response",
        id,
        status,
        chunks: total,
      });
    }
  }

  /** The answer a dead loopback dashboard would have sent: status 0. */
  function postUnreachable(id: string): void {
    postPiece(
      id,
      answer(id, 0, {
        error: {
          code: "internal",
          message: DASHBOARD_ERROR_MESSAGES.internal,
          unreachable: true,
        },
      }),
    );
  }

  function relay(id: string, method: string, input: unknown): Promise<void> {
    if (!HEAVY_READS.includes(method as DataReadMethod)) return callHost(id, method, input);
    const asked = resets;
    return new Promise<void>((resolve) => {
      takeHeavySlot(
        () => aborted || resets !== asked || options.alive?.() === false,
        (granted) => {
          // The page that asked is gone (or the transport is): nothing is sent.
          if (!granted) {
            resolve();
            return;
          }
          const done = () => {
            releaseHeavy();
            resolve();
          };
          callHost(id, method, input).then(done, done);
        },
      );
    });
  }

  /** The one host call and the page's answer, once any heavy slot is held. */
  async function callHost(id: string, method: string, input: unknown): Promise<void> {
    let response: ServerResponse | undefined;
    try {
      response = await options.request(
        DASHBOARD_RPC_ID,
        "embedRead",
        { method, input },
        requestOptions(method as DataReadMethod, undefined),
      );
    } catch {
      // A rejection is a transport defect the contract says cannot happen; the
      // page is told exactly what a dead loopback dashboard tells it, a status 0,
      // and the body repeats the dashboard's own fixed sentence rather than the
      // host's.
      postUnreachable(id);
      return;
    }
    if (response === undefined) {
      postUnreachable(id);
      return;
    }
    const status = response.status;
    // `Server.RpcAsync` resolves for every outcome, including the one where
    // nothing answered: status 0 with `ok: false` (`opencode.d.ts:8202-8212`).
    // That is the same "unreachable" a thrown call is, and the page must see it
    // as such instead of as a server that answered 0.
    if (status === 0) {
      response = undefined;
      postUnreachable(id);
      return;
    }
    if (response.ok !== true) {
      const json = response.json;
      response = undefined;
      postFailure(id, status, json);
      return;
    }
    // The one thing kept from a success is its opaque text: extracting it here
    // and dropping the response lets the tree and the envelope be collected
    // before the first pause, inside the VM's small heap.
    const data = packedData(response);
    response = undefined;
    if (data === undefined) {
      // `{}` is an undefined return and any other body is not this route's
      // answer; a dashboard read always has a DTO, so neither is data.
      postFailure(id, 500, undefined);
      return;
    }
    await postPacked(id, status, data);
  }

  return {
    receive(payload: unknown): void {
      // After the first refusal there is nowhere to answer: the page is gone.
      if (aborted) return;
      if (!isRecord(payload)) return;
      if (payload.protocol !== EMBED_BRIDGE_PROTOCOL) return;
      if (payload.kind === "reset") {
        resets += 1;
        return;
      }
      if (payload.kind !== "request") return;
      const id =
        typeof payload.id === "string" && REQUEST_ID.test(payload.id) ? payload.id : undefined;
      // Nothing correlates an answer without an id, and answering one would be a
      // message the page never asked for.
      if (id === undefined) return;
      if (inFlight.has(id)) {
        // One id names one request; a page that reuses one while its answer is
        // pending is refused before the host is asked twice.
        badRequest(id);
        return;
      }
      const method = typeof payload.method === "string" ? payload.method : "";
      if (!RELAY_METHODS.includes(method as DataReadMethod)) {
        badRequest(id);
        return;
      }
      inFlight.add(id);
      void run(id, method, payload.input);
    },
  };

  /** One request, with its id released however the call ends. */
  async function run(id: string, method: string, input: unknown): Promise<void> {
    try {
      await relay(id, method, input);
    } finally {
      inFlight.delete(id);
    }
  }
}

/**
 * The opaque text of one packed answer, or nothing when the answer is not one.
 *
 * Its locals are the only references to the parsed answer, so returning the
 * string alone lets everything else be collected.
 */
function packedData(response: ServerResponse): string | undefined {
  const decoded = decodeRpcOutput(response.json);
  if (decoded.kind !== "output") return undefined;
  return isEmbedReadPackedOutput(decoded.output) ? decoded.output.data : undefined;
}
