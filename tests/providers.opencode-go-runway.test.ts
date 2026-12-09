import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * OpenCode Go rows carry the same runway forecast as every other fixed-window
 * provider: the response parsers prove each window's start, the provider copies
 * that evidence onto its row, and the Quota card reads the one shared
 * projection. Monthly has no fixed length, so it is forecast only from the
 * start the Console reports.
 *
 * Time is fake and the credential modules are stubbed, so the real parsers,
 * provider and card builder run against a payload without touching the wall
 * clock or the network.
 */

const mocks = vi.hoisted(() => ({
  fetchResponse: vi.fn(),
  consoleAccounts: vi.fn(),
  authCached: vi.fn(),
  diagnostics: vi.fn(),
}));

vi.mock("../src/lib/http.js", () => ({
  fetchWithTimeout: vi.fn(
    async (
      _url: string,
      options: { consume: (response: Response, signal: AbortSignal) => Promise<unknown> | unknown },
    ) => options.consume((await mocks.fetchResponse()) as Response, new AbortController().signal),
  ),
}));

vi.mock("../src/lib/opencode-console-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/opencode-console-auth.js")>()),
  resolveOpenCodeConsoleAuthAccounts: mocks.consoleAccounts,
}));

vi.mock("../src/lib/opencode-go-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/opencode-go-auth.js")>()),
  getOpenCodeGoAuthDiagnostics: mocks.diagnostics,
  resolveOpenCodeGoAuthCached: mocks.authCached,
}));

vi.mock("../src/lib/opencode-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/opencode-auth.js")>()),
  readCredentialRows: vi.fn().mockResolvedValue([]),
}));

import { buildProviderCards } from "../src/gui/provider-cards.js";
import type { QuotaPercentEntry, QuotaProviderResult } from "../src/lib/entries.js";
import {
  isFixedWindowProjectionEvidence,
  projectQuotaRunway,
} from "../src/lib/quota-exhaustion-projection.js";
import {
  __resetOpenCodeGoNotSubscribedForTests,
  opencodeGoProvider,
} from "../src/providers/opencode-go.js";
import { createProviderAvailabilityContext } from "./helpers/provider-test-harness.js";

