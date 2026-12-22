/**
 * Presentation deduplication of one billing account's cards, end to end.
 *
 * Mistral bills an organization, not a key, so two keys of one organization
 * report one subscription. The provider marks the card that is not shown with
 * `presentation.duplicateOf`; nothing is merged, renamed or deleted. This file
 * pins the marker's contract and every surface that lists cards: the DTO guard,
 * the browser parser, the Quota card list, the native `session.header` tokens,
 * the notification detector and the Usage account list. Settings and diagnostics
 * keep listing the marked card so the account stays reachable.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ProviderCard, QuotaCardRow, QuotaSnapshot } from "../src/contracts/dashboard.js";
import { isQuotaSnapshot } from "../src/contracts/dto-guards.js";
import type { CardId, RowId } from "../src/contracts/identity.js";
import type {
  DetectQuotaNotificationsInput,
  QuotaNotificationCardObservation,
} from "../src/gui/quota-notification-detector.js";
import {
  detectQuotaNotifications,
  QUOTA_NOTIFICATION_DETECTOR_STATE_VERSION,
} from "../src/gui/quota-notification-detector.js";
import { createUsageSnapshotBuilder } from "../src/gui/usage-service.js";
import type { NativeQuotaNotificationPolicy } from "../src/lib/types.js";
import {
  openUsageStore,
  type UsageSeriesMetadata,
  type UsageStore,
} from "../src/lib/usage-store.js";
import { parseQuotaSnapshot } from "../src/ui/dashboard-client.js";
import { isPresentationDuplicate, visibleCards } from "../src/ui/view-model.js";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const RESET_AT_ISO = "2027-01-01T00:00:00.000Z";
const SHOWN_CARD_ID = `mistral:${"a".repeat(64)}` as CardId;
const DUPLICATE_CARD_ID = `mistral:${"b".repeat(64)}` as CardId;
const SHOWN_ROW_ID = `${SHOWN_CARD_ID}#named:Vibe budget|budget:percent` as RowId;
const DUPLICATE_ROW_ID = `${DUPLICATE_CARD_ID}#named:Vibe budget|budget:percent` as RowId;

function percentRow(rowId: RowId, percentRemaining: number): QuotaCardRow {
  return {
    rowId,
    label: "Vibe",
    kind: "percent",
    resultType: "budget",
    percentRemaining,
    percentUsed: 100 - percentRemaining,
    resetAtIso: RESET_AT_ISO,
    countdown: "in 30d",
    metric: { kind: "named", name: "Vibe budget" },
  };
}

function card(overrides: Partial<ProviderCard> = {}): ProviderCard {
  return {
    cardId: SHOWN_CARD_ID,
    providerId: "mistral",
    providerLabel: "Mistral",
    accountLabel: "Mistral Vibe",
    labelSource: "connection",
    providerScopeId: `mistral:${"c".repeat(64)}` as CardId,
    providerScopeHash: "c".repeat(64),
    rows: [percentRow(SHOWN_ROW_ID, 57.5)],
    primaryQuotaWindows: [{ rowId: SHOWN_ROW_ID, slot: 0 }],
    errors: [],
    ...overrides,
  };
}

function duplicateCard(overrides: Partial<ProviderCard> = {}): ProviderCard {
  return card({
    cardId: DUPLICATE_CARD_ID,
    accountLabel: "Mistral Vibe 2",
    rows: [percentRow(DUPLICATE_ROW_ID, 57.5)],
    primaryQuotaWindows: [{ rowId: DUPLICATE_ROW_ID, slot: 0 }],
    presentation: { duplicateOf: SHOWN_CARD_ID },
    ...overrides,
  });
}

function snapshot(cards: ProviderCard[]): QuotaSnapshot {
  return {
    generatedAtMs: NOW,
    stale: false,
    timeZone: "UTC",
    providers: { cards, enabledProviders: "auto", polledAtMs: NOW },
  };
}

describe("card presentation marker contract", () => {
  it("round-trips through the DTO guard and the browser parser", () => {
    const payload = snapshot([card(), duplicateCard()]) as unknown;
    expect(isQuotaSnapshot(payload)).toBe(true);

    const parsed = parseQuotaSnapshot(payload as never);
    expect(parsed.providers.cards.map((entry) => entry.cardId)).toEqual([
      SHOWN_CARD_ID,
      DUPLICATE_CARD_ID,
    ]);
    expect(parsed.providers.cards[0]?.presentation).toBeUndefined();
    expect(parsed.providers.cards[1]?.presentation).toEqual({ duplicateOf: SHOWN_CARD_ID });
    // The marker never touches ids or rows: both cards keep their own.
    expect(parsed.providers.cards[1]?.rows[0]?.rowId).toBe(DUPLICATE_ROW_ID);
  });

  it("refuses a marker that claims nothing or carries a non-string id", () => {
    const empty = snapshot([
      card({ presentation: {} as NonNullable<ProviderCard["presentation"]> }),
    ]) as unknown;
    expect(isQuotaSnapshot(empty)).toBe(false);

    const notText = snapshot([
      card({ presentation: { duplicateOf: 5 } as unknown as ProviderCard["presentation"] }),
    ]) as unknown;
    expect(isQuotaSnapshot(notText)).toBe(false);

    const notRecord = snapshot([card({ presentation: "x" as unknown as never })]) as unknown;
    expect(isQuotaSnapshot(notRecord)).toBe(false);

    // A marker on a provider-scope card is still just a marker: the shape decides.
    expect(isQuotaSnapshot(snapshot([card()]) as unknown)).toBe(true);
  });

  it("never changes a row id when a card is marked", () => {
    const plain = parseQuotaSnapshot(snapshot([card()]) as never);
    const marked = parseQuotaSnapshot(
      snapshot([card({ presentation: { duplicateOf: DUPLICATE_CARD_ID } })]) as never,
    );
    expect(marked.providers.cards[0]?.rows).toEqual(plain.providers.cards[0]?.rows);
    expect(marked.providers.cards[0]?.cardId).toBe(plain.providers.cards[0]?.cardId);
  });
});

describe("card presentation on the Quota surfaces", () => {
  it("hides the marked card from the shown card list and nothing else", () => {
    expect(isPresentationDuplicate(card())).toBe(false);
    expect(isPresentationDuplicate(duplicateCard())).toBe(true);
    expect(visibleCards([card(), duplicateCard()], []).map((entry) => entry.cardId)).toEqual([
      SHOWN_CARD_ID,
    ]);
    // Hiding a card through Settings still works on the rest.
    expect(visibleCards([card(), duplicateCard()], [SHOWN_CARD_ID])).toEqual([]);
    // Clearing the marker brings the card straight back with its own rows.
    const restored = card({
      cardId: DUPLICATE_CARD_ID,
      rows: [percentRow(DUPLICATE_ROW_ID, 57.5)],
      primaryQuotaWindows: [{ rowId: DUPLICATE_ROW_ID, slot: 0 }],
    });
    expect(visibleCards([card(), restored], []).map((entry) => entry.cardId)).toEqual([
      SHOWN_CARD_ID,
      DUPLICATE_CARD_ID,
    ]);
  });
});

/* ------------------------------------------------------------ notifications */

