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
import type { TemporalProviderStatus, TemporalStatusSnapshot } from "../src/contracts/temporal.js";
import type { ReadFailure } from "../src/psychoscript/data/rpc.js";
import { headerTokens } from "../src/psychoscript/ui/model.js";
import type { DisplayPreferences } from "../src/ui/quota-semantics.js";

/** One failed read, as the RPC seam reports it. */
const TIMED_OUT: ReadFailure = {
  kind: "timeout",
  status: 0,
  message: "The server did not answer in time.",
};

/** The used share, so a row's own `percentUsed` is the figure asserted here. */
const PREFERENCES: DisplayPreferences = { percentMode: "used", detailed: true };

const POLLED_AT_MS = 1_700_000_000_000;
const MINUTE_MS = 60_000;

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
  readonly stale?: true;
  readonly errors?: ProviderCard["errors"];
}): ProviderCard {
  return {
    cardId: spec.cardId as CardId,
    providerId: spec.cardId,
    providerLabel: spec.providerLabel,
    labelSource: "provider",
    rows: [...spec.rows],
    errors: spec.errors === undefined ? [] : [...spec.errors],
    ...(spec.stale === true ? { stale: true as const } : {}),
    ...(spec.primaryQuotaWindows === undefined
      ? {}
      : { primaryQuotaWindows: [...spec.primaryQuotaWindows] }),
  };
}

function ref(rowId: string, slot: PrimaryQuotaWindowRef["slot"]): PrimaryQuotaWindowRef {
  return { rowId: rowId as RowId, slot };
}

/** One provider's temporal status, as the server evaluated it. */
function temporalProvider(
  providerId: string,
  phase: TemporalProviderStatus["phase"],
  nextChangeAtMs?: number,
): TemporalProviderStatus {
  return {
    providerId,
    providerLabel: providerId,
    discovered: true,
    phase,
    models: [
      {
        modelId: `${providerId}-model`,
        state: phase === "peak" ? "peak" : "offpeak",
        intervals: [],
        ...(nextChangeAtMs === undefined ? {} : { nextChangeAtMs, nextState: "peak" as const }),
      },
    ],
    holidays: [],
  };
}

