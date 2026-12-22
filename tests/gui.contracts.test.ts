import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildSyntheticUsageActivity,
  buildSyntheticUsageSnapshot,
} from "../scripts/fixtures/synthetic-usage.mjs";
import { DASHBOARD_CONTRACT_VERSION, type SessionNode } from "../src/contracts/dashboard.js";
import {
  isHomeSnapshot,
  isQuotaSnapshot,
  isUsageActivitySnapshot,
  isUsageSnapshot,
} from "../src/contracts/dto-guards.js";
import {
  DASHBOARD_EVENT_TOPICS,
  isCostedTokens,
  isDashboardEvent,
  isTokenStack,
  sumTokenStack,
} from "../src/contracts/guards.js";
import { buildRowKey, type CardId, composeRowId } from "../src/contracts/identity.js";
import {
  DEFAULT_RANGE_KEY,
  isRangeKey,
  planRangeBuckets,
  RANGE_KEYS,
  rangeBucketUnit,
  rangeWindow,
} from "../src/contracts/ranges.js";
import { isUsageRangeKey, USAGE_RANGE_KEYS } from "../src/contracts/usage.js";
import { isUsageActivityQuery } from "../src/contracts/usage-activity.js";
import { parseUsageActivitySnapshot, parseUsageSnapshot } from "../src/ui/dashboard-client.js";
import { homeSnapshot } from "./fixtures/gui-ui-fixtures.js";

const NOW = Date.parse("2026-10-18T10:30:00.000Z");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

it("keeps node agent optional and additive on contract revision 2", () => {
  const metadata: Pick<SessionNode, "agent"> = { agent: "build" };
  const unknown: Pick<SessionNode, "agent"> = {};
  expect(metadata.agent).toBe("build");
  expect(unknown.agent).toBeUndefined();
  expect(DASHBOARD_CONTRACT_VERSION).toBe(2);
});

function expectContiguous(buckets: { startMs: number; endMs: number }[]): void {
  expect(buckets.length).toBeGreaterThan(0);
  for (let index = 1; index < buckets.length; index++) {
    expect(buckets[index]?.startMs).toBe(buckets[index - 1]?.endMs);
  }
}