const BASE_NOW = Date.parse("2026-12-09T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** The three Console meters, each observed inside its own window at BASE_NOW. */
const CONSOLE_WINDOWS = {
  fiveHour: { resetAtMs: BASE_NOW + 3 * HOUR_MS, usedPercent: 50 },
  week: { resetAtMs: BASE_NOW + 3 * DAY_MS, usedPercent: 50 },
  month: { resetAtMs: BASE_NOW + 10 * DAY_MS, usedPercent: 20 },
} as const;

function consoleMeter(window: { resetAtMs: number; usedPercent: number }) {
  return {
    limitMicroCents: 1_000_000_000,
    usedMicroCents: window.usedPercent * 10_000_000,
    resetsAt: iso(window.resetAtMs),
  };
}

/** The Console `/api/go/status` reply, with any extra monthly meter fields given. */
function consolePayload(month: Record<string, unknown> = {}) {
  return {
    access: {
      meters: {
        fiveHour: consoleMeter(CONSOLE_WINDOWS.fiveHour),
        week: consoleMeter(CONSOLE_WINDOWS.week),
        month: { ...consoleMeter(CONSOLE_WINDOWS.month), ...month },
      },
    },
  };
}

/** The API-key `/zen/go/v1/usage` reply: percentages and resets, no window start. */
function apiPayload(overrides: { rollingResetsAt?: string } = {}) {
  return {
    usage: {
      rolling: {
        status: "ok",
        percent: 50,
        resetsAt: overrides.rollingResetsAt ?? iso(BASE_NOW + 3 * HOUR_MS),
      },
      weekly: { status: "ok", percent: 50, resetsAt: iso(BASE_NOW + 3 * DAY_MS) },
      monthly: { status: "ok", percent: 20, resetsAt: iso(BASE_NOW + 10 * DAY_MS) },
    },
  };
}

async function fetchGo(): Promise<QuotaProviderResult> {
  return await opencodeGoProvider.fetch(
    createProviderAvailabilityContext({
      configOverrides: {
        opencodeGoWindows: ["rolling", "weekly", "monthly"],
        requestTimeoutMs: 5_000,
      },
    }),
  );
}

function serveConsole(payload: unknown): void {
  mocks.consoleAccounts.mockResolvedValueOnce([
    {
      state: "configured",
      sourceId: "cred_console",
      label: "Console workspace",
      active: true,
      credential: { accessToken: "console-access", orgId: "wrk_1" },
    },
  ]);
  mocks.fetchResponse.mockResolvedValueOnce({
    ok: true,
    text: vi.fn().mockResolvedValue(JSON.stringify(payload)),
  });
}

function serveApiKey(payload: unknown): void {
  mocks.fetchResponse.mockResolvedValueOnce({
    ok: true,
    json: vi.fn().mockResolvedValue(payload),
  });
}

function goEntry(result: QuotaProviderResult, label: string): QuotaPercentEntry {
  const entry = result.entries.find((candidate) => candidate.label === label);
  if (!entry || !("percentRemaining" in entry)) {
    throw new Error(`expected a percent row labelled ${label}`);
  }
  return entry;
}

/** The evidence on that row, asserted valid against the row's own reset. */
function provedEvidence(result: QuotaProviderResult, label: string) {
  const entry = goEntry(result, label);
  if (!isFixedWindowProjectionEvidence(entry.fixedWindow, entry.resetTimeIso)) {
    throw new Error(`expected valid fixed-window evidence on ${label}`);
  }
  return entry.fixedWindow;
}

/** A card row by its rendered label: the GUI drops the entry label's colon. */
function cardRow(result: QuotaProviderResult, label: string) {
  const [card] = buildProviderCards({
    probes: [{ providerId: "opencode-go", result }],
    preferences: { accountingDetail: "summary" },
    nowMs: BASE_NOW,
  });
  const row = card?.rows.find((candidate) => candidate.label === label);
  if (!row) throw new Error(`expected a card row labelled ${label}`);
  return row;
}

describe("opencode-go runway forecast", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: BASE_NOW });
    vi.clearAllMocks();
    __resetOpenCodeGoNotSubscribedForTests();
    mocks.consoleAccounts.mockResolvedValue([]);
    mocks.diagnostics.mockResolvedValue({
      state: "configured",
      source: null,
      checkedPaths: [],
      credentialDatabasePaths: [],
    });
    mocks.authCached.mockResolvedValue({ state: "configured", apiKey: "provider-test-token" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("forecasts the fixed-length windows and uses the monthly start the Console reports", async () => {
    const monthStart = BASE_NOW - 8 * DAY_MS;
    serveConsole(consolePayload({ startsAt: iso(monthStart) }));

    const result = await fetchGo();

    // Row identity, labels and order are untouched.
    expect(result.entries.map((entry) => entry.label)).toEqual(["5h:", "Weekly:", "Monthly:"]);

    expect(provedEvidence(result, "5h:").startedAtIso).toBe(iso(BASE_NOW - 2 * HOUR_MS));
    expect(provedEvidence(result, "Weekly:").startedAtIso).toBe(iso(BASE_NOW - 4 * DAY_MS));
    // Monthly has no fixed length, so its start is the Console's own 18-day span.
    expect(provedEvidence(result, "Monthly:").startedAtIso).toBe(iso(monthStart));

    expect(cardRow(result, "5h").runway).toEqual({
      kind: "before_reset",
      projectedAtIso: iso(BASE_NOW + 2 * HOUR_MS),
    });
    expect(cardRow(result, "Weekly").runway).toEqual({
      kind: "lasts_past_reset",
      projectedRemainingPercent: 12.5,
    });
    expect(cardRow(result, "Monthly").runway).toEqual({
      kind: "lasts_past_reset",
      projectedRemainingPercent: 55,
    });

    // The card row is the shared projection of the row's own evidence, not a second one.
    const fiveHour = goEntry(result, "5h:");
    expect(
      projectQuotaRunway({
        percentRemaining: fiveHour.percentRemaining,
        fixedWindow: fiveHour.fixedWindow,
        resetTimeIso: fiveHour.resetTimeIso,
        nowMs: BASE_NOW,
      }),
    ).toEqual(cardRow(result, "5h").runway);
  });

  it("keeps monthly unforecast when the Console reports no start", async () => {
    serveConsole(consolePayload());

    const result = await fetchGo();

    expect(goEntry(result, "Monthly:").fixedWindow).toBeUndefined();
    expect(cardRow(result, "Monthly").runway).toBeUndefined();
    // The fixed-length windows are unaffected by the missing monthly start.
    expect(provedEvidence(result, "5h:").endsAtIso).toBe(iso(BASE_NOW + 3 * HOUR_MS));
    expect(cardRow(result, "Weekly").runway?.kind).toBe("lasts_past_reset");
  });

  it("ignores an unusable monthly start instead of repairing it", async () => {
    serveConsole(consolePayload({ startsAt: "not-a-timestamp" }));

    const result = await fetchGo();

    expect(result.errors).toEqual([]);
    expect(result.entries).toHaveLength(3);
    expect(goEntry(result, "Monthly:").fixedWindow).toBeUndefined();
    expect(cardRow(result, "Monthly").runway).toBeUndefined();
  });

  it("derives the same forecast from the API-key payload for the fixed-length windows", async () => {
    serveApiKey(apiPayload());

    const result = await fetchGo();

    expect(provedEvidence(result, "5h:").startedAtIso).toBe(iso(BASE_NOW - 2 * HOUR_MS));
    expect(provedEvidence(result, "Weekly:").startedAtIso).toBe(iso(BASE_NOW - 4 * DAY_MS));
    // This API reports no window start at all, so monthly stays unforecast.
    expect(goEntry(result, "Monthly:").fixedWindow).toBeUndefined();
    expect(cardRow(result, "5h").runway).toEqual({
      kind: "before_reset",
      projectedAtIso: iso(BASE_NOW + 2 * HOUR_MS),
    });
  });

  it("refuses a start that would fall after the observation", async () => {
    // A reset more than one window length away cannot have begun yet.
    serveApiKey(apiPayload({ rollingResetsAt: iso(BASE_NOW + 6 * HOUR_MS) }));

    const result = await fetchGo();

    expect(goEntry(result, "5h:").fixedWindow).toBeUndefined();
    expect(cardRow(result, "5h").runway).toBeUndefined();
    expect(provedEvidence(result, "Weekly:").startedAtIso).toBe(iso(BASE_NOW - 4 * DAY_MS));
  });
});