const TEMPORAL: TemporalStatusSnapshot = {
  generatedAtMs: POLLED_AT_MS,
  snapshot: { revision: "pinned-1", generatedAtMs: POLLED_AT_MS },
  providers: [
    temporalProvider("anthropic", "peak"),
    temporalProvider("zai", "offpeak", POLLED_AT_MS + 42 * MINUTE_MS),
    temporalProvider("openai", "offpeak"),
  ],
};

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

    const [ringed, unmapped, dangling] = tokens;

    // The card with no percentage row is not a token at all: 1.4.0 kept it for
    // the full panel only (`74e8fcfd:src/native/session-header-model.ts:500-504`).
    expect(tokens).toHaveLength(3);

    // Each ring carries its own row's percentage, the tooltip names the rings
    // rather than every row, and the worst band among them is the mark's tone.
    expect(ringed.rings.map((ring) => [ring.rowId, ring.percent])).toEqual([
      ["monthly", 95],
      ["weekly", 72],
    ]);
    expect(ringed.details.map((detail) => detail.rowId)).toEqual(["monthly", "weekly"]);
    expect(ringed.severity).toBe("critical");
    // The rings are named with the reader's mode and their band, after the
    // provider identity 1.4.0 put first (`74e8fcfd:src/native/session-header-model.ts:203-231`).
    expect(ringed.ariaLabel).toBe(
      "GitHub Copilot. Monthly 95% used, critical; Weekly 72% used, warning",
    );

    // No reference, so no ring - but the mark keeps its row and the worst band
    // of its rows, and says the preview holds the details.
    expect(unmapped.rings).toEqual([]);
    expect(unmapped.details.map((detail) => detail.rowId)).toEqual(["daily"]);
    expect(unmapped.severity).toBe("warning");
    expect(unmapped.ariaLabel).toBe("OpenAI. Quota details in preview");

    // The dangling reference resolves to nothing, so this card has no window
    // either, and its one healthy row is still not a ring.
    expect(dangling.rings).toEqual([]);
    expect(dangling.severity).toBe("healthy");
    expect(dangling.ariaLabel).toBe("Mistral. Quota details in preview");
  });

  it("draws no mark from a stale answer, a stale card or a failing one", () => {
    const fresh = card({
      cardId: "github-copilot",
      providerLabel: "GitHub Copilot",
      rows: [percentRow("monthly", "Monthly", 20)],
    });
    // A card whose rows are last-known rather than this poll's answer.
    const staleCard = card({
      cardId: "openai",
      providerLabel: "OpenAI",
      rows: [percentRow("daily", "Daily", 30)],
      stale: true,
    });
    // A card that reports its own failure: its percentage is no answer either.
    const failing = card({
      cardId: "google",
      providerLabel: "Google",
      rows: [percentRow("daily", "Daily", 40)],
      errors: [{ label: "Quota", message: "The plan read timed out." }],
    });
    const cards = [fresh, staleCard, failing];

    // A stale answer draws no marks at all: v1.4.0 built no header card from
    // last-known values (`74e8fcfd:src/native/session-header-model.ts:534-539`).
    expect(headerTokens({ stale: true, providers: { cards } }, PREFERENCES, [], [])).toEqual([]);

    // One card's own staleness or failure drops that card and nothing else
    // (`74e8fcfd:src/native/session-header-model.ts:554`), so the strip never
    // rings a figure the panel calls stale or failed.
    expect(
      headerTokens({ providers: { cards } }, PREFERENCES, [], []).map((token) => token.key),
    ).toEqual(["github-copilot"]);
  });

  it("draws no mark from an answer a failed refresh left behind", () => {
    const kept = card({
      cardId: "github-copilot",
      providerLabel: "GitHub Copilot",
      rows: [percentRow("monthly", "Monthly", 20)],
    });
    const snapshot = { providers: { cards: [kept] } };

    // A failed read keeps the answer it had and sets the failure, so nothing in
    // the snapshot is marked stale on its own (`src/psychoscript/ui/state.ts`).
    // v1.4.0 dropped every header card for it anyway: its `input.stale` was the
    // read's own error, not the payload's flag
    // (`74e8fcfd:src/native/session-header-model.ts:534-539`,
    // `74e8fcfd:src/ui/view-model.ts:186-191`).
    expect(headerTokens(snapshot, PREFERENCES, [], [], TIMED_OUT)).toEqual([]);

    // The same answer with the read intact draws its mark, so the case above is
    // the failure's doing and not the snapshot's shape.
    expect(headerTokens(snapshot, PREFERENCES, [], []).map((token) => token.key)).toEqual([
      "github-copilot",
    ]);
  });

  it("keeps each ring on the server's slot when a middle window is missing", () => {
    const tokens = headerTokens(
      {
        providers: {
          cards: [
            card({
              cardId: "github-copilot",
              providerLabel: "GitHub Copilot",
              rows: [percentRow("outer", "5h", 20), percentRow("inner", "Weekly", 40)],
              // The server's tracks, given out of array order: slot 2 is the
              // inner ring and slot 0 the outer one.
              primaryQuotaWindows: [ref("inner", 2), ref("outer", 0)],
            }),
          ],
        },
      },
      PREFERENCES,
      [],
      [],
    );

    // The track is the data's slot, never the ring's position in the array:
    // the missing middle leaves its track empty. v1.4.0's model re-packed the
    // survivors outward (`74e8fcfd:src/native/session-header-model.ts:190-200`);
    // the repository's ring contract keeps the server's slot instead.
    expect(tokens[0]?.rings.map((ring) => [ring.rowId, ring.slot])).toEqual([
      ["outer", 0],
      ["inner", 2],
    ]);
  });

  it("carries the peak state the temporal answer evaluated", () => {
    const cards = ["anthropic", "zai", "openai"].map((providerId) =>
      card({
        cardId: providerId,
        providerLabel: providerId,
        rows: [percentRow("window", "5h", 10)],
      }),
    );
    const snapshot = { providers: { cards }, temporal: TEMPORAL };

    // Red inside a Peak, amber for one within the hour, and nothing for a
    // provider that is merely off-peak.
    expect(headerTokens(snapshot, PREFERENCES, [], []).map((token) => token.peak)).toEqual([
      "now",
      "soon",
      undefined,
    ]);

    // The settings switch removes the state, as v1.4.0 dropped its peak on it.
    const switchedOff = headerTokens(
      snapshot,
      { ...PREFERENCES, temporalProviderOverrides: { zai: false } },
      [],
      [],
    );
    expect(switchedOff.map((token) => token.peak)).toEqual(["now", undefined, undefined]);
  });

  it("shows the red dot for a mixed provider, as 1.4.0's per-model check did", () => {
    // One exact model in Peak and another off-peak: the server calls the
    // provider mixed, and 1.4.0 still returned the red dot because it asked
    // each model, not the summary (`74e8fcfd:src/native/session-header-model.ts:286-301`).
    const mixed: TemporalProviderStatus = {
      providerId: "anthropic",
      providerLabel: "Anthropic",
      discovered: true,
      phase: "mixed",
      models: [
        { modelId: "claude-opus", state: "peak", intervals: [] },
        { modelId: "claude-haiku", state: "offpeak", intervals: [] },
      ],
      holidays: [],
    };
    const temporal: TemporalStatusSnapshot = { ...TEMPORAL, providers: [mixed] };
    const tokens = headerTokens(
      {
        providers: {
          cards: [
            card({
              cardId: "anthropic",
              providerLabel: "Anthropic",
              rows: [percentRow("window", "5h", 10)],
            }),
          ],
        },
        temporal,
      },
      PREFERENCES,
      [],
      [],
    );
    expect(tokens[0]?.peak).toBe("now");
  });

  it("never rings a row that is not a primary window percentage", () => {
    // The reference resolves to a real row, but a spend row may not ring even
    // when the server names it: 1.4.0 repeated the DTO's result-type guard
    // (`74e8fcfd:src/native/session-header-model.ts:135-146`).
    const spend = percentRow("spend", "Spend", 40);
    spend.resultType = "spend";
    const tokens = headerTokens(
      {
        providers: {
          cards: [
            card({
              cardId: "github-copilot",
              providerLabel: "GitHub Copilot",
              rows: [spend],
              primaryQuotaWindows: [ref("spend", 0)],
            }),
          ],
        },
      },
      PREFERENCES,
      [],
      [],
    );
    expect(tokens[0]?.rings).toEqual([]);
  });

  it("leaves a hidden card out of the strip", () => {
    const shown = card({
      cardId: "github-copilot",
      providerLabel: "GitHub Copilot",
      rows: [percentRow("monthly", "Monthly", 20)],
    });
    const hidden = card({
      cardId: "openai",
      providerLabel: "OpenAI",
      rows: [percentRow("daily", "Daily", 30)],
    });

    expect(
      headerTokens({ providers: { cards: [shown, hidden] } }, PREFERENCES, ["openai"], []).map(
        (token) => token.key,
      ),
    ).toEqual(["github-copilot"]);
  });
});
