/**
 * Bounded first-seen memory for notification identities.
 *
 * A notification carries one stable event id from the server, and every window
 * and every transport decides for itself whether it already presented that id.
 * The memory is deliberately small and ordered: the oldest id is forgotten once
 * the bound is reached, so a long window keeps noticing new events instead of
 * growing a set without limit.
 *
 * Framework-free and DOM-free on purpose: the GUI window's VM has no DOM and no
 * Node built-ins, and this rule runs there too.
 */

/** Bound on local notification memory; older ids are forgotten. */
export const MAX_REMEMBERED_NOTIFICATION_IDS = 128;

export interface NotificationIdGate {
  /** True for the first sight of `id`, which it remembers; false for a repeat. */
  accept(id: string): boolean;
  /** Forgets every id, so a resent identity is presented again. */
  reset(): void;
  /** How many ids are remembered right now (never more than the bound). */
  size(): number;
}

export function createNotificationIdGate(
  limit: number = MAX_REMEMBERED_NOTIFICATION_IDS,
): NotificationIdGate {
  const seen = new Set<string>();

  return {
    accept(id) {
      if (seen.has(id)) return false;
      seen.add(id);
      if (seen.size > limit) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      return true;
    },

    reset() {
      seen.clear();
    },

    size: () => seen.size,
  };
}
