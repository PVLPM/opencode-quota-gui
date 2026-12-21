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
 * failure (`src/ui/dashboard-client.ts:2332-2356`). The RPC's own failure shape
 * is a `RpcError` carrying `{ type, message, data? }` with status 400 and 500
 * (`packages/protocol/src/errors.ts` at v2.6.4), so `type` becomes `code` and
 * `data` becomes `details` — the same fixed vocabulary `src/gui/rpc.ts:234-247`
 * put there.
 */

import { DASHBOARD_RPC_ID } from "../../contracts/dashboard.js";
import {
  EMBED_BRIDGE_PROTOCOL,
  type EmbedBridgeResponse,
} from "../../contracts/embed-bridge-protocol.js";
import { type DashboardRpcRequest, type DataReadMethod, requestOptions } from "../data/rpc.js";

/**
 * Every method the embedded page may ask for.
 *
 * It is the read/write surface of `DashboardDataSource`
 * (`src/contracts/dashboard.ts:920-963`), which is what the page calls: one
 * method per member, with the same input. The three members it leaves out are
 * window-level, not page-level: `watch` is held by the window for its whole life
 * (`../data/index.ts:289`), `subscribe` is pushed to the page as events, and
 * `diagnostics`/`cacheObserverHistory` are read by the native panel alone.
 */
export const RELAY_METHODS: readonly DataReadMethod[] = [
  "health",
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

/** What the relay hands back when it refuses a request of its own accord. */
const BAD_REQUEST = "bad-request";
const BAD_REQUEST_MESSAGE = "The embedded dashboard sent a request this plugin does not relay";

export interface EmbedRelayOptions {
  /** The host call the native layer makes too: `Server.RpcAsync` narrowed. */
  readonly request: DashboardRpcRequest;
  /** Posts one answer into the page; the host's `Embeds.PostMessage`. */
  readonly post: (message: EmbedBridgeResponse) => void;
}

export interface EmbedRelay {
  /** Takes one payload the page posted, and answers it. */
  receive(payload: unknown): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One field of the RPC's failure body, when it carries that field as text. */
function textField(value: unknown, field: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const entry = value[field];
  return typeof entry === "string" && entry.length > 0 ? entry : undefined;
}

/**
 * The failure body the page's decoder reads.
 *
 * `response.json` is the RPC route's `RpcError` when the host serialised one.
 * Everything it does not say keeps `internal`: a transport failure has no code
 * of its own, and the page's own fallback is the same code
 * (`src/ui/dashboard-client.ts:2333-2338`).
 */
function failureBody(status: number, failure: { readonly text?: string; readonly json?: unknown }) {
  const code = textField(failure.json, "type") ?? "internal";
  const message = textField(failure.json, "message") ?? failure.text ?? "Internal dashboard error";
  const details = isRecord(failure.json) ? failure.json.data : undefined;
  return {
    error: {
      code,
      message,
      ...(isRecord(details) ? { details } : {}),
      ...(status === 0 ? { unreachable: true } : {}),
    },
  };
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
  /** The refusal the page reads as its own 400 for a malformed request. */
  const badRequest = (id: string) =>
    options.post(answer(id, 400, refusal(BAD_REQUEST, BAD_REQUEST_MESSAGE)));

  async function relay(id: string, method: string, input: unknown): Promise<void> {
    let response: ServerResponse;
    try {
      response = await options.request(
        DASHBOARD_RPC_ID,
        method,
        input,
        requestOptions(method as DataReadMethod, undefined),
      );
    } catch (error) {
      // A rejection is a transport defect the contract says cannot happen; the
      // page is told exactly what a dead loopback dashboard tells it, a status 0.
      options.post(
        answer(id, 0, failureBody(0, { text: error instanceof Error ? error.message : undefined })),
      );
      return;
    }
    if (response.ok === true && response.json !== null && response.json !== undefined) {
      options.post(answer(id, response.status, response.json));
      return;
    }
    if (response.ok === true) {
      // A 2xx with no JSON body carries nothing to present; the HTTP surface
      // never answers one, and the page's decoders would fail on `null`.
      options.post(
        answer(id, 500, failureBody(500, { text: `${method}: the answer carried no JSON body` })),
      );
      return;
    }
    options.post(
      answer(
        id,
        response.status,
        failureBody(response.status, {
          text: response.error,
          json: response.json,
        }),
      ),
    );
  }

  return {
    receive(payload: unknown): void {
      if (!isRecord(payload)) return;
      if (payload.protocol !== EMBED_BRIDGE_PROTOCOL || payload.kind !== "request") return;
      const id = typeof payload.id === "string" && payload.id.length > 0 ? payload.id : undefined;
      // Nothing correlates an answer without an id, and answering one would be a
      // message the page never asked for.
      if (id === undefined) return;
      const method = typeof payload.method === "string" ? payload.method : "";
      if (!RELAY_METHODS.includes(method as DataReadMethod)) {
        badRequest(id);
        return;
      }
      void relay(id, method, payload.input);
    },
  };
}