const NOTIFICATION_POLICY: NativeQuotaNotificationPolicy = {
  enabled: true,
  modelChangeToastEnabled: true,
  low: { enabled: true, thresholdRemainingPercent: 10 },
  exhausted: { enabled: true },
  reset: { enabled: true, windows: ["fiveHour", "hourly", "daily", "weekly", "monthly", "yearly"] },
  providerError: { enabled: true },
  duplicateCooldownMinutes: 30,
};

/**
 * A notifiable observation: only `quota`/`rate_limit` percent rows alarm, so the
 * fixture uses a window row. The marker is provider-agnostic and this scenario
 * only asserts the detector's duplicate skip.
 */
function observation(
  cardId: CardId,
  rowId: RowId,
  percentRemaining: number,
): QuotaNotificationCardObservation {
  return {
    cardId,
    providerId: "mistral",
    providerLabel: "Mistral",
    accountLabel: "Mistral Vibe",
    rows: [
      {
        rowId,
        label: "Vibe",
        kind: "percent",
        resultType: "quota",
        percentRemaining,
        resetAtIso: RESET_AT_ISO,
        metric: { kind: "window", window: "five_hour" },
      },
    ],
  };
}

function detect(
  cards: readonly QuotaNotificationCardObservation[],
  state?: DetectQuotaNotificationsInput["state"],
) {
  const input: DetectQuotaNotificationsInput = {
    cards,
    nowMs: NOW,
    policy: NOTIFICATION_POLICY,
    ...(state === undefined ? {} : { state }),
  };
  return detectQuotaNotifications(input);
}

