import { decodeAnalyticsEntityToken } from "../contracts/analytics-entity";
import {
  DASHBOARD_ERROR_MESSAGES,
  DASHBOARD_ERROR_STATUS,
  type DashboardErrorCode,
} from "../contracts/dashboard-errors";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeMessage,
  type EmbedBridgeRequest,
} from "../contracts/embed-bridge-protocol";
import {
  EMBED_HEAVY_METHODS,
  EMBED_LONG_WRITE_METHODS,
  EMBED_PROMPT_METHODS,
  EMBED_WRITE_METHODS,
} from "../contracts/embed-read";
import { type ActiveViewScope, DashboardError } from "./dashboard-client";
import { deliverNavigate } from "./embed/navigation";

/**
 * The dashboard's transport inside the plugin's embed.
 *
 * The page is the same dashboard the browser serves, mounted by the embed's own
 * entry (`./embed-main.tsx`), in the host's isolated embed context. That context
 * has no origin to fetch from and no cookie or credential of its own, so its
 * reads go through the plugin window instead: one `window.opencode.postMessage`
 * per request, one `opencode:message` CustomEvent per answer
 * (`node_modules/@opencode/plugin/gui-experimental/opencode.d.ts:13530-13546`),
 * and everything else in `src/ui` stays exactly what it was.
 *
 * That is why this is a *transport* and not a second client. The browser client
 * takes its two transport seams as options — `fetchImpl` and
 * `eventSourceFactory` (`./dashboard-client.ts:2378-2392`) — so the bridge plugs
 * into the shipped client and reuses its request building, its decoders and its
 * error class untouched. The only new knowledge here is which dashboard method a
 * request's URL and verb mean, because the relay speaks the plugin's typed RPC
 * (one method per call) rather than the loopback server's REST paths.
 *
 * A URL this module does not map is answered 404 and never reaches the plugin:
 * the page cannot ask the window for anything outside the dashboard's own
 * surface.
 *
 * Three host behaviours shape the live half:
 *
 * - `window.opencode` is installed on a *later* ready sync than the document the
 *   host wrote (`embeds/poll.rs:320-363`, `embeds/bridge.rs:147-180` at v2.6.4),
 *   so at mount there may be no API to post to. Requests wait in this module's
 *   own queue until it exists, and the page then posts `ready` so the window
 *   half knows a listener exists and answers with the state it already holds.
 * - The host's page→window queue is small — 64 messages, 1 MiB — and evicts the
 *   oldest (`embeds/bridge.rs:180`). This module keeps far fewer requests in
 *   flight than that (`MAX_IN_FLIGHT`), so nothing the page sends is ever
 *   evicted, `ready` included.
 * - A payload over 1 MiB, measured in UTF-8 bytes by the host's drain
 *   (`embeds/bridge.rs:283-289`), is dropped. A request that large is refused
 *   here instead of waiting for an answer that cannot come, and an answer that
 *   arrives in `{ kind: "chunk" }` pieces is joined, inflated and decoded
 *   before the client's own decoders read it.
 *
 * A successful answer is packed: the method's output as gzip-base64 text
 * (`src/contracts/embed-read.ts`), which the window half only slices. The page
 * reverses it in `unpackPacked`; a failure answer still carries its small JSON
 * body directly.
 */
/** The one API the host installs in an embed page: outbound messages only. */
interface EmbedWindow {
  readonly opencode?: { readonly postMessage?: (payload: unknown) => unknown };
}

/** An inbound `opencode:message` event, whose `detail` is the posted payload. */
interface EmbedMessageEvent {
  readonly detail?: unknown;
}

/** What one dashboard request means in the plugin's RPC vocabulary. */
type BridgeCall =
  | { readonly method: string; readonly input?: unknown }
  /** The view advisory: the window already holds both scopes, so it is answered here. */
  | { readonly view: ActiveViewScope };

const BASE = "http://embed.invalid";

function embedWindow(): EmbedWindow | undefined {
  if (typeof window === "undefined") return undefined;
  // SAFETY: the host installs at most one `window.opencode` in an embed page and
  // nothing else in the DOM does; the declared shape only names the one member
  // this module calls, and every call site checks it is a function first.
  return window as unknown as EmbedWindow;
}

/** True in a page the host created as an embed, false in a browser. */
export function hasEmbedBridge(): boolean {
  return typeof embedWindow()?.opencode?.postMessage === "function";
}

