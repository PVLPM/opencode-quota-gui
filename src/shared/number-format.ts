/**
 * Counts for the client that has no `Intl`.
 *
 * The v1.4.0 dashboard grouped counts with a locale-aware call, and such a call
 * is an `Intl` formatter at runtime: the Psychoscript window's VM has neither,
 * so the shared work-number formatters cannot run there. These reproduce that
 * grouping exactly — a comma every three digits, `en-US`'s own separator — with
 * nothing but string arithmetic.
 *
 * The dashboard's counts are token totals, step counts and session counts: whole
 * numbers well under a billion. Text that is not a whole number, and a magnitude
 * `String` writes as an exponent, are left ungrouped rather than invented;
 * nothing in the product reaches either.
 */

const GROUPING_LIMIT = 1e21;

/** `1234567` → `1,234,567` on the digits alone; a sign is kept in front. */
function groupDigits(text: string): string {
  const sign = text.startsWith("-") ? "-" : "";
  const digits = sign === "" ? text : text.slice(1);
  let grouped = "";
  for (let index = 0; index < digits.length; index += 1) {
    const fromEnd = digits.length - index;
    if (index > 0 && fromEnd % 3 === 0) grouped += ",";
    grouped += digits[index];
  }
  return `${sign}${grouped}`;
}

/** A finite count's digits, grouped when they are a whole number and safe to read. */
function groupedCountText(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (!Number.isInteger(value) || Math.abs(value) >= GROUPING_LIMIT) return String(value);
  // `Math.round` of a value in (-0.5, 0) is a negative zero, which `en-US` wrote
  // as "-0"; a count is never negative, so it reads "0" here.
  if (value === 0) return "0";
  return groupDigits(String(value));
}

/**
 * `1,234` — the v1.4.0 `formatExactCount`, whose dashboard use was an exact token
 * total. Non-finite input keeps its `—` placeholder.
 */
export function formatExactCount(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Math.round(value);
  if (rounded === 0) return "0";
  return groupDigits(String(rounded));
}

/**
 * `1 step`, `3 steps` — the v1.4.0 `pluralize`, with the count grouped the same
 * way. A count of exactly one takes the singular; `plural` overrides the `s`.
 */
export function pluralize(count: number, singular: string, plural?: string): string {
  const formatted = groupedCountText(count);
  return count === 1 ? `${formatted} ${singular}` : `${formatted} ${plural ?? `${singular}s`}`;
}
