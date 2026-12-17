import type { CostedTokens, DashboardEvent, DashboardEventTopic, TokenStack } from "./dashboard.js";

/**
 * Runtime guards for the contract boundary (spec §5).
 *
 * Browser-safe: no Node, no DOM, no `src/lib` imports. Guards are structural;
 * the HTTP layer (P4) maps a rejected payload to `bad-request`.
 */

export const DASHBOARD_EVENT_TOPICS = [
  "quota.changed",
  "sessions.changed",
  "settings.changed",
] as const satisfies readonly DashboardEventTopic[];

const DASHBOARD_EVENT_TOPIC_NAMES: ReadonlySet<string> = new Set<string>(DASHBOARD_EVENT_TOPICS);

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

/** Strict finite-number check: `Number.isFinite` coerces nothing, so it implies a number primitive. */
function isFiniteNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A record whose keys are exactly `keys`, with nothing beside them.
 *
 * Relayed payloads are admitted by this, not by a looser "every key is known":
 * a field a consumer did not expect is one it would silently ignore, so the
 * strict reading is what keeps a newer sender's payload out of an older reader.
 */
export function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

/**
 * A record that carries no key `keys` does not name.
 *
 * The loose counterpart of `hasExactKeys`, for a payload whose optional fields
 * are legitimately absent; it is what keeps an unexpected field out without
 * insisting every named one is present.
 */
export function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every((key) => keys.includes(key));
}

/** A control character would let a relayed id forge a line or a field. */
export function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** `total` is the sum of the five additive token categories (spec §5.5 invariant 1). */
export function sumTokenStack(stack: TokenStack): number {
  return stack.input + stack.cacheRead + stack.cacheWrite + stack.output + stack.reasoning;
}

export function isTokenStack(value: unknown): value is TokenStack {
  if (!isRecord(value)) return false;
  return (
    isNonNegativeFiniteNumber(value.input) &&
    isNonNegativeFiniteNumber(value.cacheRead) &&
    isNonNegativeFiniteNumber(value.cacheWrite) &&
    isNonNegativeFiniteNumber(value.output) &&
    isNonNegativeFiniteNumber(value.reasoning)
  );
}

export function isCostedTokens(value: unknown): value is CostedTokens {
  if (!isRecord(value) || !isTokenStack(value)) return false;
  return (
    isNonNegativeFiniteNumber(value.total) &&
    value.total === sumTokenStack(value) &&
    (value.apiEquivalentCostUsd === null ||
      isNonNegativeFiniteNumber(value.apiEquivalentCostUsd)) &&
    isNonNegativeFiniteNumber(value.unpricedTokens) &&
    isNonNegativeFiniteNumber(value.unknownTokens) &&
    (value.recordedCostUsd === undefined || isNonNegativeFiniteNumber(value.recordedCostUsd)) &&
    (value.recordedCostTokens === undefined ||
      isNonNegativeFiniteNumber(value.recordedCostTokens)) &&
    (value.upperBound === undefined || value.upperBound === true)
  );
}

export function isDashboardEvent(value: unknown): value is DashboardEvent {
  if (!isRecord(value)) return false;
  if (!isNonNegativeFiniteNumber(value.at)) return false;
  if (typeof value.topic !== "string" || !DASHBOARD_EVENT_TOPIC_NAMES.has(value.topic)) {
    return false;
  }
  return (
    value.scope === undefined || value.scope === "visibility" || value.scope === "usage-history"
  );
}
