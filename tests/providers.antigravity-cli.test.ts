/**
 * Antigravity CLI provider: row identity, failure states, notification
 * eligibility and compatibility with the existing Google AGY companion.
 *
 * The CLI reader is mocked; no test starts the real `agy` binary.
 */
import { describe, expect, it, vi } from "vitest";

const cliMock = vi.hoisted(() => ({
  readAgyUsage: vi.fn(),
  resolveAgyBinaryPath: vi.fn(),
}));

vi.mock("../src/lib/antigravity-cli.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/antigravity-cli.js")>()),
  readAgyUsage: cliMock.readAgyUsage,
  resolveAgyBinaryPath: cliMock.resolveAgyBinaryPath,
}));

import { buildProviderCards } from "../src/gui/provider-cards.js";
import {
  type DetectQuotaNotificationsInput,
  detectQuotaNotifications,
} from "../src/gui/quota-notification-detector.js";
import type { QuotaProviderContext, QuotaProviderResult } from "../src/lib/entries.js";
import { formatQuotaCommand } from "../src/lib/quota-command-format.js";
import { DEFAULT_NATIVE_QUOTA_NOTIFICATION_POLICY } from "../src/lib/types.js";
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  antigravityCliProvider,
  antigravityCliRowKey,
  buildAntigravityCliEntries,
} from "../src/providers/antigravity-cli.js";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const OBSERVED_AT_ISO = "2026-12-02T12:00:00.000Z";
const RESET_AT_ISO = "2026-12-04T21:40:30.000Z";

const POLICY = { ...DEFAULT_NATIVE_QUOTA_NOTIFICATION_POLICY, duplicateCooldownMinutes: 0 };

function context(): QuotaProviderContext {
  return {
    workspaceRoot: "/workspace",
    client: {
      config: {
        providers: async () => ({ data: { providers: [] } }),
        get: async () => ({ data: {} }),
      },
    },
    resolveRuntimeProviderIds: async () => new Set<string>(),
    config: { enabledProviders: "auto", cursorPlan: "pro" },
  } as QuotaProviderContext;
}

function bucket(overrides: Record<string, unknown> = {}) {
  return {
    groupName: "Gemini Models",
    bucketId: "gemini-weekly",
    label: "Weekly",
    modelGroup: "Gemini",
    window: "weekly",
    percentRemaining: 100,
    resetTimeIso: RESET_AT_ISO,
    ...overrides,
  };
}

async function fetchWith(read: unknown): Promise<QuotaProviderResult> {
  cliMock.readAgyUsage.mockResolvedValueOnce(read);
  return await antigravityCliProvider.fetch(context());
}

/** Cards for one provider result, structurally accepted by the pure detector. */
function cardsFor(result: QuotaProviderResult, percentRemaining?: number) {
  const probes = [
    {
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      result:
        percentRemaining === undefined
          ? result
          : {
              ...result,
              entries: result.entries.map((entry) => ({ ...entry, percentRemaining })),
            },
    },
  ];
  return buildProviderCards({
    probes,
    preferences: { accountingDetail: "summary" },
    nowMs: NOW,
  });
}

function detect(input: Partial<DetectQuotaNotificationsInput> & { nowMs: number }) {
  return detectQuotaNotifications({
    cards: [],
    policy: POLICY,
    ...input,
  });
}

describe("Antigravity CLI availability", () => {
  it("is available when the binary resolves and not otherwise", async () => {
    cliMock.resolveAgyBinaryPath.mockResolvedValueOnce("/usr/local/bin/agy");
    expect(await antigravityCliProvider.isAvailable(context())).toBe(true);
    cliMock.resolveAgyBinaryPath.mockResolvedValueOnce(null);
    expect(await antigravityCliProvider.isAvailable(context())).toBe(false);
    cliMock.resolveAgyBinaryPath.mockRejectedValueOnce(new Error("fs failure"));
    expect(await antigravityCliProvider.isAvailable(context())).toBe(false);
  });

  it("never claims the current OpenCode model selection", () => {
    expect(antigravityCliProvider.matchesCurrentModel?.("google/gemini-3-pro")).toBe(false);
    expect(antigravityCliProvider.matchesCurrentModel?.("anthropic/claude-opus-4-5")).toBe(false);
  });

  it("claims the runtime routes that spawn this binary", () => {
    // `opencode-agy-bridge` registers `agy` and
    // `opencode-antigravity-cli-provider` registers `agy-cli`; both spawn `agy`.
    expect(antigravityCliProvider.matchesCurrentModel?.("agy/antigravity")).toBe(true);
    expect(antigravityCliProvider.matchesCurrentModel?.("agy-cli/gemini-3.1-pro-high")).toBe(true);
    // The Google AGY companion is a different quota source and keeps its card.
    expect(antigravityCliProvider.matchesCurrentModel?.("google-agy/gemini-3-pro")).toBe(false);
    expect(antigravityCliProvider.matchesCurrentModel?.("opencode-agy-auth/gemini-3-pro")).toBe(
      false,
    );
  });
});

