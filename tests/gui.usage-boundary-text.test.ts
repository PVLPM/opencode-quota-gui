import { describe, expect, it } from "vitest";
import { boundaryEventText } from "../src/ui/usage-boundary-text.js";
import type { UsageBoundaryMarker } from "../src/ui/usage-chart-geometry.js";

const UTC = "UTC";
const AT = Date.UTC(2026, 11, 22, 15, 40);

function marker(overrides: Partial<UsageBoundaryMarker>): UsageBoundaryMarker {
  return { x: 10, boundary: "uncertain", between: false, ...overrides };
}

describe("usage boundary tooltip text", () => {
  it("names an exact reset and its time", () => {
    const text = boundaryEventText(marker({ boundary: "reset", atMs: AT }), UTC);
    expect(text.title).toBe("Reset");
    expect(text.when).toBe("22 Dec 15:40");
    expect(text.detail).toBe("A new quota window started.");
  });

  it("keeps a reset without a provider time honest", () => {
    const text = boundaryEventText(
      marker({
        boundary: "reset",
        between: true,
        fromMs: AT,
        toMs: AT + 8 * 60_000,
      }),
      UTC,
    );
    expect(text.when).toBe("between 15:40 and 15:48");
    expect(text.detail).toBe("Reset time unknown.");
  });

  it("states the balance a replenishment rose from and to", () => {
    const text = boundaryEventText(
      marker({
        boundary: "replenished",
        between: true,
        fromMs: AT,
        toMs: AT + 8 * 60_000,
        previousRemainingPercent: 64,
        nextRemainingPercent: 100,
      }),
      UTC,
    );
    expect(text.title).toBe("Replenished");
    expect(text.detail).toContain("remaining 64.00% → 100.00%");
  });

  it("names the identity part that changed and never a hash", () => {
    expect(boundaryEventText(marker({ boundary: "identity-change", change: "plan" }), UTC)).toEqual(
      {
        title: "Plan changed",
        when: "time unknown",
        detail: "The reported plan changed.",
      },
    );
    expect(
      boundaryEventText(marker({ boundary: "identity-change", change: "capacity" }), UTC),
    ).toMatchObject({
      title: "Limit or unit changed",
      detail: "The window's limit or unit changed.",
    });
    expect(boundaryEventText(marker({ boundary: "identity-change" }), UTC).title).toBe(
      "Identity change",
    );
    for (const change of ["plan", "capacity", undefined] as const) {
      const text = boundaryEventText(
        marker({ boundary: "identity-change", ...(change === undefined ? {} : { change }) }),
        UTC,
      );
      expect(JSON.stringify(text)).not.toMatch(/[0-9a-f]{16}/u);
    }
  });

  it("distinguishes a conflict from an unprovable boundary", () => {
    const conflict = boundaryEventText(marker({ boundary: "uncertain", atMs: AT }), UTC);
    expect(conflict.title).toBe("Uncertain boundary");
    expect(conflict.detail).toBe("Readings disagreed at this time.");

    const unknown = boundaryEventText(
      marker({
        boundary: "uncertain",
        between: true,
        fromMs: AT,
        toMs: AT + 8 * 60_000,
        // A rise would be classified as a reset once the announced boundary
        // passed; an uncertain break is an equal or falling balance.
        previousRemainingPercent: 100,
        nextRemainingPercent: 64,
      }),
      UTC,
    );
    // True for every cause the link can have: a missing reset time and an
    // unconfirmed account are not told apart by the data.
    expect(unknown.detail).toContain("The two readings cannot be compared");
    expect(unknown.detail).toContain("remaining 100.00% → 64.00%");
  });

  it("claims nothing about the cause of an uncertain boundary without a balance", () => {
    const text = boundaryEventText(
      marker({ boundary: "uncertain", between: true, fromMs: AT, toMs: AT + 60_000 }),
      UTC,
    );
    expect(text.detail).toBe(
      "The two readings cannot be compared, so nothing is claimed about what changed between them.",
    );
    expect(text.detail).not.toMatch(/reset|allowance/iu);
  });

  it("keeps balances a hundredth apart apart", () => {
    const text = boundaryEventText(
      marker({
        boundary: "replenished",
        between: true,
        fromMs: AT,
        toMs: AT + 60_000,
        previousRemainingPercent: 99.6,
        nextRemainingPercent: 100,
      }),
      UTC,
    );
    expect(text.detail).toContain("remaining 99.60% → 100.00%");
  });

  it("names a zero-length gap once", () => {
    const text = boundaryEventText(
      marker({ boundary: "replenished", between: true, fromMs: AT, toMs: AT }),
      UTC,
    );
    expect(text.when).toBe("22 Dec 15:40");
  });

  it("dates a span that crosses a day on both sides", () => {
    const text = boundaryEventText(
      marker({
        boundary: "replenished",
        between: true,
        fromMs: AT,
        toMs: AT + 20 * 60 * 60_000,
      }),
      UTC,
    );
    expect(text.when).toBe("between 22 Dec 15:40 and 23 Dec 11:40");
  });
});