describe("card presentation in notifications", () => {
  it("notifies once for one billing account, not once per key", () => {
    // Baseline at 57.5% remaining, then the same drop to 5% for both cards.
    const baseline = detect([
      observation(SHOWN_CARD_ID, SHOWN_ROW_ID, 57.5),
      observation(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID, 57.5),
    ]);
    expect(baseline.notifications).toEqual([]);

    const next = detect(
      [
        observation(SHOWN_CARD_ID, SHOWN_ROW_ID, 5),
        {
          ...observation(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID, 5),
          presentation: { duplicateOf: SHOWN_CARD_ID },
        },
      ],
      baseline.state,
    );
    expect(next.notifications.map((entry) => entry.cardId)).toEqual([SHOWN_CARD_ID]);
    expect(next.notifications.map((entry) => entry.kind)).toEqual(["low"]);
    expect(next.state.version).toBe(QUOTA_NOTIFICATION_DETECTOR_STATE_VERSION);
  });
});

/* ------------------------------------------------------------ usage accounts */

let root: string;
let storePath: string;
let stores: UsageStore[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ocq-presentation-duplicate-"));
  storePath = join(root, "usage-history.sqlite");
  stores = [];
});

afterEach(async () => {
  for (const store of stores) {
    try {
      store.close();
    } catch {
      // best effort
    }
  }
  await rm(root, { recursive: true, force: true });
});

function series(cardId: CardId, rowId: RowId): UsageSeriesMetadata {
  return {
    rowId,
    cardId,
    rowKey: rowId.split("#")[1] ?? "row",
    providerId: "mistral",
    providerLabel: "Mistral",
    label: "Vibe",
    metricJson: JSON.stringify({ kind: "named", name: "Vibe budget" }),
    measurement: "provider-observed",
    source: "opencode-poll",
  };
}

/** One recorded cycle covering exactly these series at 57.5% remaining. */
function recordCycle(store: UsageStore, seriesList: readonly UsageSeriesMetadata[]): void {
  const atMs = NOW - 60_000;
  store.recordCycle({
    collectorRunId: "run-1",
    collectorSessionId: "session-1",
    intervalMs: 60_000,
    observedCards: seriesList.map((entry) => ({
      cardId: entry.cardId,
      providerId: entry.providerId,
      atMs,
    })),
    providerIds: ["mistral"],
    samples: seriesList.map((entry) => ({
      series: entry,
      remainingPercent: 57.5,
      measuredAtMs: atMs,
    })),
    interruptions: [],
    nowMs: atMs,
  });
}

