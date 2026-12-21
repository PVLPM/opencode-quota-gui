import { decodeAnalyticsEntityToken } from "../contracts/analytics-entity";
import {
  DASHBOARD_ERROR_MESSAGES,
  DASHBOARD_ERROR_STATUS,
  type DashboardErrorCode,
} from "../contracts/dashboard-errors";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeInbound,
  type EmbedBridgeMessage,
  type EmbedBridgeRequest,
} from "../contracts/embed-bridge-protocol";
import { type ActiveViewScope, DashboardError } from "./dashboard-client";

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
 * Two host behaviours shape the live half:
 *
 * - `window.opencode` is installed on a *later* ready sync than the document the
 *   host wrote (`embeds/poll.rs:320-363`, `embeds/bridge.rs:147-180` at v2.6.4),
 *   so at mount there may be no API to post to. Outgoing messages wait in a
 *   queue that the install drains, and the page then posts `ready` so the window
 *   half knows a listener exists and answers with the state it already holds.
 * - A payload over 1 MiB is dropped by the in-page queue
 *   (`embeds/bridge.rs:180`), so a request that large is refused here instead of
 *   waiting for an answer that cannot come, and an answer that arrives in
 *   `{ kind: "chunk" }` pieces is joined before it is decoded.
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
 * The page's queue in front of the host's API.
 *
 * `window.opencode` appears on the host's ready sync, which can come before or
 * after this page's script runs: the document is written into `about:blank` by
 * one CDP evaluation (`embeds/mod.rs:307-320` at v2.6.4) and the bridge is
 * installed by another (`embeds/bridge.rs:147-180`). So a message posted at
 * mount may have nowhere to go yet. The page installs its own `postMessage`
 * first: it queues, and the host's own `Object.assign(window.opencode || {}, {
 * postMessage })` (`bridge.rs:180`) overwrites it through the setter below,
 * which is the signal that the API exists — no timer and no polling.
 */
const queued: EmbedBridgeInbound[] = [];
let hostPost: ((payload: unknown) => unknown) | undefined;
let readySent = false;
let installed = false;

/** Posts one message into the window half, or keeps it until there is one. */
function deliver(message: EmbedBridgeInbound): void {
  const post = hostPost;
  if (post === undefined) {
    queued.push(message);
    return;
  }
  post(message);
}

/** Tells the window half that this page is listening, once. */
function sendReady(): void {
  if (readySent) return;
  readySent = true;
  deliver({ protocol: EMBED_BRIDGE_PROTOCOL, kind: "ready" });
}

/** Takes the host's own `postMessage` and releases everything that waited for it. */
function acceptHostPost(value: unknown): void {
  if (typeof value !== "function") return;
  hostPost = value as (payload: unknown) => unknown;
  sendReady();
  while (queued.length > 0 && hostPost !== undefined) {
    const next = queued.shift();
    if (next !== undefined) hostPost(next);
  }
}

/** The function this page exposes while the host's own is missing. */
function queueingPost(payload: unknown): void {
  deliver(payload as EmbedBridgeInbound);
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
 * The largest payload the page's own bridge accepts.
 *
 * `BRIDGE_INSTALL_JS` drops any message whose serialized JSON is over 1 MiB and
 * keeps at most 1 MiB across its 64-slot queue
 * (`packages/desktop/apps/desktop/src/plugin_host/native/embeds/bridge.rs:180` at
 * v2.6.4). A message over that cap would vanish, so it is refused here instead.
 */
const MAX_OUTBOUND_CHARS = 1024 * 1024;

/** What `embed-main.tsx` hands the client. */
export interface EmbedTransport {
  readonly fetchImpl: typeof fetch;
  readonly eventSourceFactory: (url: string) => EventSource;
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

/**
 * The live transport: one request map, one listener, one stream.
 *
 * Requests are correlated by an id the page mints; the answers may arrive in any
 * order, and the one for an unknown id is dropped rather than delivered to
 * another caller. No timer is involved: an answer that never comes leaves its
 * caller pending, exactly as a `fetch` to a server that stopped answering does —
 * but a request that can never be sent at all is refused at once with the
 * dashboard's own error instead.
 */
export function createEmbedTransport(): EmbedTransport {
  const pending = new Map<
    string,
    { resolve(response: Response): void; reject(error: unknown): void }
  >();
  /** Bodies being reassembled from `chunk` messages, by request id. */
  const chunks = new Map<string, string[]>();
  const streams = new Set<EmbedStream>();
  let sequence = 0;

  function settle(message: EmbedBridgeMessage): void {
    if (message.kind === "chunk") {
      const buffer = chunks.get(message.id) ?? [];
      // The window half posts the parts in order; a gap would join a body in
      // the wrong shape, so the buffer is dropped and the answer that follows
      // is refused.
      if (
        !Number.isInteger(message.index) ||
        !Number.isInteger(message.total) ||
        message.total <= 0 ||
        message.index !== buffer.length ||
        typeof message.part !== "string"
      ) {
        chunks.delete(message.id);
        return;
      }
      buffer.push(message.part);
      chunks.set(message.id, buffer);
      return;
    }
    if (message.kind === "response") {
      const waiter = pending.get(message.id);
      const buffered = chunks.get(message.id);
      chunks.delete(message.id);
      if (waiter === undefined) return;
      pending.delete(message.id);
      let body = message.body;
      if (message.chunks !== undefined) {
        // The body did not fit in one host message: join the parts the window
        // half sent, in order, and decode the JSON they spell.
        if (buffered === undefined || buffered.length !== message.chunks) {
          waiter.reject(bridgeFailure("internal"));
          return;
        }
        try {
          body = JSON.parse(buffered.join("")) as unknown;
        } catch {
          waiter.reject(bridgeFailure("internal"));
          return;
        }
      }
      if (message.status === 0) {
        // What a dead loopback server raises: the client turns it into a failed read.
        waiter.reject(new TypeError("The dashboard bridge is not connected"));
        return;
      }
      if (message.status < 200 || message.status > 599) {
        waiter.reject(new TypeError(`The dashboard bridge answered ${message.status}`));
        return;
      }
      waiter.resolve(jsonResponse(message.status, body));
      return;
    }
    if (message.kind === "event") {
      const data = JSON.stringify(message.event);
      for (const stream of [...streams]) {
        stream.onmessage?.({ data } as MessageEvent);
      }
      return;
    }
    const event = new Event(message.connected ? "open" : "error");
    for (const stream of [...streams]) {
      if (message.connected) stream.onopen?.(event);
      else stream.onerror?.(event);
    }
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

  /** Posts one request, or reports why it can never be answered. */
  function postRequest(message: EmbedBridgeRequest, refuse: (error: unknown) => void): void {
    let text: string;
    try {
      text = JSON.stringify(message);
    } catch {
      // The request cannot be serialized, so nothing would arrive.
      refuse(bridgeFailure("bad-request"));
      return;
    }
    if (text.length > MAX_OUTBOUND_CHARS) {
      refuse(bridgeFailure("bad-request"));
      return;
    }
    try {
      deliver(message);
    } catch {
      refuse(bridgeFailure("internal"));
    }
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
        pending.set(id, { resolve, reject });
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
          pending.delete(id);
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

    dispose() {
      window.removeEventListener("opencode:message", listener);
      for (const waiter of pending.values()) {
        waiter.reject(new TypeError("The dashboard bridge was closed"));
      }
      pending.clear();
      chunks.clear();
      streams.clear();
    },
  };
}
