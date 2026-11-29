/**
 * Authoritative normalized card-visibility semantics.
 *
 * Browser-safe and shared by the UI and the server-side quota notification
 * detector. A card is hidden when the effective hidden-card list contains its
 * exact `cardId`, its `providerId`, or its authoritative bare provider-scope
 * hash. Effective server settings normalize legacy full scope ids to
 * `providerId`; every full card id is now an exact hide. Row hiding is a
 * separate check in `row-visibility.ts`, which resolves pre-window aggregate
 * row ids against the card's first emitted typed row.
 */

export interface ProviderVisibilityIdentity {
  providerId: string;
  providerScopeHash?: string;
}

export interface CardVisibilityIdentity extends ProviderVisibilityIdentity {
  cardId: string;
}

/** Consume normalized settings; never guess old semantics from the current catalog. */
export function isLegacyProviderHidden(
  card: ProviderVisibilityIdentity,
  hidden: ReadonlySet<string>,
): boolean {
  return (
    hidden.has(card.providerId) ||
    (card.providerScopeHash !== undefined && hidden.has(card.providerScopeHash))
  );
}

export function isCardHidden(card: CardVisibilityIdentity, hidden: ReadonlySet<string>): boolean {
  return hidden.has(card.cardId) || isLegacyProviderHidden(card, hidden);
}

/**
 * Whether another card already represents this card's billing account.
 *
 * Presentation only, and never the same thing as hiding: the marker is set by
 * the provider that proved two credentials bill one account, this card keeps its
 * own id, rows and recorded history, and clearing the marker brings it straight
 * back. Settings and diagnostics keep listing it so the account stays reachable.
 */
export function isPresentationDuplicate(card: {
  presentation?: { duplicateOf?: string };
}): boolean {
  return card.presentation?.duplicateOf !== undefined;
}
