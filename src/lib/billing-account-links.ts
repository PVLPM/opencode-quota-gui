/**
 * Presentation-only links between the opaque card ids of one billing account.
 *
 * A provider that has proven two credentials bill one account writes the
 * relation here (`duplicate card id -> shown card id`), so the one-card
 * presentation survives a restart, a poll that could not prove it again, and a
 * view opened before the first poll. Both sides are the server-side card hashes
 * the dashboard already uses: no key, organization id, customer id, e-mail or
 * label is ever stored, and a link means nothing outside this product's own
 * opaque identity space.
 *
 * This is not a hidden-card setting: no card, row or recorded history is
 * deleted, and dropping a link brings the card straight back. A missing or
 * malformed file is the same as no links, and every write is best effort.
 */
import { readFile } from "node:fs/promises";

import type { CardId } from "../contracts/identity.js";
import { writeJsonAtomic } from "./atomic-json.js";
import { getGuiPrivateStatePath } from "./private-state-paths.js";
import { acquireStateFileLock } from "./state-file-lock.js";

const LINKS_VERSION = 1;
const LINKS_FILENAME = "billing-account-links.json";
/** Bounds one malformed file; a real credential set is far smaller. */
const MAX_LINKS = 64;
/** `<providerId>:<64 hex>`, the exact shape `buildCardId` produces. */
const CARD_ID_RE = /^[^:\s]{1,64}:[a-f0-9]{64}$/u;

interface LinksFile {
  version: number;
  links: Record<string, string>;
}

function isCardId(value: unknown): value is CardId {
  return typeof value === "string" && CARD_ID_RE.test(value);
}

/**
 * Read a stored file into at most one hop per link: a shown card is never
 * itself a duplicate, so a chain can never hide every card of a provider.
 */
function normalizeLinks(raw: unknown): Map<CardId, CardId> {
  const links = new Map<CardId, CardId>();
  if (typeof raw !== "object" || raw === null) return links;
  const file = raw as Partial<LinksFile>;
  if (file.version !== LINKS_VERSION) return links;
  if (typeof file.links !== "object" || file.links === null || Array.isArray(file.links)) {
    return links;
  }

  const entries = Object.entries(file.links).flatMap(([duplicate, shown]) =>
    isCardId(duplicate) && isCardId(shown) && duplicate !== shown
      ? [[duplicate, shown] as const]
      : [],
  );
  const duplicated = new Set(entries.map(([duplicate]) => duplicate));
  for (const [duplicate, shown] of entries.slice(0, MAX_LINKS)) {
    if (duplicated.has(shown)) continue;
    links.set(duplicate, shown);
  }
  return links;
}

function serializeLinks(links: ReadonlyMap<CardId, CardId>): string {
  return JSON.stringify(
    [...links]
      .filter(([duplicate, shown]) => duplicate !== shown)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

function getBillingAccountLinksPath(): string {
  return getGuiPrivateStatePath(LINKS_FILENAME);
}

/** The links the last writer stored; an unreadable file answers no links. */
export async function readBillingAccountLinks(
  path: string = getBillingAccountLinksPath(),
): Promise<Map<CardId, CardId>> {
  try {
    return normalizeLinks(JSON.parse(await readFile(path, "utf8")) as unknown);
  } catch {
    return new Map();
  }
}

/**
 * Read, update and store the links in one lock-held step, returning whatever
 * the caller computed. `compute` sees the current links and names both the next
 * links and the value to return; it must not await.
 *
 * A lock that cannot be taken (another process holds it, or the state dir is
 * unwritable) still answers this cycle from the links that could be read, it
 * just does not persist: presentation state must never break a quota read.
 */
export async function updateBillingAccountLinks<T>(
  compute: (links: ReadonlyMap<CardId, CardId>) => { links: ReadonlyMap<CardId, CardId>; value: T },
  path: string = getBillingAccountLinksPath(),
): Promise<T> {
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireStateFileLock(path, { timeoutMs: 500 });
  } catch {
    release = undefined;
  }

  try {
    const current = await readBillingAccountLinks(path);
    // A throw from `compute` is the caller's answer; the lock still releases.
    const next = compute(current);
    try {
      if (release && serializeLinks(next.links) !== serializeLinks(current)) {
        await writeJsonAtomic(
          path,
          { version: LINKS_VERSION, links: Object.fromEntries(next.links) } satisfies LinksFile,
          { trailingNewline: true, directoryMode: 0o700, fileMode: 0o600 },
        );
      }
    } catch {
      // Persistence is best effort: this cycle still answers, and the next
      // proven one writes it again.
    }
    return next.value;
  } finally {
    // A failed release never replaces the caller's own error.
    if (release) await release().catch(() => undefined);
  }
}
