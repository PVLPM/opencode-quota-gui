import { describe, expect, it } from "vitest";
import { isMutedPollError, retainedStatusText } from "../src/ui/quota-retention-status.js";

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const MEASURED_AT = new Date(NOW - 4 * 60_000).toISOString();

describe("retained card status", () => {
  it("names the reason, the measurement age and the next attempt", () => {
    const text = retainedStatusText({
      errors: [
        {
          label: "Claude Agent",
          message: "Anthropic OAuth usage probe paused after HTTP 429; retry in 120s.",
          failureCategory: "provider_api",
          attemptOutcome: "cooldown",
          retryAtMs: NOW + 2 * 60_000,
        },
      ],
      observedAtIso: MEASURED_AT,
      nowMs: NOW,
    });

    expect(text).toBe(
      "Usage request paused after a rate limit · Updated 4m ago · Next attempt in 2m",
    );
  });

  it("never prints provider text, only the safe reason", () => {
    const text = retainedStatusText({
      errors: [
        {
          label: "Claude Agent",
          message: "connect ETIMEDOUT 160.79.104.10:443",
          failureCategory: "provider_api",
        },
      ],
      observedAtIso: MEASURED_AT,
      nowMs: NOW,
    });

    expect(text).toBe("Provider unavailable · Updated 4m ago");
    expect(text).not.toContain("ETIMEDOUT");
  });

  it("omits the retry when none is scheduled or it already passed", () => {
    expect(
      retainedStatusText({
        errors: [
          {
            label: "Local",
            message: "local state unreadable",
            failureCategory: "local",
            retryAtMs: NOW - 1,
          },
        ],
        observedAtIso: MEASURED_AT,
        nowMs: NOW,
      }),
    ).toBe("Local source unavailable · Updated 4m ago");
  });

  it("says nothing once a measurement is fresh again", () => {
    expect(retainedStatusText({ errors: [], observedAtIso: MEASURED_AT, nowMs: NOW })).toBe(
      undefined,
    );
  });

  it("fails closed on an unclassified failure", () => {
    const error = { label: "Provider", message: "unclassified" } as const;

    expect(isMutedPollError(error)).toBe(false);
    expect(retainedStatusText({ errors: [error], observedAtIso: MEASURED_AT, nowMs: NOW })).toBe(
      undefined,
    );
  });

  it("treats a credentials rejection as its own reason, never a retry notice", () => {
    expect(
      retainedStatusText({
        errors: [
          { label: "Provider", message: "sign-in rejected", failureCategory: "credentials" },
        ],
        observedAtIso: MEASURED_AT,
        nowMs: NOW,
      }),
    ).toBeUndefined();
  });
});