describe("Antigravity CLI rows", () => {
  it("keys every row by its provider bucket id and keeps exact resets", async () => {
    const result = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [
        bucket(),
        bucket({
          groupName: "Claude and GPT models",
          bucketId: "3p-5h",
          label: "5h",
          modelGroup: "Claude/GPT",
          window: "5h",
          percentRemaining: 80,
          resetTimeIso: undefined,
        }),
      ],
    });

    expect(result.errors).toEqual([]);
    expect(result.entries).toHaveLength(2);
    const [weekly, fiveHour] = result.entries;
    expect(weekly).toMatchObject({
      name: "Gemini Weekly",
      group: "Gemini Models",
      label: "Gemini Weekly:",
      rowKey: "named:gemini-weekly",
      percentRemaining: 100,
      resetTimeIso: RESET_AT_ISO,
      resetPrecision: "exact",
      accounting: {
        resultType: "quota",
        acquisitionMethod: "local_cli",
        ownership: "maintained",
        authority: "provider_reported",
        observedAtIso: OBSERVED_AT_ISO,
      },
    });
    expect(fiveHour?.rowKey).toBe("named:3p-5h");
    expect(fiveHour?.label).toBe("Claude/GPT 5h:");
    // Epoch-zero resets are absent, so no precision claim is made for them.
    expect(fiveHour?.resetTimeIso).toBeUndefined();
    expect(fiveHour?.resetPrecision).toBeUndefined();
  });

  it("labels each row with its own model group and window and never with its position", async () => {
    const result = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [
        bucket(),
        bucket({
          groupName: "Claude and GPT models",
          bucketId: "3p-weekly",
          label: "Weekly",
          modelGroup: "Claude/GPT",
          window: "weekly",
        }),
        bucket({
          groupName: "Claude and GPT models",
          bucketId: "3p-5h",
          label: "5h",
          modelGroup: "Claude/GPT",
          window: "5h",
        }),
      ],
    });

    // Two weekly windows stay distinguishable, and the ids are still bucket ids.
    // The shorter window comes first inside its model group.
    expect(result.entries.map((entry) => entry.label)).toEqual([
      "Gemini Weekly:",
      "Claude/GPT 5h:",
      "Claude/GPT Weekly:",
    ]);
    expect(result.entries.map((entry) => entry.rowKey)).toEqual([
      "named:gemini-weekly",
      "named:3p-5h",
      "named:3p-weekly",
    ]);
  });

  it("orders the rows by model group and window, never by the CLI's array order", async () => {
    const buckets = [
      bucket({
        groupName: "Claude and GPT models",
        bucketId: "3p-weekly",
        label: "Weekly",
        modelGroup: "Claude/GPT",
        window: "weekly",
      }),
      bucket({ bucketId: "gemini-5h", label: "5h", window: "5h" }),
      bucket({
        groupName: "Claude and GPT models",
        bucketId: "3p-5h",
        label: "5h",
        modelGroup: "Claude/GPT",
        window: "5h",
      }),
      bucket(),
    ];
    const forward = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets,
    });
    const backward = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [...buckets].reverse(),
    });

    // Group by model group with the shorter window first: both Gemini windows,
    // then both Claude/GPT ones. The array order the CLI printed never decides.
    const expected = ["named:gemini-5h", "named:gemini-weekly", "named:3p-5h", "named:3p-weekly"];
    expect(forward.entries.map((entry) => entry.rowKey)).toEqual(expected);
    expect(backward.entries.map((entry) => entry.rowKey)).toEqual(expected);

    // The Quota card lists the rows in that same order.
    expect(cardsFor(forward)[0]?.rows.map((row) => row.label)).toEqual([
      "Gemini 5h",
      "Gemini Weekly",
      "Claude/GPT 5h",
      "Claude/GPT Weekly",
    ]);
  });

  it("keeps an undocumented bucket behind the model groups it cannot name", async () => {
    const result = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [
        bucket({
          groupName: "Unannounced models",
          bucketId: "partner-weekly",
          label: "Weekly",
          modelGroup: undefined,
        }),
        bucket({
          groupName: "Claude and GPT models",
          bucketId: "3p-5h",
          label: "5h",
          modelGroup: "Claude/GPT",
          window: "5h",
        }),
      ],
    });

    expect(result.entries.map((entry) => entry.rowKey)).toEqual([
      "named:3p-5h",
      "named:partner-weekly",
    ]);
  });

  it("shows the reported window alone when the bucket names no known model group", async () => {
    const result = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [
        bucket({
          groupName: "Unannounced models",
          bucketId: "partner-weekly",
          label: "Weekly",
          modelGroup: undefined,
        }),
      ],
    });

    // No guessed model group: an undocumented bucket keeps its window label.
    expect(result.entries[0]).toMatchObject({
      name: "Weekly",
      label: "Weekly:",
      rowKey: "named:partner-weekly",
    });
  });

  it("reports no plan, because the CLI output and its documented payload carry none", async () => {
    const result = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [bucket()],
    });

    expect(result.planLabel).toBeUndefined();
    const card = cardsFor(result)[0];
    // No plan field is derived from the quota: a nonzero "Claude/GPT" bucket
    // never becomes a paid-plan claim, and the owner's plan is unknown.
    expect(card).toBeDefined();
    expect(card && "planLabel" in card).toBe(false);
  });

  it("derives the row key from the bucket id only", () => {
    expect(antigravityCliRowKey({ bucketId: "gemini-weekly" })).toBe("named:gemini-weekly");
    expect(antigravityCliRowKey({ bucketId: "3p-weekly" })).not.toBe(
      antigravityCliRowKey({ bucketId: "3p-5h" }),
    );
  });
});