describe("GUI contract range vocabulary", () => {
  it("exposes the four frozen range keys and the 7d default", () => {
    expect(RANGE_KEYS).toEqual(["24h", "7d", "30d", "lifetime"]);
    expect(DEFAULT_RANGE_KEY).toBe("7d");
  });

  it("accepts only the frozen range keys", () => {
    expect(RANGE_KEYS.every((key) => isRangeKey(key))).toBe(true);
    expect(isRangeKey("1d")).toBe(false);
    expect(isRangeKey("LIFETIME")).toBe(false);
    expect(isRangeKey(null)).toBe(false);
    expect(isRangeKey(24)).toBe(false);
  });

  it("keeps the Usage range vocabulary separate from Analytics", () => {
    expect(USAGE_RANGE_KEYS).toEqual(["current", "24h", "7d", "30d", "lifetime"]);
    expect(USAGE_RANGE_KEYS.every((key) => isUsageRangeKey(key))).toBe(true);
    expect(isUsageRangeKey("current")).toBe(true);
    expect(isUsageRangeKey("1d")).toBe(false);
    expect(isUsageRangeKey("Lifetime")).toBe(false);
    expect(isUsageRangeKey(undefined)).toBe(false);
  });

  it("builds exact rolling windows [now - duration, now)", () => {
    expect(rangeWindow("24h", NOW)).toEqual({ sinceMs: NOW - DAY_MS, untilMs: NOW });
    expect(rangeWindow("7d", NOW)).toEqual({ sinceMs: NOW - 7 * DAY_MS, untilMs: NOW });
    expect(rangeWindow("30d", NOW)).toEqual({ sinceMs: NOW - 30 * DAY_MS, untilMs: NOW });
    expect(rangeWindow("lifetime", NOW)).toEqual({ untilMs: NOW });
  });

  it("uses hourly buckets for 24h and daily buckets for every other range", () => {
    expect(rangeBucketUnit("24h")).toBe("hour");
    expect(rangeBucketUnit("7d")).toBe("day");
    expect(rangeBucketUnit("30d")).toBe("day");
    expect(rangeBucketUnit("lifetime")).toBe("day");
  });

  it("clips a partial hour at each edge of the 24h window", () => {
    const buckets = planRangeBuckets("24h", NOW);

    expect(buckets).toHaveLength(25);
    expect(buckets[0]).toEqual({ startMs: NOW - DAY_MS, endMs: NOW - 23 * HOUR_MS - 30 * 60_000 });
    expect(buckets[1]).toEqual({
      startMs: NOW - 23 * HOUR_MS - 30 * 60_000,
      endMs: NOW - 22 * HOUR_MS - 30 * 60_000,
    });
    expect(buckets[buckets.length - 1]).toEqual({
      startMs: Date.parse("2026-10-18T10:00:00.000Z"),
      endMs: NOW,
    });
    expectContiguous(buckets);
  });

  it("renders exactly 24 hourly buckets when now sits on the hour", () => {
    const onHour = Date.parse("2026-10-18T10:00:00.000Z");
    const buckets = planRangeBuckets("24h", onHour);

    expect(buckets).toHaveLength(24);
    expect(buckets[0]).toEqual({ startMs: onHour - DAY_MS, endMs: onHour - 23 * HOUR_MS });
    expect(buckets[buckets.length - 1]).toEqual({ startMs: onHour - HOUR_MS, endMs: onHour });
    expectContiguous(buckets);
  });

  it("clips partial UTC days at the edges of the 7d and 30d windows", () => {
    const week = planRangeBuckets("7d", NOW);
    expect(week).toHaveLength(8);
    expect(week[0]).toEqual({
      startMs: NOW - 7 * DAY_MS,
      endMs: Date.parse("2026-10-12T00:00:00.000Z"),
    });
    expect(week[week.length - 1]).toEqual({
      startMs: Date.parse("2026-10-18T00:00:00.000Z"),
      endMs: NOW,
    });
    expectContiguous(week);

    const month = planRangeBuckets("30d", NOW);
    expect(month).toHaveLength(31);
    expect(month[0]).toEqual({
      startMs: NOW - 30 * DAY_MS,
      endMs: Date.parse("2026-09-19T00:00:00.000Z"),
    });
    expect(month[month.length - 1]).toEqual({
      startMs: Date.parse("2026-10-18T00:00:00.000Z"),
      endMs: NOW,
    });
    expectContiguous(month);
  });

  it("renders exact 7 and 30 day spans when now sits on a UTC midnight", () => {
    const midnight = Date.parse("2026-10-18T00:00:00.000Z");
    expect(planRangeBuckets("7d", midnight)).toHaveLength(7);
    expect(planRangeBuckets("30d", midnight)).toHaveLength(30);
  });

  it("zero-fills lifetime from the earliest activity with no fixed bucket cap", () => {
    const earliest = Date.parse("2026-09-03T05:00:00.000Z");
    const buckets = planRangeBuckets("lifetime", NOW, earliest);

    expect(buckets).toHaveLength(46);
    expect(buckets[0]).toEqual({
      startMs: Date.parse("2026-09-03T00:00:00.000Z"),
      endMs: Date.parse("2026-09-04T00:00:00.000Z"),
    });
    expect(buckets[buckets.length - 1]).toEqual({
      startMs: Date.parse("2026-10-18T00:00:00.000Z"),
      endMs: NOW,
    });
    expectContiguous(buckets);

    const longer = planRangeBuckets("lifetime", NOW, earliest - 10 * DAY_MS);
    expect(longer).toHaveLength(buckets.length + 10);
  });

  it("returns one current-UTC-day bucket for an empty lifetime", () => {
    expect(planRangeBuckets("lifetime", NOW)).toEqual([
      { startMs: Date.parse("2026-10-18T00:00:00.000Z"), endMs: NOW },
    ]);

    const midnight = Date.parse("2026-10-18T00:00:00.000Z");
    expect(planRangeBuckets("lifetime", midnight)).toEqual([
      { startMs: midnight, endMs: midnight },
    ]);
  });

  it("rejects a non-finite now instead of looping", () => {
    expect(() => planRangeBuckets("24h", Number.NaN)).toThrow(/finite/);
    expect(() => planRangeBuckets("lifetime", Number.POSITIVE_INFINITY)).toThrow(/finite/);
  });
});

