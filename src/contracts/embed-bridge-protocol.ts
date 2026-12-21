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

/** The one protocol version both halves speak; a mismatch is dropped. */
export const EMBED_BRIDGE_PROTOCOL = 1;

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
 * `chunks` is set when the body was too large for one message and was sent as
 * that many `EmbedBridgeChunk` messages immediately before this one; `body` is
 * then absent and the page joins the parts.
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
 * One piece of a response body that did not fit in one message.
 *
 * The host caps a payload at 1 MiB of JSON
 * (`packages/desktop/apps/desktop/src/plugin_host/native/embeds/bridge.rs:39-40`
 * at v2.6.4) and refuses a larger one with `false`, so the window half splits
 * the body's JSON text and the page joins `part` in `index` order before
 * decoding the answer.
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
 * The app's colour scheme, as the window resolved it.
 *
 * `color-scheme` does not change `prefers-color-scheme` media queries: declaring
 * it only tells the engine which scheme native controls and the canvas use.
 * `@opencode/ui` still picks its palette with
 * `@media (prefers-color-scheme: dark)` (`node_modules/@opencode/ui/src/styles/theme.css:361-365`),
 * which inside an embed follows the operating system — so a light OS with a dark
 * app painted light library controls on a dark dashboard. Declaring
 * `color-scheme` was never going to fix that.
 *
 * So the window sends the scheme `Theme.IsDark()` reports
 * (`opencode.d.ts:12636`, `api.md` v2.6.4:368) and the page carries it as
 * `data-color-scheme` on its root, which is the attribute the library's v2
 * tokens already answer (`styles/tokens/theme.css:259-261, 385-387`) and the one
 * the embed's own fallback stylesheet is written against
 * (`scripts/build-embed-theme.mjs`). Sent once at the page's `ready` and again on
 * `Theme.Changed`.
 */
export interface EmbedBridgeTheme {
  readonly protocol: typeof EMBED_BRIDGE_PROTOCOL;
  readonly kind: "theme";
  readonly dark: boolean;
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

/** Everything the page posts into the window half. */
export type EmbedBridgeInbound = EmbedBridgeRequest | EmbedBridgeReady;

/** Everything the window half posts into the page. */
export type EmbedBridgeMessage =
  | EmbedBridgeResponse
  | EmbedBridgeChunk
  | EmbedBridgeEvent
  | EmbedBridgeConnection
  | EmbedBridgeTheme;
