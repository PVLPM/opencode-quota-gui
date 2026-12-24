/**
 * The one allowlist of dashboard reads an embedded page may ask for, and the
 * packed shape their answers travel in.
 *
 * Both halves import this list: the window half decides which page request it
 * relays (`src/psychoscript/embed/relay.ts`), and the server decides which
 * inner method one `embedRead` may run (`src/gui/rpc.ts`). One list makes the
 * two decisions the same one.
 *
 * A packed answer is the method's output, JSON-serialized and gzipped, as one
 * base64 string. The window half never parses it: it only slices it into
 * host-size pieces, so a large answer costs the VM neither a tree nor a
 * re-serialization.
 *
 * No node import may appear in this folder: the page bundle and the window
 * half both reach it.
 */

/**
 * Every method an embedded page may ask for, and `embedRead` may run.
 *
 * It is the read/write surface of `DashboardDataSource` plus `diagnostics`, the
 * one-shot server-facts read behind the settings page's "Copy diagnostics" and
 * `analyticsRefresh`, the embed's forced analytics sync: one method per member,
 * with the same input. The members it leaves out are
 * window-level or native-only: `watch` is held by the window for its whole
 * life, `subscribe` is pushed to the page as events, `cacheObserverHistory` is
 * read by the native panel alone, `embedDocument` is the window's own page
 * read, and `embedRead` is the relay itself.
 */
export const EMBED_READ_METHODS = [
  "health",
  "diagnostics",
  "quota",
  "usage",
  "usageActivity",
  "home",
  "groups",
  "project",
  "session",
  "analyticsRefresh",
  "settings",
  "saveSettings",
  "saveVisibility",
  "importPreview",
  "importApply",
  "openSettingsFile",
  "deleteImportedHistory",
] as const;

/** One method an embedded page may ask for. */
export type EmbedReadMethod = (typeof EMBED_READ_METHODS)[number];

/** The members that change something: a page reset never drops one. */
export const EMBED_WRITE_METHODS: readonly EmbedReadMethod[] = [
  "saveSettings",
  "saveVisibility",
  "importApply",
  "openSettingsFile",
  "deleteImportedHistory",
];

/** The writes that wait for a running import to finish, so they can take minutes. */
export const EMBED_LONG_WRITE_METHODS: readonly EmbedReadMethod[] = ["deleteImportedHistory"];

/**
 * The calls a person waits on with nothing else to look at: the window gives
 * the host a 15 s deadline for them, and the page gives up just after.
 */
export const EMBED_PROMPT_METHODS: readonly EmbedReadMethod[] = [
  "settings",
  "health",
  "analyticsRefresh",
  ...EMBED_WRITE_METHODS.filter((method) => !EMBED_LONG_WRITE_METHODS.includes(method)),
];

/** The reads that aggregate history: a long deadline, and only a couple at once. */
export const EMBED_HEAVY_METHODS: readonly EmbedReadMethod[] = [
  "usage",
  "usageActivity",
  "home",
  "groups",
];

/** Whether `value` names a method the embedded page may ask for. */
export function isEmbedReadMethod(value: unknown): value is EmbedReadMethod {
  return typeof value === "string" && (EMBED_READ_METHODS as readonly string[]).includes(value);
}

/**
 * One method's output, serialized and compressed, as `embedRead` answers it.
 *
 * `encoding` names the whole pipeline: gzip, then base64. The page reverses it
 * (`src/ui/embed-bridge.ts`); the window half only forwards `data`.
 */
export interface EmbedReadPackedOutput {
  readonly encoding: "gzip-base64";
  readonly data: string;
}

/** Guards the packed answer: the one encoding this contract defines. */
export function isEmbedReadPackedOutput(value: unknown): value is EmbedReadPackedOutput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { encoding, data } = value as { encoding?: unknown; data?: unknown };
  return encoding === "gzip-base64" && typeof data === "string";
}