describe("usage activity query contract", () => {
  const providerIds = ["openai"];

  it("accepts sorted non-overlapping half-open intervals", () => {
    expect(
      isUsageActivityQuery({
        intervals: [
          { startMs: 0, endMs: 10 },
          { startMs: 10, endMs: 20 },
        ],
        providerIds,
      }),
    ).toBe(true);
  });

  it("rejects overlapping, unsorted, degenerate, and non-finite intervals", () => {
    expect(
      isUsageActivityQuery({
        intervals: [
          { startMs: 0, endMs: 10 },
          { startMs: 9, endMs: 20 },
        ],
        providerIds,
      }),
    ).toBe(false);
    expect(
      isUsageActivityQuery({
        intervals: [
          { startMs: 10, endMs: 20 },
          { startMs: 0, endMs: 10 },
        ],
        providerIds,
      }),
    ).toBe(false);
    expect(isUsageActivityQuery({ intervals: [{ startMs: 10, endMs: 10 }], providerIds })).toBe(
      false,
    );
    expect(
      isUsageActivityQuery({
        intervals: [{ startMs: Number.POSITIVE_INFINITY, endMs: 10 }],
        providerIds,
      }),
    ).toBe(false);
  });

  it("rejects empty or non-string runtime provider ids", () => {
    expect(isUsageActivityQuery({ intervals: [{ startMs: 0, endMs: 1 }], providerIds: [""] })).toBe(
      false,
    );
    expect(isUsageActivityQuery({ intervals: [{ startMs: 0, endMs: 1 }], providerIds: [1] })).toBe(
      false,
    );
  });
});