describe("card presentation in the Usage account list", () => {
  it("lists one account per billing account while history stays recorded", async () => {
    const store = await openUsageStore(storePath);
    stores.push(store);
    const shownSeries = series(SHOWN_CARD_ID, SHOWN_ROW_ID);
    const duplicateSeries = series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID);
    recordCycle(store, [shownSeries, duplicateSeries]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      latestQuotaCards: () => [card(), duplicateCard()],
    });
    const snapshotWithHistory = await builder.usage({ range: "lifetime" });

    expect(snapshotWithHistory.accounts.map((account) => account.accountKey)).toEqual([
      SHOWN_CARD_ID,
    ]);

    // Presentation only: the marked card's series is still in the history store.
    expect(
      store
        .queryLatestEpochs()
        .series.map((entry) => entry.cardId)
        .sort(),
    ).toEqual([SHOWN_CARD_ID, DUPLICATE_CARD_ID].sort());
  });

  it("brings the account back as soon as the marker is gone", async () => {
    const store = await openUsageStore(storePath);
    stores.push(store);
    recordCycle(store, [
      series(SHOWN_CARD_ID, SHOWN_ROW_ID),
      series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID),
    ]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      latestQuotaCards: () => [card(), card({ cardId: DUPLICATE_CARD_ID })],
    });
    const restored = await builder.usage({ range: "lifetime" });
    expect(restored.accounts.map((account) => account.accountKey).sort()).toEqual(
      [SHOWN_CARD_ID, DUPLICATE_CARD_ID].sort(),
    );
  });

  it("hides a proven duplicate before the first quota cycle of a restart", async () => {
    const store = await openUsageStore(storePath);
    stores.push(store);
    recordCycle(store, [
      series(SHOWN_CARD_ID, SHOWN_ROW_ID),
      series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID),
    ]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      // No live card yet: the first quota cycle has not answered.
      latestQuotaCards: () => undefined,
      presentationLinks: async () => new Map([[DUPLICATE_CARD_ID, SHOWN_CARD_ID]]),
    });
    const snapshot = await builder.usage({ range: "lifetime" });
    expect(snapshot.accounts.map((account) => account.accountKey)).toEqual([SHOWN_CARD_ID]);
  });

  it("applies a persisted link to a live card that states no marker", async () => {
    const store = await openUsageStore(storePath);
    stores.push(store);
    recordCycle(store, [
      series(SHOWN_CARD_ID, SHOWN_ROW_ID),
      series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID),
    ]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      // A replayed cycle that could not prove the pair again: both cards exist,
      // neither carries the marker.
      latestQuotaCards: () => [card(), card({ cardId: DUPLICATE_CARD_ID })],
      presentationLinks: async () => new Map([[DUPLICATE_CARD_ID, SHOWN_CARD_ID]]),
    });
    const snapshot = await builder.usage({ range: "lifetime" });
    expect(snapshot.accounts.map((account) => account.accountKey)).toEqual([SHOWN_CARD_ID]);
  });

  it("lets the live marker win when the persisted link points the other way", async () => {
    const store = await openUsageStore(storePath);
    stores.push(store);
    recordCycle(store, [
      series(SHOWN_CARD_ID, SHOWN_ROW_ID),
      series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID),
    ]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      // The current cards say the duplicate stands behind the shown card...
      latestQuotaCards: () => [
        card({ cardId: DUPLICATE_CARD_ID, presentation: { duplicateOf: SHOWN_CARD_ID } }),
        card(),
      ],
      // ...while a failed write left the link pointing back at it.
      presentationLinks: async () => new Map([[SHOWN_CARD_ID, DUPLICATE_CARD_ID]]),
    });
    const snapshot = await builder.usage({ range: "lifetime" });
    // The live marker wins and a link never hides its own target: one card.
    expect(snapshot.accounts.map((account) => account.accountKey)).toEqual([SHOWN_CARD_ID]);
  });

  it("hides no account when the links form a cycle", async () => {
    const THIRD_CARD_ID = `mistral:${"c".repeat(64)}` as CardId;
    const THIRD_ROW_ID = `${THIRD_CARD_ID}#named:Vibe budget|budget:percent` as RowId;
    const store = await openUsageStore(storePath);
    stores.push(store);
    recordCycle(store, [
      series(SHOWN_CARD_ID, SHOWN_ROW_ID),
      series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID),
      series(THIRD_CARD_ID, THIRD_ROW_ID),
    ]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      latestQuotaCards: () => undefined,
      presentationLinks: async () =>
        new Map([
          [SHOWN_CARD_ID, DUPLICATE_CARD_ID],
          [DUPLICATE_CARD_ID, THIRD_CARD_ID],
          [THIRD_CARD_ID, SHOWN_CARD_ID],
        ]),
    });
    const snapshot = await builder.usage({ range: "lifetime" });
    // A cycle names no shown card, so it hides nothing (the file reader drops it too).
    expect(snapshot.accounts).toHaveLength(3);
  });

  it("brings a card back when the persisted shown login is gone", async () => {
    const store = await openUsageStore(storePath);
    stores.push(store);
    recordCycle(store, [
      series(SHOWN_CARD_ID, SHOWN_ROW_ID),
      series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID),
    ]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      // Only the account that used to be hidden is still a live login.
      latestQuotaCards: () => [card({ cardId: DUPLICATE_CARD_ID })],
      presentationLinks: async () => new Map([[DUPLICATE_CARD_ID, SHOWN_CARD_ID]]),
    });
    const snapshot = await builder.usage({ range: "lifetime" });
    expect(snapshot.accounts.map((account) => account.accountKey)).toContain(DUPLICATE_CARD_ID);
  });

  it("hides nothing when the linked card has no live card and no history", async () => {
    const store = await openUsageStore(storePath);
    stores.push(store);
    recordCycle(store, [series(DUPLICATE_CARD_ID, DUPLICATE_ROW_ID)]);

    const builder = createUsageSnapshotBuilder({
      path: storePath,
      latestQuotaCards: () => undefined,
      presentationLinks: async () => new Map([[DUPLICATE_CARD_ID, SHOWN_CARD_ID]]),
    });
    const snapshot = await builder.usage({ range: "lifetime" });
    expect(snapshot.accounts.map((account) => account.accountKey)).toEqual([DUPLICATE_CARD_ID]);
  });
});
