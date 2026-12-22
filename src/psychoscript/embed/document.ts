/**
 * The window half's read of the page it embeds.
 *
 * The document itself is a build artifact of this package, served by the
 * plugin's own RPC (`embedDocument`, `src/rpc.ts`) and fetched before the embed
 * is created. It is not in this bundle: the window VM cannot read its own plugin
 * folder — the one read it offers is confined to the plugin's data directory
 * (`api.md` v2.6.4:400) — and a folder may hold one script, this entry
 * (`scripts/verify-psychoscript-bundle.mjs:565-579`). Shipping the page inside
 * `init.js` would also have meant parsing a second megabyte at every window open.
 *
 * This module only turns the host's answer into the payload. It is the same
 * `{ output }` envelope every other dashboard call is read through
 * (`../../contracts/rpc-response.ts`): `Server.RpcAsync` resolves for a refused
 * connection and a server error alike, so an answer is data only when it is a
 * 2xx carrying exactly that envelope, and the payload must be a document with
 * an identity. The identity is not compared here: `../embed/host.ts` checks the
 * bridge protocol the document itself states.
 */

import {
  type EmbedDocumentPayload,
  isEmbedDocumentPayload,
} from "../../contracts/embed-document.js";
import { decodeRpcOutput } from "../../contracts/rpc-response.js";

/**
 * The document one `embedDocument` answer carries, or a failure worth a
 * warning.
 *
 * The thrown sentence names the step, never the host's wording: the notice the
 * window writes is the same whichever way the read failed, and a host message
 * could carry a path from the machine that answered.
 */
export function embedDocumentFrom(response: ServerResponse): EmbedDocumentPayload {
  if (response.ok !== true || response.status < 200 || response.status > 299) {
    throw new Error("The dashboard document was not answered");
  }
  const decoded = decodeRpcOutput(response.json);
  if (decoded.kind !== "output" || !isEmbedDocumentPayload(decoded.output)) {
    throw new Error("The dashboard document answer is not a document");
  }
  return decoded.output;
}
