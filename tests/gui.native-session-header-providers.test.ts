/**
 * `session.header` rings across the supported providers (v1.4.0).
 *
 * These run the real provider row builders through the shared card projection
 * and the header model, so the rings a user sees are produced by the same
 * semantic/rowKey identity the Panel shows. Provider coverage is asserted
 * through the card's own rows and the server's references; nothing here keys a
 * ring by provider id, label or array position.
 */
import { describe, expect, it } from "vitest";
import type { ProviderCard, QuotaCardRow, QuotaSnapshot } from "../src/contracts/dashboard.js";
import { buildProviderCards, type ProviderCardPreferences } from "../src/gui/provider-cards.js";
import type { AgyUsageBucket } from "../src/lib/antigravity-cli.js";
import type { QuotaProviderResult, QuotaToastEntry } from "../src/lib/entries.js";
import type { MistralVibeQuotaResult } from "../src/lib/mistral-vibe.js";
import type { QuotaStatusLiveProbe } from "../src/lib/quota-render-data.js";
import {
  buildSessionHeaderView,
  type HeaderCard,
  type SessionHeaderView,
} from "../src/native/session-header-model.js";
import { buildAntigravityCliEntries } from "../src/providers/antigravity-cli.js";
import { buildMistralVibeEntries } from "../src/providers/mistral-vibe.js";
import type { DisplayPreferences } from "../src/ui/quota-semantics.js";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const OBSERVED_AT_ISO = "2026-12-02T12:00:00.000Z";
const RESET_AT_ISO = "2027-01-01T00:00:00.000Z";
const SUMMARY: ProviderCardPreferences = { accountingDetail: "summary" };

const preferences: DisplayPreferences = {
  percentMode: "remaining",
  showRunway: false,
  detailed: false,
};

/* ---------------------------------------------------------------- fixtures */

function probe(providerId: string, result: QuotaProviderResult): QuotaStatusLiveProbe {
  return { providerId, result };
}

function result(overrides: Partial<QuotaProviderResult> = {}): QuotaProviderResult {
  return { attempted: true, entries: [], errors: [], ...overrides };
}

function cardsFor(probes: readonly QuotaStatusLiveProbe[]): ProviderCard[] {
  return buildProviderCards({ probes, preferences: SUMMARY, nowMs: NOW });
}

function mistralBudget(overrides: Record<string, unknown> = {}) {
  return {
    usagePercentage: 42.5,
    initialBudget: 300,
    currency: "EUR",
    resetTimeIso: RESET_AT_ISO,
    paygEnabled: false,
    ...overrides,
  };
}

function mistralResult(
  overrides: Partial<Extract<MistralVibeQuotaResult, { success: true }>> = {},
) {
  return {
    success: true as const,
    observedAtIso: OBSERVED_AT_ISO,
    vibeBudget: mistralBudget(),
    subscription: {
      planLabel: "Pro",
      planName: "INDIVIDUAL",
      paygEnabled: false,
      vibePaygEnabled: false,
      enterprise: false,
    },
    ...overrides,
  };
}

function antigravityBucket(overrides: Partial<AgyUsageBucket> = {}): AgyUsageBucket {
  return {
    groupName: "Gemini",
    bucketId: "gemini-weekly",
    label: "Weekly",
    window: "weekly",
    percentRemaining: 80,
    resetTimeIso: RESET_AT_ISO,
    ...overrides,
  };
}

function snapshot(cards: ProviderCard[]): QuotaSnapshot {
  return {
    generatedAtMs: NOW,
    stale: false,
    timeZone: "UTC",
    providers: { cards, enabledProviders: "auto", polledAtMs: NOW },
  };
}

function viewFor(
  cards: ProviderCard[],
  options: {
    hiddenCards?: string[];
    hiddenRows?: string[];
    prefs?: DisplayPreferences;
  } = {},
): SessionHeaderView {
  return buildSessionHeaderView({
    snapshot: snapshot(cards),
    hiddenCards: options.hiddenCards ?? [],
    hiddenRows: options.hiddenRows ?? [],
    preferences: options.prefs ?? preferences,
    nowMs: NOW,
  });
}

/** `[rowKey identity, slot]` for each ring, so a comparison never trusts order. */
function ringIds(card: HeaderCard): [string, number][] {
  return card.rings.map((ring) => [ring.rowId.slice(ring.rowId.indexOf("#") + 1), ring.slot]);
}