describe("GUI contract guards", () => {
  const stack = { input: 10, cacheRead: 3, cacheWrite: 4, output: 5, reasoning: 2 };
  const costed = {
    ...stack,
    total: 24,
    apiEquivalentCostUsd: 1.5,
    unpricedTokens: 0,
    unknownTokens: 0,
  };

  it("sums the five additive token categories", () => {
    expect(sumTokenStack(stack)).toBe(24);
  });

  it("accepts a valid TokenStack and rejects malformed values", () => {
    expect(isTokenStack(stack)).toBe(true);
    expect(isTokenStack({ ...stack, input: -1 })).toBe(false);
    expect(isTokenStack({ ...stack, output: Number.NaN })).toBe(false);
    expect(isTokenStack({ ...stack, reasoning: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isTokenStack({ ...stack, reasoning: "2" })).toBe(false);
    expect(isTokenStack({ input: 1, output: 2 })).toBe(false);
    expect(isTokenStack(null)).toBe(false);
    expect(isTokenStack([1, 2, 3, 4, 5])).toBe(false);
  });

  it("accepts a valid CostedTokens and rejects a total that contradicts the categories", () => {
    expect(isCostedTokens(costed)).toBe(true);
    expect(isCostedTokens({ ...costed, apiEquivalentCostUsd: null })).toBe(true);
    expect(isCostedTokens({ ...costed, total: 25 })).toBe(false);
    expect(isCostedTokens({ ...costed, apiEquivalentCostUsd: "1.5" })).toBe(false);
    expect(isCostedTokens({ ...costed, unpricedTokens: -1 })).toBe(false);
    expect(isCostedTokens({ ...costed, recordedCostUsd: 0.5, recordedCostTokens: 10 })).toBe(true);
    expect(isCostedTokens({ ...costed, recordedCostUsd: -1 })).toBe(false);
    expect(isCostedTokens({ ...costed, recordedCostTokens: Number.NaN })).toBe(false);
  });

  it("accepts only the three frozen SSE topics with an optional visibility scope", () => {
    expect(DASHBOARD_EVENT_TOPICS).toEqual([
      "quota.changed",
      "sessions.changed",
      "settings.changed",
    ]);
    expect(isDashboardEvent({ topic: "quota.changed", at: 123 })).toBe(true);
    expect(isDashboardEvent({ topic: "settings.changed", at: 123, scope: "visibility" })).toBe(
      true,
    );
    expect(isDashboardEvent({ topic: "other", at: 123 })).toBe(false);
    expect(isDashboardEvent({ topic: "quota.changed", at: "123" })).toBe(false);
    expect(isDashboardEvent({ topic: "quota.changed", at: 123, scope: "everything" })).toBe(false);
    expect(isDashboardEvent(null)).toBe(false);
  });

  it("validates the retained-card, provisional and exact-error literals", () => {
    const snapshot = homeSnapshot();
    expect(isHomeSnapshot(snapshot)).toBe(true);
    expect(isHomeSnapshot({ ...snapshot, provisional: true })).toBe(true);
    expect(isHomeSnapshot({ ...snapshot, exactError: "The exact read failed." })).toBe(true);
    expect(isHomeSnapshot({ ...snapshot, provisional: false })).toBe(false);
    expect(isHomeSnapshot({ ...snapshot, exactError: 7 })).toBe(false);

    const quota = {
      generatedAtMs: NOW,
      stale: false,
      timeZone: "UTC",
      providers: {
        cards: [
          {
            cardId: "openai:test",
            providerId: "openai",
            providerLabel: "OpenAI",
            labelSource: "provider",
            rows: [],
            errors: [],
          },
        ],
        enabledProviders: "auto",
        polledAtMs: NOW,
      },
    };
    const card = quota.providers.cards[0];
    expect(isQuotaSnapshot(quota)).toBe(true);
    expect(
      isQuotaSnapshot({
        ...quota,
        providers: { ...quota.providers, cards: [{ ...card, stale: true }] },
      }),
    ).toBe(true);
    expect(
      isQuotaSnapshot({
        ...quota,
        providers: { ...quota.providers, cards: [{ ...card, stale: false }] },
      }),
    ).toBe(false);
  });

  it("accepts the synthetic usage history and rejects malformed windows", () => {
    const snapshot = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
    expect(isUsageSnapshot(snapshot)).toBe(true);

    // The zone table is additive: absent from a server older than the field, and
    // validated for order and offset range when present.
    const table = [
      { fromMs: NOW - 86_400_000, offsetSeconds: 3600 },
      { fromMs: NOW + 86_400_000, offsetSeconds: 7200 },
    ];
    expect(isUsageSnapshot({ ...snapshot, utcOffsets: table })).toBe(true);
    expect(isUsageSnapshot({ ...snapshot, utcOffsets: undefined })).toBe(true);
    expect(isUsageSnapshot({ ...snapshot, utcOffsets: [] })).toBe(true);
    expect(isUsageSnapshot({ ...snapshot, utcOffsets: [table[1], table[0]] })).toBe(false);
    expect(
      isUsageSnapshot({ ...snapshot, utcOffsets: [{ fromMs: NOW, offsetSeconds: 3599.5 }] }),
    ).toBe(false);
    expect(isUsageSnapshot({ ...snapshot, utcOffsets: [table[0], { ...table[0] }] })).toBe(false);

    expect(
      isUsageSnapshot({
        ...snapshot,
        accounts: [
          {
            ...snapshot.accounts[0],
            windows: [{ ...snapshot.accounts[0].windows[0], points: [] }],
          },
        ],
      }),
    ).toBe(false);

    const account = snapshot.accounts[0];
    const window = account.windows[0];
    expect(
      isUsageSnapshot({
        ...snapshot,
        accounts: [
          {
            ...account,
            windows: [
              {
                ...window,
                intervals: [
                  {
                    ...window.intervals[0],
                    activity: [{ ...window.intervals[0].activity[0], model: 99 }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    ).toBe(false);

    expect(isUsageSnapshot({ ...snapshot, range: "90d" })).toBe(false);
    expect(isUsageSnapshot({ ...snapshot, accounts: "nope" })).toBe(false);
    expect(isUsageSnapshot({ ...snapshot, models: [{ providerId: "openai" }] })).toBe(false);
    expect(
      isUsageSnapshot({
        ...snapshot,
        importedActivity: [{ ...snapshot.importedActivity[0], harness: "other" }],
      }),
    ).toBe(false);
    expect(
      isUsageSnapshot({
        ...snapshot,
        importedActivity: [{ ...snapshot.importedActivity[0], totals: { input: 1 } }],
      }),
    ).toBe(false);
  });

  it("guards the recorded-activity enrichment: no state, scope or total is optional", () => {
    const snapshot = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const recorded = snapshot.accounts[0]!;

    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
    // A chart payload is not an enrichment payload and vice versa.
    expect(isUsageActivitySnapshot(buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW }))).toBe(
      false,
    );
    expect(isUsageSnapshot(snapshot)).toBe(false);
    // Unknown states and scopes are rejected instead of read as activity.
    expect(isUsageActivitySnapshot({ ...snapshot, accounts: [{ ...recorded, state: "x" }] })).toBe(
      false,
    );
    expect(isUsageActivitySnapshot({ ...snapshot, accounts: [{ ...recorded, scope: "x" }] })).toBe(
      false,
    );
    // A recorded entry without its totals is missing, not zero.
    expect(
      isUsageActivitySnapshot({
        ...snapshot,
        accounts: [{ accountKey: recorded.accountKey, providerId: "openai", state: "recorded" }],
      }),
    ).toBe(false);
    expect(
      isUsageActivitySnapshot({
        ...snapshot,
        accounts: [{ ...recorded, incomplete: "no" }],
      }),
    ).toBe(false);
    // The sync marker is an optional boolean display state and nothing else.
    expect(
      isUsageActivitySnapshot({ ...snapshot, accounts: [{ ...recorded, syncing: true }] }),
    ).toBe(true);
    expect(
      isUsageActivitySnapshot({ ...snapshot, accounts: [{ ...recorded, syncing: "yes" }] }),
    ).toBe(false);
    // A window's pool is an optional non-negative integer identity.
    const activityWindow = recorded.windows[0];
    if (activityWindow === undefined) throw new Error("the fixture has no window");
    const withPool = (pool: unknown) => ({
      ...snapshot,
      accounts: [
        {
          ...recorded,
          windows: [{ ...activityWindow, pool }, ...recorded.windows.slice(1)],
        },
        ...snapshot.accounts.slice(1),
      ],
    });
    expect(isUsageActivitySnapshot(withPool(0))).toBe(true);
    expect(isUsageActivitySnapshot(withPool(undefined))).toBe(true);
    for (const bad of [-1, 1.5, "1"]) {
      expect(isUsageActivitySnapshot(withPool(bad))).toBe(false);
    }
    expect(parseUsageActivitySnapshot(withPool(2)).accounts[0]?.windows?.[0]?.pool).toBe(2);
    expect(
      isUsageActivitySnapshot({
        ...snapshot,
        accounts: [{ ...recorded, windows: [{ rowId: "x", intervals: [{}] }] }],
      }),
    ).toBe(false);
    expect(isUsageActivitySnapshot({ ...snapshot, span: { startMs: 2, endMs: 1 } })).toBe(false);
  });

  it("keeps guard and HTTP parser parity for imported activity", () => {
    const snapshot = buildSyntheticUsageSnapshot({ range: "7d", nowMs: NOW });
    const imported = snapshot.importedActivity[0]!;
    const model = imported.models[0]!;
    const reversed = {
      ...snapshot,
      importedActivity: [{ ...imported, span: { startMs: NOW, endMs: NOW - 1 } }],
    };
    const estimated = {
      ...snapshot,
      importedActivity: [
        {
          ...imported,
          models: [
            {
              ...model,
              estimatedBurnPercentPoints: 5,
              efforts: [{ ...model.efforts[0]!, estimatedBurnPercentPoints: 5 }],
            },
          ],
        },
      ],
    };
    for (const payload of [reversed, estimated]) {
      expect(isUsageSnapshot(payload)).toBe(false);
      expect(() => parseUsageSnapshot(payload)).toThrow();
    }
    expect(isUsageSnapshot(snapshot)).toBe(true);
    expect(() => parseUsageSnapshot(snapshot)).not.toThrow();
  });

  it("keeps guard and HTTP parser parity for per-model interval tokens", () => {
    const snapshot = buildSyntheticUsageActivity({ range: "7d", nowMs: NOW });
    const recorded = snapshot.accounts[0];
    const window = recorded.windows[0];
    const interval = window.intervals[0];
    const model = interval.models[0];
    expect(model).toBeDefined();
    // One interval of this account varied, everything else as the fixture has it.
    const withInterval = (changed: Record<string, unknown>) => ({
      ...snapshot,
      accounts: [
        {
          ...recorded,
          windows: [
            { ...window, intervals: [{ ...interval, ...changed }, ...window.intervals.slice(1)] },
            ...recorded.windows.slice(1),
          ],
        },
        ...snapshot.accounts.slice(1),
      ],
    });

    // The field is optional, so a producer that names no model is still valid.
    expect(isUsageActivitySnapshot(withInterval({ models: undefined }))).toBe(true);
    const rejected = [
      // A row always names its model, and its steps are a count.
      withInterval({ models: [{ ...model, modelId: 1 }] }),
      withInterval({ models: [{ ...model, stepCount: -1 }] }),
      // The token stack is not optional either.
      withInterval({ models: [{ ...model, tokens: {} }] }),
      // A list, never a string.
      withInterval({ models: "nope" }),
    ];
    for (const payload of rejected) {
      expect(isUsageActivitySnapshot(payload)).toBe(false);
      expect(() => parseUsageActivitySnapshot(payload)).toThrow();
    }
    expect(isUsageActivitySnapshot(snapshot)).toBe(true);
    expect(
      parseUsageActivitySnapshot(snapshot).accounts[0]?.windows?.[0]?.intervals[0]?.models,
    ).toEqual(interval.models);
  });

  it("freezes contract version 2 for the required timeZone payload fields", () => {
    expect(DASHBOARD_CONTRACT_VERSION).toBe(2);
  });

  it("accepts optional aligned project buckets and rejects malformed arrays", () => {
    const snapshot = homeSnapshot();
    const project = snapshot.projects[0];
    const bucket = snapshot.usage.buckets[0];
    if (!project || !bucket) throw new Error("home fixture is missing a project or bucket");

    // Aggregate-only payloads stay valid; aligned contributions are additive.
    expect(isHomeSnapshot(snapshot)).toBe(true);
    expect(
      isHomeSnapshot({
        ...snapshot,
        projects: [{ ...project, buckets: snapshot.usage.buckets.map((entry) => entry.tokens) }],
      }),
    ).toBe(true);

    expect(isHomeSnapshot({ ...snapshot, projects: [{ ...project, buckets: "nope" }] })).toBe(
      false,
    );
    // Alignment is part of the contract: one short array must be rejected whole.
    expect(
      isHomeSnapshot({
        ...snapshot,
        projects: [
          { ...project, buckets: snapshot.usage.buckets.slice(0, 1).map((e) => e.tokens) },
        ],
      }),
    ).toBe(false);
    expect(
      isHomeSnapshot({
        ...snapshot,
        projects: [{ ...project, buckets: [{ ...bucket.tokens, total: 999 }] }],
      }),
    ).toBe(false);
  });
});

describe("GUI contract identity seam", () => {
  it("builds stable typed row keys and never a display label or ordinal", () => {
    expect(buildRowKey({ kind: "window", window: "day" })).toBe("window:day");
    expect(buildRowKey({ kind: "component", component: "total_balance" })).toBe(
      "component:total_balance",
    );
    expect(buildRowKey({ kind: "named", name: "gift-credits" })).toBe("named:gift-credits");
    expect(buildRowKey({ kind: "aggregate" })).toBe("aggregate");
    expect(buildRowKey({ kind: "explicit", key: "primary" })).toBe("primary");
  });

  it("rejects an empty explicit row key", () => {
    expect(() => buildRowKey({ kind: "explicit", key: "  " })).toThrow(/row key/);
    expect(() => buildRowKey({ kind: "named", name: "" })).toThrow(/row key/);
  });

  it("composes row ids as cardId#rowKey without hashing in contracts", () => {
    // SAFETY: CardId is a compile-time-only string brand; the literal below is the
    // exact id text asserted by this test.
    const cardId = "openai:deadbeef" as CardId;
    const rowId = composeRowId(cardId, buildRowKey({ kind: "window", window: "five_hour" }));
    expect(rowId).toBe("openai:deadbeef#window:five_hour");
  });

  it("keeps contracts free of Node imports and hashing", () => {
    const contractsDir = fileURLToPath(new URL("../src/contracts", import.meta.url));
    const files = readdirSync(contractsDir).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(join(contractsDir, file), "utf8");
      expect(source, file).not.toMatch(/from\s+["']node:/);
      expect(source, file).not.toMatch(/createHash|createHmac|sha256|digest\(/i);
    }
  });
});
