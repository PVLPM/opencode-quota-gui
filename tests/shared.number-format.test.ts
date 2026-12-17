import { describe, expect, it } from "vitest";
import { formatExactCount, pluralize } from "../src/shared/number-format.js";
import {
  formatExactCount as legacyExactCount,
  pluralize as legacyPluralize,
} from "../src/ui/format.js";

/**
 * Parity with the counted text the v1.4.0 dashboard produced.
 *
 * `src/ui/format.ts` groups with `toLocaleString("en-US")`, which is an `Intl`
 * object at runtime, so the Psychoscript window cannot call it. The shared
 * module's arithmetic has to agree with it on every count the dashboard shows:
 * token totals, step counts and session counts, whole numbers well inside the
 * range where a comma every three digits is the whole rule.
 */

/** Every count shape the dashboard shows: zero, one, a boundary, a big total. */
const COUNTS = [
  0, 1, 2, 7, 999, 1000, 1001, 1234, 9999, 10_000, 100_000, 999_999, 1_000_000, 1_234_567,
  1_234_567_890,
];

describe("the window's counts are v1.4.0's counts", () => {
  it("groups an exact count the way en-US did", () => {
    for (const count of COUNTS) {
      expect(formatExactCount(count), `formatExactCount ${count}`).toBe(legacyExactCount(count));
    }
  });

  it("keeps the rounding and the placeholder", () => {
    for (const value of [0.4, 1234.5, 1234.6, 0.5]) {
      expect(formatExactCount(value), `formatExactCount ${value}`).toBe(legacyExactCount(value));
    }
    expect(formatExactCount(Number.NaN)).toBe(legacyExactCount(Number.NaN));
    expect(formatExactCount(Number.POSITIVE_INFINITY)).toBe("—");
  });

  it("pluralizes a sentence the way en-US did", () => {
    for (const count of COUNTS) {
      expect(pluralize(count, "step"), `pluralize ${count}`).toBe(legacyPluralize(count, "step"));
      expect(pluralize(count, "session", "sessions"), `pluralize ${count}`).toBe(
        legacyPluralize(count, "session", "sessions"),
      );
      expect(pluralize(count, "provider"), `pluralize ${count}`).toBe(
        legacyPluralize(count, "provider"),
      );
    }
  });

  it("takes the singular only for exactly one", () => {
    expect(pluralize(1, "step")).toBe("1 step");
    expect(pluralize(0, "step")).toBe("0 steps");
    expect(pluralize(1234, "step")).toBe("1,234 steps");
  });
});
