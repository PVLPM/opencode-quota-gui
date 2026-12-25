/**
 * The wire protocol between the embedded dashboard page and the plugin window.
 *
 * Two halves that never share a realm speak it: the page runs in the host's
 * isolated embed context (`Embeds.CreateAsync({ html })`), the window half runs
 * in the Psychoscript VM. Neither can call the other directly, so the host
 * carries JSON both ways — the page through `window.opencode.postMessage`
 * (`Embeds.Message`, `opencode.d.ts:13542-13546`), the window half through
 * `Embeds.PostMessage` (`opencode.d.ts:13530-13534`), which arrives in the page
 * as an `opencode:message` CustomEvent.
 *
 * It lives in the contract layer because both sides import it and that is the
 * one folder both may read: the page's bundle reaches `src/ui`, `src/contracts`
 * and the library and nothing else (`tests/gui.import-graph.test.ts:118-142`),
 * and the window half may not reach `src/ui`, `src/gui` or `src/lib`
 * (`tests/psychoscript.data-boundary.test.ts:168-182`). Only shapes and one
 * version literal are here, so either side can load it without pulling the
 * other's world in.
 *
 * A request names a method of the plugin's own dashboard RPC and carries the
 * input that method declares; a response carries the HTTP status the page would
 * have seen from the loopback dashboard (`src/gui/server.ts`), so the page's
 * existing decoders and error classes keep working unchanged. Nothing else is
 * relayed: the window half decides which methods exist and which options a call
 * gets (`src/psychoscript/embed/relay.ts`).
 */

/**
 * The one protocol version both halves speak; a mismatch is dropped.
 *
 * Version 3 carries successful answers as packed text: the window half sends
 * `embedRead`'s gzip-base64 output as chunk messages the page inflates, so a
 * large answer never crosses the VM as a JSON tree. The document states the
 * number in a `<meta name="opencode-quota-embed-protocol">` so the window half
 * can read a page's version before creating the embed.
 */
export const EMBED_BRIDGE_PROTOCOL = 3;

/** One dashboard method the page asks the window half to call. */
export interface EmbedBridgeRequest {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "request";
  /** Correlates the answer; the page keeps its own map of ids. */
  readonly id: string;
  /** A method name the relay's own allowlist contains. */
  readonly method: string;
  /** The method's declared input, already shaped by the page's caller. */
  readonly input?: unknown;
}

/**
 * One answer to one request.
 *
 * `status` is the HTTP status the loopback dashboard would have sent: `0` is
 * "nothing answered", which the page turns into the same rejection a failed
 * `fetch` raises. `body` is that response's JSON body — a decoded DTO on
 * success, `{ error: { code, message, details? } }` on failure, which is the
 * envelope `src/ui/dashboard-client.ts:2332-2356` reads.
 *
 * `chunks` is set on a successful answer: its packed text (`embed-read.ts`) was
 * sent as that many `EmbedBridgeChunk` messages immediately before this one;
 * `body` is then absent and the page joins and inflates the parts.
 */
export interface EmbedBridgeResponse {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "response";
  readonly id: string;
  readonly status: number;
  readonly body?: unknown;
  readonly chunks?: number;
}

/**
 * One piece of a packed answer.
 *
 * The host caps a payload at 1 MiB of JSON
 * (`packages/desktop/apps/desktop/src/plugin_host/native/embeds/bridge.rs:39-40`
 * at v2.6.4) and refuses a larger one with `false`, so the window half splits
 * the base64 text and the page joins `part` in `index` order before inflating
 * the answer.
 */
export interface EmbedBridgeChunk {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "chunk";
  readonly id: string;
  readonly index: number;
  readonly total: number;
  readonly part: string;
}

/**
 * One invalidation, forwarded as it happens.
 *
 * The loopback dashboard streams these over SSE (`src/gui/sse.ts`); the window
 * half already receives the same events from the server
 * (`src/psychoscript/data/events.ts:40`) and hands them on, so the page's
 * `subscribe` sees the same `{ topic, at, scope? }` payloads.
 */
export interface EmbedBridgeEvent {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "event";
  readonly event: unknown;
}

/** The window's event connection going up or down, as the page's stream would report it. */
export interface EmbedBridgeConnection {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "connection";
  readonly connected: boolean;
}

/**
 * A route the window wants the page to open, such as the session a cache row
 * names.
 *
 * The page applies it through its own `parseLocation` and `navigate`, so the
 * path is the same canonical form its links use (`/session/<id>`, `/quota`).
 * One that arrives before the page can apply it is kept and applied at mount.
 */
export interface EmbedBridgeNavigate {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "navigate";
  readonly path: string;
}

/**
 * The window's own version, sent once the page is ready.
 *
 * The page cannot read the installed package; the settings view shows this
 * where 1.4.0 showed the Desktop build's version.
 */
export interface EmbedBridgeHost {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "host";
  readonly version: string;
}

/**
 * Text the page wants on the system clipboard.
 *
 * A page in an embed has no trusted origin, so the host refuses its clipboard
 * writes; the page posts this instead and the window half copies it with
 * `System.CopyText`.
 */
export interface EmbedBridgeCopy {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "copy";
  readonly text: string;
}

/**
 * The page's half of the handshake, posted once its message listener is
 * attached and `window.opencode` exists.
 *
 * Neither side can assume the other is listening: the host installs
 * `window.opencode` on a later ready sync than the document it wrote
 * (`embeds/poll.rs:320-363`, `embeds/bridge.rs:147-180` at v2.6.4), and a
 * message the host posts before the page's listener exists is delivered to a
 * page that drops it. So the page says it is listening, and the host answers
 * with the state it already holds.
 */
export interface EmbedBridgeReady {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "ready";
}

/**
 * The page gave up on every read it had out: the window half drops the heavy
 * reads still waiting for their turn. Running ones are left to finish. A window
 * half that does not know the kind ignores it, so the version stays.
 */
export interface EmbedBridgeReset {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "reset";
}

/** Everything the page posts into the window half. */
export type EmbedBridgeInbound =
  | EmbedBridgeRequest
  | EmbedBridgeReady
  | EmbedBridgeCopy
  | EmbedBridgeReset;

/** Everything the window half posts into the page. */
export type EmbedBridgeMessage =
  | EmbedBridgeResponse
  | EmbedBridgeChunk
  | EmbedBridgeEvent
  | EmbedBridgeConnection
  | EmbedBridgeNavigate
  | EmbedBridgeHost;
