import { describe, expect, it } from "vitest";
import { formatAllowancePercent, observedChangeText } from "../src/ui/usage-model.js";

/**
 * Usage prints a change compactly as a percentage, never as `pp`. The value
 * stays an absolute difference in points of the window's allowance: it is not a
 * relative change, and its sign follows the display mode.
 */

describe("usage allowance labels", () => {
  it("drops trailing zeros but keeps a meaningful tenth", () => {
    expect(formatAllowancePercent(16)).toBe("16");
    expect(formatAllowancePercent(2.5)).toBe("2.5");
    expect(formatAllowancePercent(2.25)).toBe("2.3");
    expect(formatAllowancePercent(0)).toBe("0");
    expect(formatAllowancePercent(-0.01)).toBe("0");
    expect(formatAllowancePercent(Number.NaN)).toBe("—");
    expect(formatAllowancePercent(undefined)).toBe("—");
  });

  it("prints a signed percentage whose direction follows the display mode", () => {
    expect(observedChangeText(16, "used")).toBe("+16%");
    expect(observedChangeText(16, "remaining")).toBe("−16%");
    expect(observedChangeText(2.5, "remaining")).toBe("−2.5%");
    expect(observedChangeText(0, "used")).toBe("0%");
    expect(observedChangeText(0, "remaining")).toBe("0%");
    expect(observedChangeText(null, "remaining")).toBe("—");
  });

  it("never prints the retired percentage-point unit", () => {
    for (const mode of ["used", "remaining"] as const) {
      for (const value of [0, 0.5, 16, 33.33]) {
        const text = observedChangeText(value, mode);
        expect(text).toContain("%");
        expect(text).not.toContain("pp");
      }
    }
  });
});