describe("Antigravity CLI states", () => {
  it("reports the unsupported-version state with the required minimum", async () => {
    const result = await fetchWith({ state: "unsupported-version", version: "1.1.10" });

    expect(result.attempted).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.errors).toEqual([
      {
        label: "Antigravity CLI",
        message:
          "Antigravity CLI 1.1.10 is older than the required 1.1.11. Update agy to read quota.",
        failureCategory: "local",
      },
    ]);
  });

  it("reports exit 2 as a visible no-quota state, not a crash and not a notifiable failure", async () => {
    const result = await fetchWith({ state: "no-quota" });

    expect(result.attempted).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).toContain("reports no account quota");
    expect(result.errors[0]?.failureCategory).toBeUndefined();
  });

  it("passes a provider API failure through with its category", async () => {
    const result = await fetchWith({
      state: "error",
      message: "Antigravity CLI error: model not available",
      failureCategory: "provider_api",
      exitCode: 1,
    });

    expect(result.errors).toEqual([
      {
        label: "Antigravity CLI",
        message: "Antigravity CLI error: model not available",
        failureCategory: "provider_api",
      },
    ]);
    expect(result.statusDetails).toContainEqual({ key: "cli_exit_code", value: "1" });
  });

  it("attempts nothing when the binary is not installed", async () => {
    const result = await fetchWith({ state: "not-installed" });
    expect(result.attempted).toBe(false);
    expect(result.entries).toEqual([]);
  });
});

