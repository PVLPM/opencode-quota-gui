/**
 * Presentation-only card ordering shared by the backend card projection and the
 * Settings/Home surfaces (design spec dashboard visibility).
 *
 * This module is deliberately dependency-free and opaque-id-only: it never
 * interprets an id, never adds or removes a card, and never mutates its input.
 * The caller assembles the real cards first, then asks for a display order, so
 * same-provider siblings are ordered independently.
 */

const UNKNOWN_RANK = Number.POSITIVE_INFINITY;

/** The two opaque ids the saved orders rank: the card's own and its provider's. */
export interface CardOrderKey {
  cardId: string;
  providerId: string;
}

export function rankByIds(
  preference: readonly string[] | undefined,
  knownIds: ReadonlySet<string>,
): Map<string, number> {
  const ranks = new Map<string, number>();
  if (preference === undefined) return ranks;

  for (const [index, id] of preference.entries()) {
    if (!knownIds.has(id) || ranks.has(id)) continue;
    ranks.set(id, index);
  }
  return ranks;
}

export function stableSortByRank<T>(cards: readonly T[], rankOf: (card: T) => number): T[] {
  return cards
    .map((card, index) => ({ card, index, rank: rankOf(card) }))
    .sort((left, right) =>
      left.rank === right.rank ? left.index - right.index : left.rank - right.rank,
    )
    .map(({ card }) => card);
}

/**
 * Returns a fresh card array ordered for presentation.
 *
 * - A non-empty `cardOrder` is authoritative: known listed cards come first in
 *   saved order, then every other card in stable input (backend) order. Unknown
 *   and duplicate preference ids are ignored.
 * - An absent or empty `cardOrder` falls back to the legacy provider order:
 *   providers listed in `providerOrder` come first in saved order, and their
 *   cards keep stable input order; unlisted providers keep input order after
 *   them. Unknown providers are ignored.
 *
 * A card that is not shaped `{ cardId, providerId }` passes `keyOf`, which
 * projects the two opaque ids from it (Usage accounts key on `accountKey`).
 */
export function orderCardsByPreference<T extends CardOrderKey>(
  cards: readonly T[],
  cardOrder?: readonly string[],
  providerOrder?: readonly string[],
): T[];
export function orderCardsByPreference<T>(
  cards: readonly T[],
  cardOrder: readonly string[] | undefined,
  providerOrder: readonly string[] | undefined,
  keyOf: (card: T) => CardOrderKey,
): T[];
export function orderCardsByPreference<T>(
  cards: readonly T[],
  cardOrder?: readonly string[],
  providerOrder?: readonly string[],
  keyOf?: (card: T) => CardOrderKey,
): T[] {
  const input = [...cards];
  const key = (card: T): CardOrderKey =>
    keyOf === undefined ? (card as unknown as CardOrderKey) : keyOf(card);

  if (cardOrder !== undefined && cardOrder.length > 0) {
    const cardRanks = rankByIds(cardOrder, new Set(input.map((card) => key(card).cardId)));
    return stableSortByRank(input, (card) => cardRanks.get(key(card).cardId) ?? UNKNOWN_RANK);
  }

  const providerRanks = rankByIds(
    providerOrder,
    new Set(input.map((card) => key(card).providerId)),
  );
  if (providerRanks.size === 0) return input;

  return stableSortByRank(input, (card) => providerRanks.get(key(card).providerId) ?? UNKNOWN_RANK);
}
