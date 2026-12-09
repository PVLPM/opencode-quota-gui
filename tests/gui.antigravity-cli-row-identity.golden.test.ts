/**
 * Golden row identity for the official Antigravity CLI provider.
 *
 * The acceptance round found two indistinguishable "Weekly" rows: the CLI
 * reports the same window for its Gemini and its Claude/GPT model groups, and
 * the card carries no group header. Row labels now name the model group, so
 * this test pins both halves of the change: the labels are the compact
 * model-group-and-window text, and every row id stays byte-identical to the
 * bucket-id id persisted `dashboard.hiddenRows` entries already use.
 */
import { describe, expect, it } from "vitest";
import { buildProviderScopeCardId } from "../src/gui/identity.js";
import { buildProviderCards } from "../src/gui/provider-cards.js";
import { getQuotaProviderRegistration } from "../src/lib/provider-metadata.js";
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  buildAntigravityCliEntries,
} from "../src/providers/antigravity-cli.js";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const OBSERVED_AT_ISO = "2026-12-02T12:00:00.000Z";

/**
 * The provider-scope card id: a domain-separated sha256 of the provider id and
 * the `provider` scope marker, so it carries no account data.
 */
const GOLDEN_CARD_ID =
  "antigravity-cli:edbc23513a67fb59ae191cae95067b58764e4f4fb1b9af6ebb167c310ce29422";

/**
 * The three buckets a real `agy` 1.5.19 `/usage` read reported, mapped exactly
 * as the reader maps them: the CLI's own bucket ids, the window tokens it
 * printed, and the model group each id names.
 */
const GOLDEN_BUCKETS = [
  {
    groupName: "Gemini Models",
    bucketId: "gemini-weekly",
    label: "Weekly",
    modelGroup: "Gemini",
    window: "weekly",
    percentRemaining: 98,
    resetTimeIso: "2026-12-09T21:40:30.000Z",
  },
  {
    groupName: "Claude and GPT models",
    bucketId: "3p-weekly",
    label: "Weekly",
    modelGroup: "Claude/GPT",
    window: "weekly",
    percentRemaining: 100,
  },
  {
    groupName: "Claude and GPT models",
    bucketId: "3p-5h",
    label: "5h",
    modelGroup: "Claude/GPT",
    window: "5h",
    percentRemaining: 100,
  },
] as const;

function card() {
  const [built] = buildProviderCards({
    probes: [
      {
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        result: {
          attempted: true,
          entries: buildAntigravityCliEntries({
            buckets: GOLDEN_BUCKETS.map((bucket) => ({ ...bucket })),
            observedAtIso: OBSERVED_AT_ISO,
          }),
          errors: [],
        },
      },
    ],
    preferences: { accountingDetail: "summary" },
    nowMs: NOW,
  });
  return built;
}

describe("Antigravity CLI row identity (golden)", () => {
  it("composes the same row ids as before the label change", () => {
    const built = card();

    expect(built?.cardId).toBe(GOLDEN_CARD_ID);
    expect(buildProviderScopeCardId(ANTIGRAVITY_CLI_PROVIDER_ID)).toBe(GOLDEN_CARD_ID);
    expect(built?.rows.map((row) => row.rowId)).toEqual([
      `${GOLDEN_CARD_ID}#named:gemini-weekly|quota:percent`,
      `${GOLDEN_CARD_ID}#named:3p-5h|quota:percent`,
      `${GOLDEN_CARD_ID}#named:3p-weekly|quota:percent`,
    ]);
  });

  it("labels each row with its model group and window, never with its order", () => {
    expect(card()?.rows.map((row) => row.label)).toEqual([
      "Gemini Weekly",
      "Claude/GPT 5h",
      "Claude/GPT Weekly",
    ]);
  });

  it("shows the same labels in Settings as the card shows", () => {
    const declared = getQuotaProviderRegistration(
      ANTIGRAVITY_CLI_PROVIDER_ID,
    )?.optionalVisibilityRows;
    // The registration also declares the inferred Gemini five-hour bucket,
    // which no observed `/usage` read on this account has ever reported, and
    // lists the fields in the card's own order.
    expect(declared?.map((row) => row.rowKey)).toEqual([
      "named:gemini-5h",
      "named:gemini-weekly",
      "named:3p-5h",
      "named:3p-weekly",
    ]);
    // Every emitted row is named exactly as its declared control renders.
    const declaredLabels = new Map(declared?.map((row) => [row.rowKey, row.label]) ?? []);
    for (const row of card()?.rows ?? []) {
      const key = row.rowId.slice(row.rowId.indexOf("#") + 1).split("|")[0];
      expect(declaredLabels.get(key)).toBe(row.label.replace(/\s*:\s*$/u, ""));
    }
    for (const row of declared ?? []) {
      expect(row.resultType).toBe("quota");
      expect(row.kind).toBe("percent");
    }
  });

  it("rings all three reported windows in the card's own row order", () => {
    const built = card();
    // Three reported buckets: every one rings, and the tracks follow the row
    // order the card shows (model group, then shorter window first) rather than
    // window length. This account has no Gemini five-hour bucket, so — under the
    // owner's "row order decides the ring order" decision — Gemini Weekly is the
    // outer ring, Claude/GPT 5h the middle one and Claude/GPT Weekly the inner
    // one. The previous shortest-window-outermost rule put Claude/GPT 5h outside
    // and Gemini Weekly in the middle; that flip is the contract change, not a
    // regression.
    expect(built?.primaryQuotaWindows).toEqual([
      {
        rowId: `${GOLDEN_CARD_ID}#named:gemini-weekly|quota:percent`,
        slot: 0,
      },
      {
        rowId: `${GOLDEN_CARD_ID}#named:3p-5h|quota:percent`,
        slot: 1,
      },
      {
        rowId: `${GOLDEN_CARD_ID}#named:3p-weekly|quota:percent`,
        slot: 2,
      },
    ]);
  });

  it("rings only the five-hour windows once the card reports four", () => {
    const withGeminiFiveHour = buildProviderCards({
      probes: [
        {
          providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
          result: {
            attempted: true,
            entries: buildAntigravityCliEntries({
              buckets: [
                ...GOLDEN_BUCKETS.map((bucket) => ({ ...bucket })),
                {
                  groupName: "Gemini Models",
                  bucketId: "gemini-5h",
                  label: "5h",
                  modelGroup: "Gemini",
                  window: "5h",
                  percentRemaining: 40,
                },
              ],
              observedAtIso: OBSERVED_AT_ISO,
            }),
            errors: [],
          },
        },
      ],
      preferences: { accountingDetail: "summary" },
      nowMs: NOW,
    });
    // Four reported windows: the weekly ones stop ringing rather than
    // substituting for a missing five-hour bucket.
    expect(withGeminiFiveHour[0]?.primaryQuotaWindows).toEqual([
      {
        rowId: `${GOLDEN_CARD_ID}#named:gemini-5h|quota:percent`,
        slot: 0,
      },
      {
        rowId: `${GOLDEN_CARD_ID}#named:3p-5h|quota:percent`,
        slot: 1,
      },
    ]);
  });

  it("claims no plan and no account identity", () => {
    const built = card();
    // The payload reports quota buckets only: no plan field exists to show.
    expect(built && "planLabel" in built).toBe(false);
    // The CLI names no account, so the card stays provider-scoped and carries
    // no account label; leftover quota never becomes a plan claim either.
    expect(built?.cardId).toBe(buildProviderScopeCardId(ANTIGRAVITY_CLI_PROVIDER_ID));
    expect(built?.accountLabel).toBeUndefined();
  });
});