function rowFor(card: ProviderCard, key: string): QuotaCardRow {
  const row = card.rows.find((candidate) => candidate.rowId.includes(`#${key}`));
  if (row === undefined) throw new Error(`expected a ${key} row; got ${card.rows.length} rows`);
  return row;
}

/* ------------------------------------------------------------------- tests */

describe("session.header rings for every provider with a primary quota window", () => {
  it("draws the Mistral Vibe allowance ring and keeps the API budget out of it", () => {
    const entries = buildMistralVibeEntries({
      result: mistralResult({
        apiBudget: mistralBudget({ usagePercentage: 10, initialBudget: 50, paygEnabled: true }),
      }),
      group: "Mistral Vibe",
      sourceId: "vibe-dotenv",
    });
    const [card] = cardsFor([probe("mistral", result({ entries }))]);
    expect(card).toBeDefined();
    const vibeRow = rowFor(card as ProviderCard, "named:Vibe budget|budget:percent");
    const apiRow = rowFor(card as ProviderCard, "named:API budget|budget:percent");
    // Display names only; the row keys above stay the identity.
    expect([vibeRow.label, apiRow.label]).toEqual(["Vibe", "Studio"]);

    expect((card as ProviderCard).primaryQuotaWindows).toEqual([{ rowId: vibeRow.rowId, slot: 0 }]);

    const [token] = viewFor([card as ProviderCard]).cards;
    expect(token).toBeDefined();
    expect(ringIds(token as HeaderCard)).toEqual([["named:Vibe budget|budget:percent", 0]]);
    // 42.5% of the allowance is used, so 57.5% remains, and the severity band
    // still follows the true used quota.
    const [ring] = (token as HeaderCard).rings;
    expect(ring).toMatchObject({
      percent: 57.5,
      usedPercent: 42.5,
      severity: "healthy",
      // The ring reuses the card's own row label instead of inventing one.
      label: vibeRow.label,
    });
    expect(ring?.countdown).toBeDefined();
    // The supplementary pay-as-you-go budget is a preview row only.
    expect((token as HeaderCard).previewRows.map((row) => row.rowId)).toEqual([
      vibeRow.rowId,
      apiRow.rowId,
    ]);
    expect(token?.ariaLabel).toContain(`${vibeRow.label} 58% remaining`);
  });

  it("keeps a Mistral card with only the pay-as-you-go budget as icon without ring", () => {
    const entries = buildMistralVibeEntries({
      result: mistralResult({
        vibeBudget: undefined,
        apiBudget: mistralBudget({ usagePercentage: 4, initialBudget: 50, paygEnabled: true }),
      }),
      group: "Mistral Vibe",
      sourceId: "vibe-dotenv",
    });
    const [card] = cardsFor([probe("mistral", result({ entries }))]);
    expect((card as ProviderCard).primaryQuotaWindows).toBeUndefined();

    const [token] = viewFor([card as ProviderCard]).cards;
    expect(token?.rings).toEqual([]);
    expect(token?.previewRows).toHaveLength(1);
    expect(token?.previewRows[0]?.label).toBe("Studio");
  });

  it("rings the two five-hour buckets and never a weekly one", () => {
    // Every bucket carries the model group the reader derives from its id, so the
    // row order these entries land in is the order a real `/usage` read produces:
    // Gemini 5h, Gemini Weekly, Claude/GPT 5h, Claude/GPT Weekly.
    const entries = buildAntigravityCliEntries({
      buckets: [
        antigravityBucket(),
        antigravityBucket({
          groupName: "Claude and GPT",
          bucketId: "3p-weekly",
          modelGroup: "Claude/GPT",
          percentRemaining: 55,
        }),
        antigravityBucket({
          groupName: "Claude and GPT",
          bucketId: "3p-5h",
          modelGroup: "Claude/GPT",
          label: "5h",
          window: "5h",
          percentRemaining: 5,
        }),
        antigravityBucket({
          bucketId: "gemini-5h",
          modelGroup: "Gemini",
          label: "5h",
          window: "5h",
          percentRemaining: 60,
        }),
      ],
      observedAtIso: OBSERVED_AT_ISO,
    });
    const [card] = cardsFor([probe("antigravity-cli", result({ entries }))]);
    expect((card as ProviderCard).primaryQuotaWindows?.map((window) => window.slot)).toEqual([
      0, 1,
    ]);

    const [token] = viewFor([card as ProviderCard]).cards;
    expect(ringIds(token as HeaderCard)).toEqual([
      ["named:gemini-5h|quota:percent", 0],
      ["named:3p-5h|quota:percent", 1],
    ]);
    // Never summed: each ring is its own window's percentage and severity.
    expect((token as HeaderCard).rings.map((ring) => ring.percent)).toEqual([60, 5]);
    expect((token as HeaderCard).rings.map((ring) => ring.severity)).toEqual([
      "healthy",
      "critical",
    ]);
    // Both weekly rows stay in the full card and the combined preview.
    for (const key of ["named:gemini-weekly", "named:3p-weekly"]) {
      const row = rowFor(card as ProviderCard, `${key}|quota:percent`);
      expect((token as HeaderCard).previewRows.map((row) => row.rowId)).toContain(row.rowId);
    }
  });

  it("packs the one reported bucket onto the outer track", () => {
    const entries = buildAntigravityCliEntries({
      buckets: [
        antigravityBucket({
          groupName: "Claude and GPT",
          bucketId: "3p-5h",
          label: "5h",
          window: "5h",
          percentRemaining: 64,
        }),
      ],
      observedAtIso: OBSERVED_AT_ISO,
    });
    const [card] = cardsFor([probe("antigravity-cli", result({ entries }))]);

    const [token] = viewFor([card as ProviderCard]).cards;
    // One reported window occupies the outermost ring; the tracks an absent
    // Gemini bucket would have claimed stay unpainted instead of empty.
    expect(ringIds(token as HeaderCard)).toEqual([["named:3p-5h|quota:percent", 0]]);
  });

  it("ignores an Antigravity bucket id the provider registration does not declare", () => {
    const entries = buildAntigravityCliEntries({
      buckets: [antigravityBucket({ bucketId: "gemini-daily", label: "Daily", window: "daily" })],
      observedAtIso: OBSERVED_AT_ISO,
    });
    const [card] = cardsFor([probe("antigravity-cli", result({ entries }))]);

    expect((card as ProviderCard).primaryQuotaWindows).toBeUndefined();
    expect((viewFor([card as ProviderCard]).cards[0] as HeaderCard).rings).toEqual([]);
  });

  it("follows the used/remaining preference while severity stays on true used quota", () => {
    const entries = buildAntigravityCliEntries({
      buckets: [
        antigravityBucket({
          bucketId: "gemini-5h",
          label: "5h",
          window: "5h",
          percentRemaining: 25,
        }),
      ],
      observedAtIso: OBSERVED_AT_ISO,
    });
    const [card] = cardsFor([probe("antigravity-cli", result({ entries }))]);

    const remaining = viewFor([card as ProviderCard]).cards[0] as HeaderCard;
    expect(remaining.rings[0]).toMatchObject({ percent: 25, severity: "warning" });

    const used = viewFor([card as ProviderCard], {
      prefs: { ...preferences, percentMode: "used" },
    }).cards[0] as HeaderCard;
    expect(used.rings[0]).toMatchObject({ percent: 75, severity: "warning" });
    expect(used.ariaLabel).toContain("75% used");
  });

  it("drops a hidden ring row and a hidden card without touching the others", () => {
    const mistralEntries = buildMistralVibeEntries({
      result: mistralResult(),
      group: "Mistral Vibe",
      sourceId: "vibe-dotenv",
    });
    const antigravityEntries = buildAntigravityCliEntries({
      buckets: [
        antigravityBucket({
          bucketId: "gemini-5h",
          modelGroup: "Gemini",
          label: "5h",
          window: "5h",
          percentRemaining: 55,
        }),
        antigravityBucket({
          groupName: "Claude and GPT",
          bucketId: "3p-5h",
          modelGroup: "Claude/GPT",
          label: "5h",
          window: "5h",
          percentRemaining: 64,
        }),
      ],
      observedAtIso: OBSERVED_AT_ISO,
    });
    const cards = cardsFor([
      probe("mistral", result({ entries: mistralEntries })),
      probe("antigravity-cli", result({ entries: antigravityEntries })),
    ]);
    expect(cards).toHaveLength(2);
    const [mistralCard, antigravityCard] = cards as [ProviderCard, ProviderCard];
    const hiddenGemini = rowFor(antigravityCard, "named:gemini-5h|quota:percent");

    const view = viewFor(cards, { hiddenRows: [hiddenGemini.rowId] });
    const antigravityToken = view.cards.find(
      (card) => card.cardId === antigravityCard.cardId,
    ) as HeaderCard;
    // Contract: visibility applies before packing, so hiding the outer five-hour
    // row moves the other five-hour ring onto the outer track instead of leaving
    // that track empty. No weekly row is substituted for the hidden one.
    expect(ringIds(antigravityToken)).toEqual([["named:3p-5h|quota:percent", 0]]);
    // Hiding a row never hides the card: it keeps its token and its other rows.
    expect(antigravityToken.previewRows.map((row) => row.rowId)).not.toContain(hiddenGemini.rowId);

    const withoutMistral = viewFor(cards, { hiddenCards: [mistralCard.cardId] });
    expect(withoutMistral.cards.map((card) => card.cardId)).toEqual([antigravityCard.cardId]);
  });

  it("keys each ring to its own card so two accounts never share an icon or ring", () => {
    const accounts = [
      { sourceId: "vibe-dotenv", usage: 10 },
      { sourceId: "mistral-env", usage: 90 },
    ];
    const entries = accounts.flatMap(({ sourceId, usage }) =>
      buildMistralVibeEntries({
        result: mistralResult({ vibeBudget: mistralBudget({ usagePercentage: usage }) }),
        group: "Mistral Vibe",
        sourceId,
      }),
    );
    const cards = cardsFor([
      probe(
        "mistral",
        result({
          accounts: [
            { sourceId: "vibe-dotenv", label: "Mistral Vibe" },
            { sourceId: "mistral-env", label: "Mistral Vibe (env)" },
          ],
          entries,
        }),
      ),
    ]);
    expect(cards).toHaveLength(2);

    const view = viewFor(cards);
    expect(view.cards).toHaveLength(2);
    for (const token of view.cards) {
      expect(token.rings).toHaveLength(1);
      expect(token.rings[0]?.rowId.startsWith(`${token.cardId}#`)).toBe(true);
    }
    // One ring per card: the same allowance percentage twice is never summed.
    expect(view.cards.map((token) => token.rings[0]?.percent)).toEqual([90, 10]);
  });

  it("keeps a provider without a primary rule at icon only even when it reports a budget percent", () => {
    // Cursor reports its included API usage as a `budget` percentage with a
    // primary semantic, but the provider has no defensible plan window, so the
    // widened allowance set must not promote it on its own.
    const cursorBudget: QuotaToastEntry = {
      name: "Cursor API",
      group: "Cursor",
      percentRemaining: 68,
      resetTimeIso: RESET_AT_ISO,
      resetPrecision: "estimated",
      semantic: { metric: { kind: "named", name: "API" }, prominence: "primary" },
      accounting: {
        resultType: "budget",
        acquisitionMethod: "remote_api",
        ownership: "maintained",
        authority: "locally_derived",
      },
    };
    const [card] = cardsFor([probe("cursor", result({ entries: [cursorBudget] }))]);

    expect((card as ProviderCard).primaryQuotaWindows).toBeUndefined();
    const [token] = viewFor([card as ProviderCard]).cards;
    expect(token?.rings).toEqual([]);
    expect(token?.previewRows).toHaveLength(1);
  });

  it("keeps both providers in saved order with their own rings", () => {
    const mistralEntries = buildMistralVibeEntries({
      result: mistralResult(),
      group: "Mistral Vibe",
      sourceId: "vibe-dotenv",
    });
    const antigravityEntries = buildAntigravityCliEntries({
      buckets: [
        antigravityBucket({
          bucketId: "gemini-5h",
          label: "5h",
          window: "5h",
        }),
      ],
      observedAtIso: OBSERVED_AT_ISO,
    });
    const cards = cardsFor([
      probe("mistral", result({ entries: mistralEntries })),
      probe("antigravity-cli", result({ entries: antigravityEntries })),
    ]);

    const view = viewFor(cards, {
      prefs: { ...preferences, providerOrder: ["antigravity-cli", "mistral"] },
    });
    expect(view.cards.map((card) => card.providerId)).toEqual(["antigravity-cli", "mistral"]);
    expect(view.cards.map((card) => card.rings.length)).toEqual([1, 1]);
    for (const token of view.cards) {
      expect(token.rings[0]?.rowId.startsWith(`${token.cardId}#`)).toBe(true);
    }
  });
});
