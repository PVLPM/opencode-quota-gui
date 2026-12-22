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
 * 1. Only `RELAY_METHODS` is answered. An unknown name is refused here, before
 *    any host call, so the page cannot reach a method this plugin also exposes
 *    to the server but never to a page.
 * 2. The call's options are the method's own, read from the same table the
 *    native layer uses (`REQUEST_OPTIONS` in `../data/rpc.js`). The page cannot
 *    name a server, a directory or a timeout, so it cannot scope a read to
 *    another workspace or another server than the window's.
 * 3. The input crosses unchanged and is validated by the RPC definition on the
 *    server — the same schema the native panel's calls meet.
 *
 * The answer is shaped like the loopback dashboard's HTTP answer is
 * (`src/gui/server.ts`), because the page decodes it with the code it already
 * had: a DTO body on success, `{ error: { code, message, details? } }` on
 * failure (`src/ui/dashboard-client.ts:2332-2356`). The RPC's own answer is an
 * envelope, `{ output }` or `{}` (`../../contracts/rpc-response.ts`), and its
 * failure is a `RpcError` carrying `{ type, message, data? }` with status 400 or
 * 500 (`packages/protocol/src/errors.ts:21-39` at v2.6.4). Both are translated
 * into the page's vocabulary, and the message is always the dashboard's fixed
 * one: the host's own sentence never reaches the page.
 *
 * Large answers are split: one `Embeds.PostMessage` payload is capped at 1 MiB
 * of JSON (`packages/desktop/apps/desktop/src/plugin_host/native/embeds/bridge.rs:39-40`,
 * enforced at `embeds/service.rs:120-127`), and a send over the cap is refused
 * with `false` rather than delivered. `postResponse` sends the body as
 * `{ kind: "chunk" }` pieces the page reassembles, each message a quarter of the
 * cap.
 */

import { DASHBOARD_RPC_ID } from "../../contracts/dashboard.js";
import { DASHBOARD_ERROR_MESSAGES } from "../../contracts/dashboard-errors.js";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeChunk,
  type EmbedBridgeMessage,
  type EmbedBridgeResponse,
} from "../../contracts/embed-bridge-protocol.js";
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
 * It is the read/write surface of `DashboardDataSource`
 * (`src/contracts/dashboard.ts:920-963`) plus `diagnostics`, the one-shot
 * server-facts read behind the settings page's "Copy diagnostics": one method
 * per member, with the same input. The members it leaves out are window-level
 * or native-only: `watch` is held by the window for its whole life
 * (`../data/index.ts:313-315`), `subscribe` is pushed to the page as events, and
 * `cacheObserverHistory` is read by the native panel alone.
 */
export const RELAY_METHODS: readonly DataReadMethod[] = [
  "health",
  "diagnostics",
  "quota",
  "usage",
  "usageActivity",
  "home",
  "groups",
  "project",
  "session",
  "settings",
  "saveSettings",
  "saveVisibility",
  "importPreview",
  "importApply",
  "openSettingsFile",
  "deleteImportedHistory",
];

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

/** Resolves every waiting heavy read as dropped: the transport is gone. */
function dropHeavy(): void {
  for (const wait of heavyQueue.splice(0)) wait.start(false);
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
}

export interface EmbedRelay {
  /** Takes one payload the page posted, and answers it. */
  receive(payload: unknown): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The UTF-8 size of one character, as JSON's own encoders write it. */
function escapedCharBytes(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) {
    // `\n`, `\t`, `\r`, `\b` and `\f` are two bytes; every other control
    // character is written as `\u00XX`, six.
    return code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d
      ? 2
      : 6;
  }
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  if (code >= 0xd800 && code <= 0xdbff) return 4;
  return 3;
}

/** The UTF-8 size one string takes inside a JSON string literal. */
function escapedBytes(text: string, limit: number): number {
  let bytes = 0;
  for (let index = 0; index < text.length && bytes <= limit; index += 1) {
    const code = text.charCodeAt(index);
    bytes += escapedCharBytes(code);
    // A surrogate pair is one character: the low half adds no bytes of its own.
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) index += 1;
  }
  return bytes;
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

  /** Set once the embed refused a message: no later message can arrive either. */
  let aborted = false;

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
    // Queued reads can never be sent now: their pages are gone with it.
    dropHeavy();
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
  }

  /** One success: the DTO itself, or the chunks that carry it. */
  function postSuccess(id: string, status: number, output: unknown): void {
    const body = JSON.stringify(output);
    if (body === undefined) {
      postFailure(id, 500, undefined);
      return;
    }
    if (
      body.length <= CHUNK_PART_BYTES &&
      escapedBytes(body, CHUNK_PART_BYTES) <= CHUNK_PART_BYTES
    ) {
      postPiece(id, answer(id, status, output));
      return;
    }
    // The body is too large for one message: send its JSON in pieces the page
    // joins in order, then the answer that carries no body of its own. Every
    // piece is checked: a refusal part way through would otherwise leave the
    // page holding a body that can never be finished.
    const parts = chunkText(body);
    for (let index = 0; index < parts.length; index += 1) {
      const chunk: EmbedBridgeChunk = {
        protocol: EMBED_BRIDGE_PROTOCOL,
        kind: "chunk",
        id,
        index,
        total: parts.length,
        // SAFETY: `chunkText` only ever slices the string it was given, so every
        // part is a string; the index is inside the array.
        part: parts[index] as string,
      };
      if (!postPiece(id, chunk)) return;
    }
    postPiece(id, {
      protocol: EMBED_BRIDGE_PROTOCOL,
      kind: "response",
      id,
      status,
      chunks: parts.length,
    });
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
    return new Promise<void>((resolve) => {
      takeHeavySlot(
        () => aborted || options.alive?.() === false,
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
    let response: ServerResponse;
    try {
      response = await options.request(
        DASHBOARD_RPC_ID,
        method,
        input,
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
    // `Server.RpcAsync` resolves for every outcome, including the one where
    // nothing answered: status 0 with `ok: false` (`opencode.d.ts:8202-8212`).
    // That is the same "unreachable" a thrown call is, and the page must see it
    // as such instead of as a server that answered 0.
    if (response.status === 0) {
      postUnreachable(id);
      return;
    }
    if (response.ok === true) {
      const decoded = decodeRpcOutput(response.json);
      if (decoded.kind === "output") {
        postSuccess(id, response.status, decoded.output);
        return;
      }
      // `{}` is an undefined return and any other body is not this route's
      // answer; a dashboard read always has a DTO, so neither is data.
      postFailure(id, 500, undefined);
      return;
    }
    postFailure(id, response.status, response.json);
  }

  return {
    receive(payload: unknown): void {
      // After the first refusal there is nowhere to answer: the page is gone.
      if (aborted) return;
      if (!isRecord(payload)) return;
      if (payload.protocol !== EMBED_BRIDGE_PROTOCOL || payload.kind !== "request") return;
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
 * Splits one JSON body into parts whose escaped size fits a chunk message.
 *
 * The scan measures each character the way a JSON encoder writes it, so a part
 * full of quotes or backslashes still fits: measuring the raw string would
 * under-count exactly those bodies.
 */
function chunkText(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    let bytes = 0;
    let end = start;
    while (end < text.length) {
      const code = text.charCodeAt(end);
      const step = escapedCharBytes(code);
      if (bytes + step > CHUNK_PART_BYTES) break;
      bytes += step;
      // A surrogate pair is one character; its low half adds no bytes of its own.
      if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) end += 1;
      end += 1;
    }
    // One character is at most six escaped bytes, so this cannot loop forever.
    if (end === start) end = start + 1;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}
