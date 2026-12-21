import { decodeAnalyticsEntityToken } from "../contracts/analytics-entity";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeMessage,
  type EmbedBridgeRequest,
} from "../contracts/embed-bridge-protocol";
import type { ActiveViewScope } from "./dashboard-client";

/**
 * The dashboard's transport inside the plugin's embed.
 *
 * The page is the same dashboard the browser serves (`main.tsx`), rendered in
 * the host's isolated embed context. That context has no origin to fetch from
 * and no cookie or credential of its own, so its reads go through the plugin
 * window instead: one `window.opencode.postMessage` per request, one
 * `opencode:message` CustomEvent per answer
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

/** What `main.tsx` hands the client when the page is an embed. */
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
 * caller pending, exactly as a `fetch` to a server that stopped answering does.
 */
export function createEmbedTransport(): EmbedTransport {
  const pending = new Map<
    string,
    { resolve(response: Response): void; reject(error: unknown): void }
  >();
  const streams = new Set<EmbedStream>();
  let sequence = 0;

  function post(message: EmbedBridgeRequest): void {
    embedWindow()?.opencode?.postMessage?.(message);
  }

  function settle(message: EmbedBridgeMessage): void {
    if (message.kind === "response") {
      const waiter = pending.get(message.id);
      if (waiter === undefined) return;
      pending.delete(message.id);
      if (message.status === 0) {
        // What a dead loopback server raises: the client turns it into a failed read.
        waiter.reject(new TypeError("The dashboard bridge is not connected"));
        return;
      }
      if (message.status < 200 || message.status > 599) {
        waiter.reject(new TypeError(`The dashboard bridge answered ${message.status}`));
        return;
      }
      waiter.resolve(jsonResponse(message.status, message.body));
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
        // (`src/psychoscript/data/index.ts:289`), so the advisory is already true.
        return Promise.resolve(jsonResponse(200, { scope: call.view }));
      }
      sequence += 1;
      const id = `embed-${sequence}`;
      const answer = new Promise<Response>((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
      post({
        protocol: EMBED_BRIDGE_PROTOCOL,
        kind: "request",
        id,
        method: call.method,
        ...(call.input === undefined ? {} : { input: call.input }),
      });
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
      streams.clear();
    },
  };
}