/**
 * Asks the window half to copy text, reporting whether it could be sent.
 *
 * The page's own clipboard write is refused by the host (no trusted origin),
 * so `embed-main.tsx` installs this as `navigator.clipboard.writeText`
 * (`./embed/clipboard.ts`). `false` means the host's API is not installed yet:
 * nothing would carry the text, so the caller's promise rejects instead of
 * claiming a copy that never happened.
 */
export function postEmbedCopy(text: string): boolean {
  return send({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "copy", text });
}

/** A JSON body the client sent, or nothing when the request carried none. */
function readBody(init: RequestInit | undefined): Record<string, unknown> | undefined {
  if (typeof init?.body !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(init.body);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    // SAFETY: the three checks above are exactly what makes this a JSON object,
    // which is what every write body the client sends already is.
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * The RPC method one dashboard request means.
 *
 * The paths are the loopback server's (`src/gui/server.ts`), read back from the
 * client that builds them (`./dashboard-client.ts:2438-2555`); the method names
 * are the relay's allowlist (`src/psychoscript/embed/relay.ts`). Two shapes need
 * decoding rather than forwarding: a grouped analytics read, whose URL spells the
 * entity and the grouping the RPC takes as one query
 * (`./dashboard-client.ts:2482-2491`), and the quota refresh, whose HTTP form is
 * an empty `POST` and whose RPC form is `{ refresh: true }`.
 */
export function bridgeCallFor(url: string, init?: RequestInit): BridgeCall | undefined {
  const parsed = new URL(url, BASE);
  const path = parsed.pathname;
  const verb = (init?.method ?? "GET").toUpperCase();
  const range = parsed.searchParams.get("range");
  const body = readBody(init);

  if (path === "/api/v1/view" && verb === "PUT") {
    const scope = body?.scope;
    if (scope !== "quota" && scope !== "analytics") return undefined;
    return { view: scope };
  }

  if (verb === "GET") {
    switch (path) {
      case "/api/v1/health":
        return { method: "health", input: {} };
      case "/api/v1/diagnostics":
        return { method: "diagnostics", input: {} };
      case "/api/v1/quota":
        return { method: "quota", input: {} };
      case "/api/v1/usage":
        return { method: "usage", input: { range } };
      case "/api/v1/usage/activity":
        return { method: "usageActivity", input: { range } };
      case "/api/v1/home":
        return {
          method: "home",
          input:
            parsed.searchParams.get("background") === "true"
              ? { range, background: true }
              : { range },
        };
      case "/api/v1/settings":
        return { method: "settings", input: {} };
      case "/api/v1/settings/import":
        return { method: "importPreview", input: {} };
      default:
        break;
    }
    const project = /^\/api\/v1\/projects\/([^/]+)$/u.exec(path);
    if (project?.[1] !== undefined) {
      return { method: "project", input: { projectId: decodeURIComponent(project[1]), range } };
    }
    const session = /^\/api\/v1\/sessions\/([^/]+)$/u.exec(path);
    if (session?.[1] !== undefined) {
      return { method: "session", input: { sessionId: decodeURIComponent(session[1]) } };
    }
    return groupedCallFor(parsed, range);
  }

  if (verb === "POST") {
    switch (path) {
      case "/api/v1/quota":
        return { method: "quota", input: { refresh: true } };
      case "/api/v1/settings/open":
        return { method: "openSettingsFile", input: {} };
      case "/api/v1/settings/import":
        return { method: "importApply", input: body };
      case "/api/v1/analytics/refresh":
        return { method: "analyticsRefresh", input: body };
      case "/api/v1/imported-history/delete":
        return { method: "deleteImportedHistory", input: body };
      default:
        return undefined;
    }
  }

  if (verb === "PUT") {
    if (path === "/api/v1/settings") return { method: "saveSettings", input: body };
    if (path === "/api/v1/visibility") return { method: "saveVisibility", input: body };
  }

  return undefined;
}

/**
 * One grouped analytics read, decoded from its URL.
 *
 * The collection names the entity's dimension, the trailing token the entity
 * itself, and `group` the dimension the rows are grouped by — omitted when it is
 * the opposite of the entity's, which is the default
 * (`./dashboard-client.ts:2483-2489`).
 */
function groupedCallFor(parsed: URL, range: string | null): BridgeCall | undefined {
  const match = /^\/api\/v1\/(models|providers)(?:\/([^/]+))?$/u.exec(parsed.pathname);
  if (match === null) return undefined;
  const entityDimension = match[1] === "models" ? "model" : "provider";
  const opposite = entityDimension === "model" ? "provider" : "model";
  const token = match[2];
  if (token === undefined) {
    // An unfiltered read: the collection's own dimension is the grouping.
    return { method: "groups", input: { range, dimension: entityDimension } };
  }
  const identity = decodeAnalyticsEntityToken(token);
  // A token that does not decode is not a query this dashboard makes; answering
  // it as an unfiltered read would widen what the user asked for.
  if (identity === undefined) return undefined;
  const group = parsed.searchParams.get("group");
  const dimension = group === "model" || group === "provider" ? group : opposite;
  return {
    method: "groups",
    input: { range, dimension, filter: { dimension: entityDimension, identity } },
  };
}

/**
 * The host's own page→window queue.
 *
 * `BRIDGE_INSTALL_JS` keeps at most 64 messages and 1 MiB of JSON and drops the
 * oldest when either bound is reached (`embeds/bridge.rs:180` at v2.6.4); the
 * host then drains at most 64 at a time, refusing a message whose UTF-8 length
 * exceeds 1 MiB alone or accumulated (`embeds/bridge.rs:283-289`).
 */
const HOST_QUEUE_MESSAGES = 64;
const HOST_QUEUE_BYTES = 1024 * 1024;

/**
 * How many requests may be on the wire at once.
 *
 * Half the host's queue, so a burst never fills it: `ready` sits in that queue
 * for the rest of the window's life and is the first thing an eviction would
 * take, and the remaining half is room for it and every control message the page
 * posts. A request is posted only when an answer frees a slot, so a burst waits
 * here — in this page's own unbounded array, which drops nothing — instead of in
 * a queue that evicts.
 */
const MAX_IN_FLIGHT = HOST_QUEUE_MESSAGES / 2;

/**
 * Room kept for `ready` and any control message beside the requests.
 *
 * `ready` is one short object (`{"protocol":...,"kind":"ready"}`, under 64
 * bytes), so 4 KiB is two orders of magnitude more than it needs. It exists
 * because the host's queue evicts by total bytes as well as by count
 * (`embeds/bridge.rs:180` at v2.6.4): a request that filled the queue to its
 * last byte would push `ready` out, and `ready` is the message the window half
 * needs to answer at all.
 */
const READY_RESERVE_BYTES = 4 * 1024;

/** The bytes requests may hold in the host's queue at once. */
const MAX_IN_FLIGHT_BYTES = HOST_QUEUE_BYTES - READY_RESERVE_BYTES;

/**
 * The largest serialized payload one request may be.
 *
 * The host's page-side queue refuses a message whose serialized JSON is over
 * 1 MiB and its drain measures the same cap in UTF-8 bytes
 * (`embeds/bridge.rs:180, 283-289` at v2.6.4). The two measurements differ for
 * non-ASCII text: `.length` counts UTF-16 code units, while the drain — the
 * comparison that actually decides — counts UTF-8 bytes, up to three per
 * character. Sizing on UTF-8 bytes is the stricter of the two.
 *
 * It is the in-flight budget rather than the host's whole cap: a request larger
 * than the budget could never be posted without evicting something, so it is
 * refused up front instead of waiting for a slot that never comes.
 */
const MAX_OUTBOUND_BYTES = MAX_IN_FLIGHT_BYTES;

/**
 * The UTF-8 byte length of a serialized payload.
 *
 * A UTF-16 code unit is never more than three UTF-8 bytes, and a surrogate pair
 * — one character — is four; `JSON.stringify` writes an unpaired surrogate as a
 * six-character `\uXXXX` escape, so the string measured here has no lone halves.
 * No `TextEncoder` dependency: this module is bundled for a page that may lack
 * nothing, but the count is one loop either way.
 */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** One request waiting for a free slot in the host's queue. */
interface Outbound {
  readonly message: EmbedBridgeRequest;
  /** The serialized size the flow control reserves, in UTF-8 bytes. */
  readonly bytes: number;
  /** Rejects the caller when this request can never be posted. */
  readonly refuse: (error: unknown) => void;
}

/**
 * The page's queue in front of the host's API.
 *
 * `window.opencode` appears on the host's ready sync, which can come before or
 * after this page's script runs: the document is written into `about:blank` by
 * one CDP evaluation (`embeds/mod.rs:307-320` at v2.6.4) and the bridge is
 * installed by another (`embeds/bridge.rs:147-180`). So a message posted at
 * mount may have nowhere to go yet. The page installs its own `postMessage`
 * first: the host's own `Object.assign(window.opencode || {}, { postMessage })`
 * (`bridge.rs:180`) overwrites it through the setter below, which is the signal
 * that the API exists — no timer and no polling.
 *
 * The same queue is the flow control (`MAX_IN_FLIGHT`): a request is posted when
 * there is a slot, and an answer frees one.
 */
const waiting: Outbound[] = [];
/** The request ids posted to the host and not yet answered, and their bytes. */
const posted = new Map<string, number>();
/** The sum of `posted`'s values, kept so release() does not walk the map. */
let postedBytes = 0;
let hostPost: ((payload: unknown) => unknown) | undefined;
let readySent = false;
let installed = false;

/** Posts one message into the window half, reporting whether it could be sent. */
function send(payload: unknown): boolean {
  const post = hostPost;
  if (post === undefined) return false;
  try {
    post(payload);
    return true;
  } catch {
    return false;
  }
}

/** Tells the window half that this page is listening, once, before anything else. */
function sendReady(): void {
  if (readySent || hostPost === undefined) return;
  // Only a ready the host accepted counts: a throwing post leaves it unsent so
  // the next release tries again.
  if (send({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" })) readySent = true;
}

/**
 * Posts as many waiting requests as the host's queue has room for.
 *
 * Both bounds are the host's own: at most `MAX_IN_FLIGHT` requests (half of its
 * 64-slot queue) and at most `MAX_IN_FLIGHT_BYTES` across them, which leaves the
 * reserve for `ready`. Nothing is posted before the host installs its function:
 * until then the queue has nowhere to drain to, and a request is refused only
 * when the host's own function throws.
 */
function release(): void {
  if (hostPost === undefined) return;
  while (posted.size < MAX_IN_FLIGHT && waiting.length > 0) {
    const next = waiting[0];
    if (next === undefined) return;
    if (postedBytes + next.bytes > MAX_IN_FLIGHT_BYTES) {
      // The head is larger than the free budget. It is never larger than the
      // whole budget (`MAX_OUTBOUND_BYTES`), so it goes once the in-flight ones
      // are answered; posting a later one first would reorder the page's reads.
      return;
    }
    waiting.shift();
    if (!send(next.message)) {
      // The host's own function threw: this request has nowhere to go.
      next.refuse(bridgeFailure("internal"));
      continue;
    }
    posted.set(next.message.id, next.bytes);
    postedBytes += next.bytes;
  }
}

/** Takes the host's own `postMessage` and releases what waited for it. */
function acceptHostPost(value: unknown): void {
  if (typeof value !== "function") return;
  hostPost = value as (payload: unknown) => unknown;
  // The handshake first: it is the one message that must never be evicted.
  sendReady();
  release();
}

/** The function this page exposes once the host's own is installed. */
function queueingPost(payload: unknown): void {
  send(payload);
}

function installBridgeQueue(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const holder = window as unknown as { opencode?: { postMessage?: unknown } };
  const existing = holder.opencode;
  if (existing !== undefined && typeof existing.postMessage === "function") {
    // The host installed before this script ran, and the transport already
    // attached its listener, so nothing has to wait.
    acceptHostPost(existing.postMessage.bind(existing));
    return;
  }
  const api: { postMessage?: unknown } = existing ?? {};
  Object.defineProperty(api, "postMessage", {
    configurable: true,
    enumerable: true,
    // Absent until the host installs its own, which is exactly what
    // `hasEmbedBridge` reports.
    get: () => (hostPost === undefined ? undefined : queueingPost),
    set: (value: unknown) => acceptHostPost(value),
  });
  if (existing === undefined) holder.opencode = api;
}

/** A controlled failure the page's own error class carries. */
function bridgeFailure(code: DashboardErrorCode): DashboardError {
  return new DashboardError(code, DASHBOARD_ERROR_STATUS[code], DASHBOARD_ERROR_MESSAGES[code]);
}

/**
 * The page's own deadlines, each a little past the window's host timeout
 * (`src/psychoscript/data/rpc.ts`): 15 s calls, other reads on the host's
 * default, heavy reads, which may wait for two others before their 180 s, and
 * the long writes, which have that 180 s and no queue.
 */
const PROMPT_DEADLINE_MS = 20_000;
const LIGHT_DEADLINE_MS = 75_000;
const HEAVY_DEADLINE_MS = 390_000;
const LONG_WRITE_DEADLINE_MS = 200_000;

function deadlineFor(method: string): number {
  if (EMBED_LONG_WRITE_METHODS.some((name) => name === method)) return LONG_WRITE_DEADLINE_MS;
  if (EMBED_PROMPT_METHODS.some((name) => name === method)) return PROMPT_DEADLINE_MS;
  if (EMBED_HEAVY_METHODS.some((name) => name === method)) return HEAVY_DEADLINE_MS;
  return LIGHT_DEADLINE_MS;
}

/** A retryable failure the page raises itself, with its own sentence. */
function pageFailure(message: string): DashboardError {
  return new DashboardError("internal", DASHBOARD_ERROR_STATUS.internal, message);
}

/** One request the page has not had an answer to. */
interface Waiter {
  resolve(response: Response): void;
  reject(error: unknown): void;
  /** A write is never dropped by a reset. */
  readonly write: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** What `embed-main.tsx` hands the client. */
export interface EmbedTransport {
  readonly fetchImpl: typeof fetch;
  readonly eventSourceFactory: (url: string) => EventSource;
  /** Rejects every read that is out or queued, so it can be asked again. */
  reset(): void;
  /** Drops every pending request and closes the page's stream. */
  dispose(): void;
}

/**
 * The part of `EventSource` the client uses.
 *
 * `createHttpDashboardClient` assigns `onopen`, `onerror` and `onmessage` on the
 * object its factory returned and calls `close` (`./dashboard-client.ts:2557-2575`),
 * so the stream the page listens on is the same object it hands out.
 */
interface EmbedStream {
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  close(): void;
}

/** A JSON response body, as the loopback surface would have sent it. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body ?? null), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function isMessage(value: unknown): value is EmbedBridgeMessage {
  return typeof value === "object" && value !== null && "kind" in value && "protocol" in value;
}

/** One body being reassembled, and the count the window half promised. */
interface Buffered {
  readonly total: number;
  readonly parts: Array<string | undefined>;
}

/**
 * One packed body back into a value: base64 text, gzip, then JSON.
 *
 * The window half sends `embedRead`'s answer as one opaque string and never
 * parses it (`src/psychoscript/embed/relay.ts`); this is the one place it
 * becomes a value again. Every step rejects on bad input — base64 that is not,
 * a stream that is corrupt or short, text that is not JSON — and the caller
 * reports that as the broken answer it is.
 */
async function unpackPacked(data: string): Promise<unknown> {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);

  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const written = (async () => {
    await writer.write(bytes);
    await writer.close();
  })();
  // A reader failure rejects the writer's promise too; the reader is where it
  // is reported, so it must not also surface as unhandled.
  written.catch(() => undefined);

  const value = (await new Response(stream.readable).json()) as unknown;
  await written;
  return value;
}

/**
 * The live transport: one request map, one listener, one stream.
 *
 * Requests are correlated by an id the page mints; the answers may arrive in any
 * order, and the one for an unknown id is dropped rather than delivered to
 * another caller. Every request has a deadline (`deadlineFor`): an answer that
 * never comes rejects its caller and frees its slot, and one that arrives later
 * is dropped. A request that can never be sent at all is refused at once.
 */
export function createEmbedTransport(): EmbedTransport {
  const pending = new Map<string, Waiter>();
  const chunks = new Map<string, Buffered>();
  /**
   * Answers whose packed body is still inflating.
   *
   * They left `pending` when the final message arrived, but the caller is not
   * answered until the body is decoded: keeping them here is what lets
   * `dispose` reject one mid-inflate instead of leaving it to resolve after the
   * page was closed.
   */
  const decoding = new Map<string, { reject(error: unknown): void }>();
  const streams = new Set<EmbedStream>();
  let sequence = 0;

  /**
   * Releases one request: its waiter, its buffer and its slot in the host queue.
   *
   * Releasing the slot is what lets the next queued request go, so every path
   * that settles or refuses a request ends here.
   */
  function finish(id: string): Waiter | undefined {
    const waiter = pending.get(id);
    clearTimeout(waiter?.timer);
    pending.delete(id);
    chunks.delete(id);
    postedBytes -= posted.get(id) ?? 0;
    posted.delete(id);
    release();
    return waiter;
  }

  /** Gives up on one request, whether it was posted or still queued. */
  function abandon(id: string, error: DashboardError): void {
    const queued = waiting.findIndex((next) => next.message.id === id);
    if (queued >= 0) waiting.splice(queued, 1);
    finish(id)?.reject(error);
  }

  /** Refuses one request whose answer cannot be reconstructed. */
  function fail(id: string): void {
    const waiter = finish(id);
    waiter?.reject(bridgeFailure("internal"));
  }

  /** Hands one decoded body to its waiter, or the failure its status means. */
  function handOver(
    waiter: { resolve(response: Response): void; reject(error: unknown): void },
    status: number,
    body: unknown,
  ): void {
    if (status === 0) {
      // What a dead loopback server raises: the client turns it into a failed read.
      waiter.reject(new TypeError("The dashboard bridge is not connected"));
      return;
    }
    if (status < 200 || status > 599) {
      waiter.reject(new TypeError(`The dashboard bridge answered ${status}`));
      return;
    }
    waiter.resolve(jsonResponse(status, body));
  }

  function settle(message: EmbedBridgeMessage): void {
    if (message.kind === "chunk") {
      // Only a request this page is waiting for can carry chunks: an id it never
      // minted is not its own, and one already answered has no body left to
      // finish.
      if (!pending.has(message.id)) {
        chunks.delete(message.id);
        return;
      }
      const total = message.total;
      const index = message.index;
      if (
        !Number.isInteger(total) ||
        total <= 0 ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= total ||
        typeof message.part !== "string"
      ) {
        fail(message.id);
        return;
      }
      const buffered = chunks.get(message.id);
      if (buffered === undefined) {
        // A sparse array: a body arrives in order today, but an out-of-order
        // index costs nothing to place and the count is what decides.
        const parts: Array<string | undefined> = [];
        parts[index] = message.part;
        chunks.set(message.id, { total, parts });
        return;
      }
      if (buffered.total !== total || buffered.parts[index] !== undefined) {
        // A body split two different ways, or the same index twice, is not an
        // answer this page can join faithfully.
        fail(message.id);
        return;
      }
      buffered.parts[index] = message.part;
      return;
    }
    if (message.kind === "response") {
      const waitingChunks = chunks.get(message.id);
      const waiter = finish(message.id);
      if (waiter === undefined) return;
      if (waitingChunks !== undefined && message.chunks === undefined) {
        // Parts arrived but the final answer does not say how many: the body
        // was never terminated, so it is refused rather than half-read.
        waiter.reject(bridgeFailure("internal"));
        return;
      }
      if (message.chunks !== undefined) {
        // A successful answer: join the parts the window half sent, then
        // inflate the packed text they spell.
        //
        // No byte ceiling is checked here, and none should be: a body's size is
        // already bounded by the number of requests that may be in flight
        // (`MAX_IN_FLIGHT`) and by the host's own 1 MiB cap on every message it
        // carries (`embeds/bridge.rs:40`). A second, page-side limit would only
        // refuse bodies the server legitimately produced.
        if (waitingChunks === undefined || waitingChunks.total !== message.chunks) {
          waiter.reject(bridgeFailure("internal"));
          return;
        }
        const parts: string[] = [];
        for (let index = 0; index < waitingChunks.total; index += 1) {
          const part = waitingChunks.parts[index];
          if (part === undefined) {
            // A gap: this answer was never completed.
            waiter.reject(bridgeFailure("internal"));
            return;
          }
          parts.push(part);
        }
        decoding.set(message.id, waiter);
        unpackPacked(parts.join("")).then(
          (body) => {
            // A disposed page removed it: its waiter was already rejected.
            if (!decoding.delete(message.id)) return;
            handOver(waiter, message.status, body);
          },
          () => {
            if (!decoding.delete(message.id)) return;
            waiter.reject(bridgeFailure("internal"));
          },
        );
        return;
      }
      handOver(waiter, message.status, message.body);
      return;
    }
    if (message.kind === "event") {
      const data = JSON.stringify(message.event);
      for (const stream of [...streams]) {
        stream.onmessage?.({ data } as MessageEvent);
      }
      return;
    }
    if (message.kind === "navigate") {
      if (typeof message.path === "string") deliverNavigate(message.path);
      return;
    }
    if (message.kind === "connection") {
      const event = new Event(message.connected ? "open" : "error");
      for (const stream of [...streams]) {
        if (message.connected) stream.onopen?.(event);
        else stream.onerror?.(event);
      }
    }
    // Every other kind is dropped: the page is fixed dark and ignores `theme`,
    // and a kind this page does not know yet is a newer window half's, which
    // must never break an older page.
  }

  function receive(event: Event): void {
    const detail = (event as EmbedMessageEvent).detail;
    if (isMessage(detail) && detail.protocol === EMBED_BRIDGE_PROTOCOL) settle(detail);
  }

  const listener = (event: Event) => {
    receive(event);
  };
  window.addEventListener("opencode:message", listener);
  // After the listener: the handshake this may send is only useful to a page
  // that can already hear the answer.
  installBridgeQueue();

  /** Queues one request, or reports why it can never be answered. */
  function postRequest(message: EmbedBridgeRequest, refuse: (error: unknown) => void): void {
    let text: string;
    try {
      text = JSON.stringify(message);
    } catch {
      // The request cannot be serialized, so nothing would arrive.
      refuse(bridgeFailure("bad-request"));
      return;
    }
    const bytes = utf8Bytes(text);
    if (bytes > MAX_OUTBOUND_BYTES) {
      refuse(bridgeFailure("bad-request"));
      return;
    }
    waiting.push({ message, bytes, refuse });
    release();
  }

  return {
    fetchImpl(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const call = bridgeCallFor(url, init);
      if (call === undefined) {
        return Promise.resolve(
          jsonResponse(404, { error: { code: "not-found", message: "Not found" } }),
        );
      }
      if ("view" in call) {
        // The window holds both scopes for its whole life
        // (`src/psychoscript/data/index.ts:313-315`), so the advisory is already
        // true.
        return Promise.resolve(jsonResponse(200, { scope: call.view }));
      }
      sequence += 1;
      const id = `embed-${sequence}`;
      const answer = new Promise<Response>((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          write: EMBED_WRITE_METHODS.some((name) => name === call.method),
        };
        waiter.timer = setTimeout(
          () => abandon(id, pageFailure("OpenCode did not answer in time. Retry.")),
          deadlineFor(call.method),
        );
        pending.set(id, waiter);
      });
      postRequest(
        {
          protocol: EMBED_BRIDGE_PROTOCOL,
          kind: "request",
          id,
          method: call.method,
          ...(call.input === undefined ? {} : { input: call.input }),
        },
        (error) => {
          const waiter = pending.get(id);
          clearTimeout(waiter?.timer);
          pending.delete(id);
          postedBytes -= posted.get(id) ?? 0;
          posted.delete(id);
          waiter?.reject(error);
        },
      );
      return answer;
    },

    eventSourceFactory(_url: string): EventSource {
      const stream: EmbedStream = {
        onopen: null,
        onerror: null,
        onmessage: null,
        close() {
          streams.delete(stream);
        },
      };
      streams.add(stream);
      // SAFETY: the client uses `onopen`, `onerror`, `onmessage` and `close` and
      // nothing else of the object this factory returns (`:2557-2575`); the rest
      // of the DOM type describes a browser connection this page does not open.
      return stream as unknown as EventSource;
    },

    reset() {
      const reads = [...pending].flatMap(([id, waiter]) => (waiter.write ? [] : [id]));
      // Out of the queue first, so a freed slot never posts one of them.
      for (let index = waiting.length - 1; index >= 0; index -= 1) {
        if (reads.includes(waiting[index]?.message.id ?? "")) waiting.splice(index, 1);
      }
      // Before any slot is freed: the window drops its queue ahead of new reads.
      send({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "reset" });
      for (const id of reads) abandon(id, pageFailure("This request was replaced by a refresh."));
    },

    dispose() {
      window.removeEventListener("opencode:message", listener);
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new TypeError("The dashboard bridge was closed"));
      }
      pending.clear();
      chunks.clear();
      for (const waiter of decoding.values()) {
        waiter.reject(new TypeError("The dashboard bridge was closed"));
      }
      decoding.clear();
      posted.clear();
      postedBytes = 0;
      for (const next of waiting) {
        next.refuse(new TypeError("The dashboard bridge was closed"));
      }
      waiting.length = 0;
      streams.clear();
    },
  };
}