describe("Antigravity CLI notifications and companion compatibility", () => {
  it("raises low and exhausted notifications for its quota rows", async () => {
    const healthy = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [bucket({ percentRemaining: 100 })],
    });
    const low = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [bucket({ percentRemaining: 5 })],
    });
    const empty = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [bucket({ percentRemaining: 0 })],
    });

    const first = detect({ cards: cardsFor(healthy), nowMs: NOW });
    expect(first.notifications).toEqual([]);

    const second = detect({
      cards: cardsFor(low),
      state: first.state,
      cooldowns: first.cooldowns,
      nowMs: NOW + 60_000,
    });
    expect(second.notifications.map((notification) => notification.kind)).toEqual(["low"]);
    expect(second.notifications[0]).toMatchObject({
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      // The notification names the row exactly as the card does.
      rowLabel: "Gemini Weekly",
      thresholdPercent: 10,
      percentRemaining: 5,
    });

    const third = detect({
      cards: cardsFor(empty),
      state: second.state,
      cooldowns: second.cooldowns,
      nowMs: NOW + 120_000,
    });
    expect(third.notifications.map((notification) => notification.kind)).toEqual(["exhausted"]);
  });

  it("does not claim a reset notification without a typed window", async () => {
    // AGY bucket rows carry an explicit row key, not a window metric, so the
    // reset policy cannot prove a boundary and stays silent (same as the
    // existing google-agy companion rows).
    const before = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [bucket({ percentRemaining: 20, resetTimeIso: "2026-12-03T00:00:00.000Z" })],
    });
    const after = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [bucket({ percentRemaining: 100, resetTimeIso: "2026-12-10T00:00:00.000Z" })],
    });

    const first = detect({ cards: cardsFor(before), nowMs: NOW });
    const second = detect({
      cards: cardsFor(after),
      state: first.state,
      cooldowns: first.cooldowns,
      nowMs: NOW + 60_000,
    });
    expect(second.notifications).toEqual([]);
  });

  it("stays a separate card from the Google AGY companion", async () => {
    const cliResult = await fetchWith({
      state: "ok",
      observedAtIso: OBSERVED_AT_ISO,
      buckets: [bucket()],
    });
    const companionResult: QuotaProviderResult = {
      attempted: true,
      entries: [
        {
          accounting: {
            resultType: "quota",
            acquisitionMethod: "remote_api",
            ownership: "maintained",
            authority: "provider_reported",
            sourceId: "account-1",
          },
          name: "Gemini Models (Google account)",
          group: "AGY (Google account): Gemini",
          label: "Weekly:",
          rowKey: "named:Gemini Models weekly",
          percentRemaining: 100,
        },
      ],
      errors: [],
      accounts: [{ sourceId: "account-1", label: "Google account" }],
    };

    const cards = buildProviderCards({
      probes: [
        { providerId: "google-agy", result: companionResult },
        { providerId: ANTIGRAVITY_CLI_PROVIDER_ID, result: cliResult },
      ],
      preferences: { accountingDetail: "summary" },
      nowMs: NOW,
    });

    expect(cards.map((card) => card.providerId)).toEqual([
      "google-agy",
      ANTIGRAVITY_CLI_PROVIDER_ID,
    ]);
    const companionCardIds = cards
      .find((card) => card.providerId === "google-agy")
      ?.rows.map((row) => row.rowId);
    // The companion row keeps its own byte-identical id.
    expect(companionCardIds?.[0]?.endsWith("#named:Gemini Models weekly|quota:percent")).toBe(true);
    const cliCardIds = cards
      .find((card) => card.providerId === ANTIGRAVITY_CLI_PROVIDER_ID)
      ?.rows.map((row) => row.rowId);
    expect(cliCardIds?.[0]?.endsWith("#named:gemini-weekly|quota:percent")).toBe(true);
    expect(cliCardIds?.[0]).not.toBe(companionCardIds?.[0]);

    // The compact label belongs to this provider only: the companion card keeps
    // its own window-only label, so neither surface changes the other.
    const rowsOf = (providerId: string) =>
      cards.find((card) => card.providerId === providerId)?.rows.map((row) => row.label);
    expect(rowsOf(ANTIGRAVITY_CLI_PROVIDER_ID)).toEqual(["Gemini Weekly"]);
    expect(rowsOf("google-agy")).toEqual(["Weekly"]);
  });
});

describe("Antigravity CLI /quota order", () => {
  const GROUP = "Antigravity";

  function bucketFor(
    bucketId: string,
    label: string,
    modelGroup: string,
    window: string,
    percentRemaining: number,
  ) {
    return bucket({ groupName: GROUP, bucketId, label, modelGroup, window, percentRemaining });
  }

  /** The rendered rows' percentages, in printed order. */
  function renderedPercents(buckets: ReturnType<typeof bucketFor>[]): string[] {
    const output = formatQuotaCommand({
      entries: buildAntigravityCliEntries({ buckets, observedAtIso: OBSERVED_AT_ISO }),
      errors: [],
    });
    return output.match(/\d+%/gu) ?? [];
  }

  it("keeps the provider's emitted order for all four reported buckets", () => {
    // The card lists Gemini 5h, Gemini Weekly, Claude/GPT 5h, Claude/GPT Weekly;
    // the TUI keeps that order instead of regrouping both 5h rows first.
    expect(
      renderedPercents([
        bucketFor("gemini-5h", "5h", "Gemini", "5h", 91),
        bucketFor("gemini-weekly", "Weekly", "Gemini", "weekly", 92),
        bucketFor("3p-5h", "5h", "Claude/GPT", "5h", 93),
        bucketFor("3p-weekly", "Weekly", "Claude/GPT", "weekly", 94),
      ]),
    ).toEqual(["91%", "92%", "93%", "94%"]);
  });

  it("keeps the provider's emitted order for this account's three buckets", () => {
    // No Gemini five-hour bucket: the weekly Gemini row stays first, so the
    // remaining 5h window is not hoisted above it.
    expect(
      renderedPercents([
        bucketFor("gemini-weekly", "Weekly", "Gemini", "weekly", 92),
        bucketFor("3p-5h", "5h", "Claude/GPT", "5h", 93),
        bucketFor("3p-weekly", "Weekly", "Claude/GPT", "weekly", 94),
      ]),
    ).toEqual(["92%", "93%", "94%"]);
  });
});
