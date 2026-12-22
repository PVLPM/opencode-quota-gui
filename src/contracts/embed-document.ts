/**
 * The page the panel embeds, as the server hands it to the window half.
 *
 * The embed is a whole HTML document the window passes to
 * `Embeds.CreateAsync({ html })` (`opencode.d.ts:11269-11290`), and the window
 * VM cannot read its own plugin folder to get it: the two documented reads are
 * confined to `PluginDataDir` and the active workspace
 * (`api.md` v2.6.4:400, 442), and the folder may hold one script, this entry
 * (`scripts/verify-psychoscript-bundle.mjs:565-579`). So the document is served
 * by the plugin's own RPC — a fixed, input-free method — and fetched by the
 * window half before it creates the embed.
 *
 * The answer carries the build that produced the document, and the document
 * itself states the bridge protocol it speaks. The window half checks the
 * protocol before it creates the embed: two halves that disagree about it
 * cannot exchange a single message, and a page from another build would fail
 * somewhere far from here. A page of the same protocol renders even from
 * another build, and the page's own health read is what reports a build
 * mismatch to the reader.
 *
 * The payload's size is what makes it a whole-file answer rather than a DTO:
 * about 1.6 MiB of inlined dashboard. The Desktop HTTP client that answers
 * `Server.RpcAsync` reads text bodies up to 16 MiB
 * (`plugin_host/services/net/http.rs:12`, enforced at `:253`), so one answer
 * fits with room to spare.
 */
import type { BuildIdentity } from "./build-identity.js";

/**
 * The one RPC method that answers with this payload.
 *
 * It is deliberately not in the relay's allowlist (`src/psychoscript/embed/relay.ts`):
 * the embedded page has no reason to ask for itself, and the window half is the
 * only caller.
 */
export const EMBED_DOCUMENT_METHOD = "embedDocument";

/**
 * The `<meta>` the page states its bridge protocol in.
 *
 * `src/ui/embed.html` writes it beside the build meta, and the window half reads
 * it before it creates the embed: a page from another build may speak another
 * protocol, and the protocol is the one thing both halves must agree on to say
 * anything at all. The build identity is not compared here any more: a page of
 * the same protocol renders, and the page itself reports a build mismatch from
 * its health read.
 */
export const EMBED_PROTOCOL_META_NAME = "opencode-quota-embed-protocol";

/** The bridge protocol a built document states, or nothing when it states none. */
export function documentProtocol(document: string): number | undefined {
  const meta = new RegExp(`<meta name="${EMBED_PROTOCOL_META_NAME}" content="([^"]*)"`, "u").exec(
    document,
  );
  if (meta?.[1] === undefined) return undefined;
  const protocol = Number(meta[1]);
  return Number.isInteger(protocol) ? protocol : undefined;
}

/** The built page, and the build that produced it. */
export interface EmbedDocumentPayload {
  /** The complete HTML document: one doctype, one `#root`, inlined script and styles. */
  readonly document: string;
  /** What `BUILD_IDENTITY` said when the document was written. */
  readonly identity: BuildIdentity;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIdentity(value: unknown): value is BuildIdentity {
  if (!isRecord(value)) return false;
  const { version, build } = value;
  return (
    typeof version === "string" &&
    version.length > 0 &&
    version.length <= 128 &&
    typeof build === "string" &&
    build.length > 0 &&
    build.length <= 128
  );
}

/** Guards the RPC output: a document with a build, and nothing else. */
export function isEmbedDocumentPayload(value: unknown): value is EmbedDocumentPayload {
  if (!isRecord(value)) return false;
  const { document, identity } = value;
  return typeof document === "string" && document.length > 0 && isIdentity(identity);
}
