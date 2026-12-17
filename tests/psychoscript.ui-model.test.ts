/**
 * The session header's marks, derived without a render.
 *
 * `headerTokens` is the strip's pure half: cards in, one mark per visible card
 * out. The rule pinned here is the provider contract's — a ring exists only
 * where the server packed `primaryQuotaWindows` naming a row the card actually
 * reports, so a percentage is never promoted to a plan window on its own, and a
 * card without one still says what it is instead of drawing an empty ring.
 *
 * Everything below is input → output: no host, no DOM, no time.
 */
import { describe, expect, it } from "vitest";
import type {
  PrimaryQuotaWindowRef,
  ProviderCard,
  QuotaCardRow,
} from "../src/contracts/dashboard.js";
import type { CardId, RowId } from "../src/contracts/identity.js";
import { headerTokens } from "../src/psychoscript/ui/model.js";
import type { DisplayPreferences } from "../src/ui/quota-semantics.js";

/** The used share, so a row's own `percentUsed` is the figure asserted here. */
const PREFERENCES: DisplayPreferences = { percentMode: "used", detailed: true };

/** A percent row as a provider emits one: both directions packed. */
function percentRow(rowId: string, label: string, used: number): QuotaCardRow {
  return {
    rowId: rowId as RowId,
    label,
    kind: "percent",
    resultType: "quota",
    percentUsed: used,
    percentRemaining: 100 - used,
  };
}

function card(spec: {
  readonly cardId: string;
  readonly providerLabel: string;
  readonly rows: readonly QuotaCardRow[];
  readonly primaryQuotaWindows?: readonly PrimaryQuotaWindowRef[];
}): ProviderCard {
  return {
    cardId: spec.cardId as CardId,
    providerId: spec.cardId,
    providerLabel: spec.providerLabel,
    labelSource: "provider",
    rows: [...spec.rows],
    errors: [],
    ...(spec.primaryQuotaWindows === undefined
      ? {}
      : { primaryQuotaWindows: [...spec.primaryQuotaWindows] }),
  };
}

function ref(rowId: string, slot: PrimaryQuotaWindowRef["slot"]): PrimaryQuotaWindowRef {
  return { rowId: rowId as RowId, slot };
}

describe("the session header's marks", () => {
  it("rings only the rows the server referenced, and names the rest", () => {
    const tokens = headerTokens(
      {
        providers: {
          cards: [
            // Two packed references: the rings are these rows and nothing else.
            card({
              cardId: "github-copilot",
              providerLabel: "GitHub Copilot",
              rows: [percentRow("monthly", "Monthly", 95), percentRow("weekly", "Weekly", 72)],
              primaryQuotaWindows: [ref("monthly", 0), ref("weekly", 1)],
            }),
            // A percentage row, but no reference: the strip guesses no window.
            card({
              cardId: "openai",
              providerLabel: "OpenAI",
              rows: [percentRow("daily", "Daily", 72)],
            }),
            // A reference to a row this card does not report is not a window.
            card({
              cardId: "mistral",
              providerLabel: "Mistral",
              rows: [percentRow("monthly", "Monthly", 10)],
              primaryQuotaWindows: [ref("gone", 0)],
            }),
            card({ cardId: "anthropic", providerLabel: "Anthropic", rows: [] }),
          ],
        },
      },
      PREFERENCES,
      [],
      [],
    );

    const [ringed, unmapped, dangling, bare] = tokens;

    // Each ring carries its own row's percentage, the tooltip names the rings
    // rather than every row, and the worst band among them is the mark's tone.
    expect(ringed.rings.map((ring) => [ring.rowId, ring.percent])).toEqual([
      ["monthly", 95],
      ["weekly", 72],
    ]);
    expect(ringed.details.map((detail) => detail.rowId)).toEqual(["monthly", "weekly"]);
    expect(ringed.severity).toBe("critical");
    // With a ring to name, the spoken name is the rings, not a row.
    expect(ringed.ariaLabel).toBe("GitHub Copilot: Monthly 95%, Weekly 72%");

    // No reference, so no ring — but the mark keeps its row, the worst band of
    // its rows, and is named by its first line.
    expect(unmapped.rings).toEqual([]);
    expect(unmapped.details.map((detail) => detail.rowId)).toEqual(["daily"]);
    expect(unmapped.severity).toBe("warning");
    expect(unmapped.ariaLabel).toBe("OpenAI: 72% used");

    // The dangling reference resolves to nothing, so this card has no window
    // either, and its one healthy row is what it names.
    expect(dangling.rings).toEqual([]);
    expect(dangling.severity).toBe("healthy");
    expect(dangling.ariaLabel).toBe("Mistral: 10% used");

    // Nothing to name and nothing to ring: the mark still says what it opens.
    expect(bare.rings).toEqual([]);
    expect(bare.ariaLabel).toBe("Anthropic: open quota");
  });
});
