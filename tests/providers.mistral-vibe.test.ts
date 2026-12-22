/**
 * Mistral Vibe provider: account identity, row contract, visibility and
 * notification policy.
 *
 * The transport and credential discovery are mocked; every request path is
 * asserted through the provider result, and no credential value or private path
 * is ever reported.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const credentialMock = vi.hoisted(() => ({
  resolveMistralVibeCredentials: vi.fn(),
  hasMistralVibeCredential: vi.fn(),
}));

const queryMock = vi.hoisted(() => ({ queryMistralVibeQuota: vi.fn() }));

vi.mock("../src/lib/mistral-vibe-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/mistral-vibe-auth.js")>()),
  resolveMistralVibeCredentials: credentialMock.resolveMistralVibeCredentials,
  hasMistralVibeCredential: credentialMock.hasMistralVibeCredential,
}));

vi.mock("../src/lib/mistral-vibe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/mistral-vibe.js")>()),
  queryMistralVibeQuota: queryMock.queryMistralVibeQuota,
}));

import { type CardId, optionalRowId } from "../src/contracts/identity.js";
import {
  MISTRAL_VIBE_API_BUDGET_ROW_KEY,
  MISTRAL_VIBE_BUDGET_ROW_KEY,
} from "../src/contracts/mistral-vibe-quota.js";
import { buildProviderCards } from "../src/gui/provider-cards.js";
import {
  readBillingAccountLinks,
  updateBillingAccountLinks,
} from "../src/lib/billing-account-links.js";
import type { QuotaProviderContext, QuotaProviderResult } from "../src/lib/entries.js";
import type { MistralVibeCredential } from "../src/lib/mistral-vibe-auth.js";
import { mistralVibeIdentityKey } from "../src/lib/mistral-vibe-auth.js";
import { getQuotaProviderRegistration } from "../src/lib/provider-metadata.js";
import {
  mistralVibeProvider,
  resetMistralVibeIdentityCache,
} from "../src/providers/mistral-vibe.js";
import { cardIdentityLabel } from "../src/ui/settings-model.js";

// Proven identities are remembered per key for the process; every test starts
// from none so one test's identities never group another test's keys. The
// persisted billing links live in the product's private state dir, so each test
// gets its own empty one instead of the developer's real file.
let stateHome: string;

beforeEach(async () => {
  resetMistralVibeIdentityCache();
  stateHome = await mkdtemp(path.join(os.tmpdir(), "ocq-mistral-links-"));
  vi.stubEnv("XDG_STATE_HOME", stateHome);
});

afterEach(async () => {
  await rm(stateHome, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const OBSERVED_AT_ISO = "2026-12-02T12:00:00.000Z";
const RESET_AT_ISO = "2027-01-01T00:00:00.000Z";

function context(runtimeProviderIds: string[] = []): QuotaProviderContext {
  return {
    workspaceRoot: "/workspace",
    client: {
      config: {
        providers: async () => ({ data: { providers: [] } }),
        get: async () => ({ data: {} }),
      },
    },
    resolveRuntimeProviderIds: async () => new Set<string>(runtimeProviderIds),
    config: { enabledProviders: "auto", cursorPlan: "pro" },
  } as QuotaProviderContext;
}

function credential(overrides: Partial<MistralVibeCredential> = {}): MistralVibeCredential {
  const key = overrides.key ?? "key-one";
  return {
    key,
    source: "vibe_dotenv",
    sourceId: "vibe-dotenv",
    identityKey: mistralVibeIdentityKey(key),
    label: "Mistral Vibe",
    sourceLabel: "Vibe .env",
    ...overrides,
  };
}

function successResult(overrides: Record<string, unknown> = {}) {
  return {
    success: true as const,
    observedAtIso: OBSERVED_AT_ISO,
    vibeBudget: {
      usagePercentage: 42.5,
      initialBudget: 300,
      currency: "EUR",
      resetTimeIso: RESET_AT_ISO,
      paygEnabled: false,
    },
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

async function fetchWith(params: {
  credentials: MistralVibeCredential[];
  results: Array<unknown>;
  checkedPaths?: string[];
  credentialDatabasePaths?: string[];
}): Promise<QuotaProviderResult> {
  credentialMock.resolveMistralVibeCredentials.mockResolvedValue({
    credentials: params.credentials,
    checkedPaths: params.checkedPaths ?? ["/tmp/vibe/.env"],
    credentialDatabasePaths: params.credentialDatabasePaths ?? [],
  });
  for (const value of params.results) {
    queryMock.queryMistralVibeQuota.mockResolvedValueOnce(value);
  }
  return await mistralVibeProvider.fetch(context());
}

describe("Mistral Vibe provider availability", () => {
  it("is available only when a credential resolves", async () => {
    credentialMock.hasMistralVibeCredential.mockResolvedValueOnce(false);
    expect(await mistralVibeProvider.isAvailable(context())).toBe(false);
    credentialMock.hasMistralVibeCredential.mockResolvedValueOnce(true);
    expect(await mistralVibeProvider.isAvailable(context())).toBe(true);
  });

  it("counts a configured vibe-agent runtime as available without a readable credential", async () => {
    credentialMock.hasMistralVibeCredential.mockResolvedValue(false);
    expect(await mistralVibeProvider.isAvailable(context(["vibe-agent"]))).toBe(true);
  });

  it("counts a configured mistral runtime as available", async () => {
    credentialMock.hasMistralVibeCredential.mockResolvedValue(false);
    expect(await mistralVibeProvider.isAvailable(context(["mistral"]))).toBe(true);
  });

  it("matches the Mistral and Vibe ACP runtime models", () => {
    expect(mistralVibeProvider.matchesCurrentModel?.("mistral/mistral-large-latest")).toBe(true);
    expect(mistralVibeProvider.matchesCurrentModel?.("vibe-agent/some-model")).toBe(true);
    expect(mistralVibeProvider.matchesCurrentModel?.("openai/gpt-5")).toBe(false);
  });
});

describe("Mistral Vibe rows", () => {
  it("emits the subscription budget with exact reset, currency basis and observation time", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [successResult()],
    });

    expect(result.attempted).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.entries).toHaveLength(1);
    const [entry] = result.entries;
    expect(entry).toMatchObject({
      name: "Mistral Vibe Vibe",
      label: "Vibe:",
      percentRemaining: 57.5,
      resetTimeIso: RESET_AT_ISO,
      resetPrecision: "exact",
      basisInBadge: true,
      semantic: { metric: { kind: "named", name: "Vibe budget" }, prominence: "primary" },
      accounting: {
        resultType: "budget",
        acquisitionMethod: "remote_api",
        ownership: "maintained",
        authority: "provider_reported",
        sourceId: "vibe-dotenv",
        observedAtIso: OBSERVED_AT_ISO,
      },
    });
    // The allowance sentence belongs to Settings Visibility, not to the row: the
    // row keeps a plain label and the amounts move into the badge tooltip.
    expect(entry?.info).toBeUndefined();
    if (!("basis" in entry) || !entry.basis) throw new Error("expected a basis");
    expect(entry.basis.limit).toEqual({
      quantity: { decimal: "300", unit: { kind: "currency", code: "EUR" } },
      authority: "provider_reported",
    });
    expect(entry.basis.used?.quantity.decimal).toBe("127.5");
    expect(entry.basis.used?.authority).toBe("locally_derived");
    expect(entry.basis.remaining?.quantity.decimal).toBe("172.5");
  });

  it("shows the API budget as a supplementary row only when it is reported", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        successResult({
          apiBudget: {
            usagePercentage: 10,
            initialBudget: 50,
            currency: "EUR",
            resetTimeIso: RESET_AT_ISO,
            paygEnabled: true,
          },
        }),
      ],
    });

    expect(result.entries.map((entry) => entry.semantic)).toEqual([
      { metric: { kind: "named", name: "Vibe budget" }, prominence: "primary" },
      { metric: { kind: "named", name: "API budget" }, prominence: "supplementary" },
    ]);
  });

  it("omits the basis when the platform reports no currency", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        successResult({
          vibeBudget: {
            usagePercentage: 0,
            initialBudget: 0,
            currency: null,
            resetTimeIso: RESET_AT_ISO,
            paygEnabled: false,
          },
        }),
      ],
    });

    const [entry] = result.entries;
    expect(entry).toBeDefined();
    expect(entry && "basis" in entry ? entry.basis : undefined).toBeUndefined();
    expect(entry?.resetPrecision).toBe("exact");
  });

  it("omits the reset when the platform reports none", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        successResult({
          vibeBudget: {
            usagePercentage: 1,
            initialBudget: 10,
            currency: "EUR",
            paygEnabled: false,
          },
        }),
      ],
    });

    const [entry] = result.entries;
    expect(entry?.resetTimeIso).toBeUndefined();
    expect(entry?.resetPrecision).toBeUndefined();
  });
});

describe("Mistral Vibe card presentation", () => {
  function apiBudgetResult() {
    return successResult({
      apiBudget: {
        usagePercentage: 10,
        initialBudget: 50,
        currency: "EUR",
        resetTimeIso: RESET_AT_ISO,
        paygEnabled: true,
      },
    });
  }

  /**
   * Golden row ids. The metric names stay the identity (`named:Vibe budget`,
   * `named:API budget`) while the visible labels read `Vibe` and `Studio`, so a
   * saved Settings choice keeps matching the same row.
   */
  it("keeps the golden row ids for the Vibe and Studio rows", async () => {
    const result = await fetchWith({
      credentials: [credential({ sourceId: "vibe-dotenv" })],
      results: [apiBudgetResult()],
    });
    const card = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    })[0]!;

    expect(card.rows.map((row) => [row.label, row.rowId])).toEqual([
      ["Vibe", optionalRowId(card.cardId, MISTRAL_VIBE_BUDGET_ROW_KEY, "budget", "percent")],
      ["Studio", optionalRowId(card.cardId, MISTRAL_VIBE_API_BUDGET_ROW_KEY, "budget", "percent")],
    ]);
    expect(card.rows[0]?.rowId.endsWith("#named:Vibe budget|budget:percent")).toBe(true);
    expect(card.rows[1]?.rowId.endsWith("#named:API budget|budget:percent")).toBe(true);
    // Declared optional Visibility controls describe the same two fields.
    expect(card.visibilityRows?.map((row) => row.label)).toEqual(["Vibe", "Studio"]);
  });

  it("moves used, limit and remaining into the badge tooltip instead of the card face", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [successResult()],
    });
    const card = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    })[0]!;
    const [row] = card.rows;
    expect(row?.detailRows).toBeUndefined();
    expect(row?.badgeDetails).toEqual([
      { label: "Used", value: "EUR 127.50" },
      { label: "Limit", value: "EUR 300.00" },
      { label: "Remaining", value: "EUR 172.50" },
    ]);
    // The percentage and its reset stay on the row itself.
    expect(row?.percentRemaining).toBe(57.5);
    expect(row?.resetAtIso).toBe(RESET_AT_ISO);
  });

  it("omits an unavailable amount from the badge lines", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        successResult({
          vibeBudget: {
            usagePercentage: 25,
            initialBudget: 200,
            currency: "EUR",
            paygEnabled: false,
          },
        }),
      ],
    });
    const card = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    })[0]!;
    expect(card.rows[0]?.badgeDetails).toEqual([
      { label: "Used", value: "EUR 50.00" },
      { label: "Limit", value: "EUR 200.00" },
      { label: "Remaining", value: "EUR 150.00" },
    ]);
    expect(card.rows[0]?.resetAtIso).toBeUndefined();
  });

  it("keeps the badge lines in both accounting-detail modes and never on the card face", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [successResult()],
    });
    const summary = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "summary" },
      nowMs: NOW,
    })[0]!;
    // A tooltip is not card space: the preference never hides the amounts, and
    // the row never grows a standalone detail table.
    expect(summary.rows[0]?.badgeDetails).toHaveLength(3);
    expect(summary.rows[0]?.detailRows).toBeUndefined();
    expect(summary.rows[0]?.percentRemaining).toBe(57.5);
  });

  it("shows the Studio row for a reported limit even without pay-as-you-go", async () => {
    // The read layer decides whether an `api_budget` is a real limit (a positive
    // `initial_budget`, or PAYG on either object); the mapping adds the row
    // without asking about PAYG a second time.
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        successResult({
          apiBudget: {
            usagePercentage: 10,
            initialBudget: 25.5,
            currency: "EUR",
            resetTimeIso: RESET_AT_ISO,
            paygEnabled: false,
          },
        }),
      ],
    });

    const card = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    })[0]!;
    expect(card.rows.map((row) => row.label)).toEqual(["Vibe", "Studio"]);
    expect(card.rows[1]?.badgeDetails).toContainEqual({ label: "Limit", value: "EUR 25.50" });
  });

  it("shows a Studio row only when the platform reports that budget", async () => {
    const withStudio = await fetchWith({
      credentials: [credential()],
      results: [apiBudgetResult()],
    });
    const vibeless = await fetchWith({
      credentials: [credential()],
      results: [successResult()],
    });

    const studioCard = buildProviderCards({
      probes: [{ providerId: "mistral", result: withStudio }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    })[0]!;
    expect(studioCard.rows.map((row) => row.label)).toEqual(["Vibe", "Studio"]);
    expect(studioCard.rows[1]?.badgeDetails).toEqual([
      { label: "Used", value: "EUR 5.00" },
      { label: "Limit", value: "EUR 50.00" },
      { label: "Remaining", value: "EUR 45.00" },
    ]);

    const vibeOnlyCard = buildProviderCards({
      probes: [{ providerId: "mistral", result: vibeless }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    })[0]!;
    expect(vibeOnlyCard.rows.map((row) => row.label)).toEqual(["Vibe"]);
  });
});

describe("Mistral Vibe accounts and identity", () => {
  it("keeps the plan label off identity and lists one account per credential", async () => {
    const first = credential({ key: "key-one", sourceId: "vibe-env", label: "Personal" });
    const second = credential({
      key: "key-two",
      sourceId: "row-2",
      label: "Work",
      source: "opencode.db",
      active: false,
    });

    const result = await fetchWith({
      credentials: [first, second],
      results: [successResult(), successResult({ subscription: undefined })],
    });

    expect(result.accounts).toEqual([
      {
        sourceId: "vibe-env",
        identityKey: first.identityKey,
        label: "Personal",
        // The origin the descriptor carries for Settings; never the card name.
        sourceLabel: "Vibe .env",
        planLabel: "Pro",
      },
      {
        sourceId: "row-2",
        identityKey: second.identityKey,
        label: "Work",
        sourceLabel: "Vibe .env",
        active: false,
      },
    ]);
    // The plan is display-only: it never changes the account identity.
    expect(result.accounts?.[0]?.identityKey).toBe(mistralVibeIdentityKey("key-one"));
    expect(result.entries.map((entry) => entry.accounting.sourceId)).toEqual(["vibe-env", "row-2"]);
  });

  /**
   * Identity rule for the case the platform leaves open. Two credentials in two
   * slots are two accounts, even when one Mistral subscription makes them report
   * identical budgets, because the billing payload carries no account,
   * organization or billing id to prove otherwise. One key read from both slots
   * is the same credential and stays one card (asserted by the resolver tests).
   */
  it("keeps two slots as two cards and never merges identical budgets", async () => {
    const first = credential({ key: "key-one", sourceId: "vibe-env", label: "Mistral Vibe" });
    const second = credential({
      key: "key-two",
      sourceId: "credential-row-1",
      label: "Mistral Vibe",
      source: "opencode.db",
    });
    const result = await fetchWith({
      credentials: [first, second],
      results: [successResult(), successResult()],
    });

    const cards = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "summary" },
      nowMs: NOW,
    });
    expect(cards).toHaveLength(2);
    expect(new Set(cards.map((card) => card.cardId)).size).toBe(2);
    // Both cards report the same numbers; the row keys stay the stable metric.
    expect(cards.map((card) => card.rows.map((row) => row.label))).toEqual([["Vibe"], ["Vibe"]]);
    expect(cards[0]?.rows[0]?.rowId.split("#")[1]).toBe(cards[1]?.rows[0]?.rowId.split("#")[1]);
  });

  it("keeps a card title provider-only while Settings names the credential's origin", async () => {
    const first = credential({
      key: "key-one",
      sourceId: "credential-row-1",
      source: "opencode.db",
      sourceLabel: "work-laptop",
      active: true,
    });
    const second = credential({
      key: "key-two",
      sourceId: "vibe-env",
      source: "env",
      sourceLabel: "MISTRAL_API_KEY",
    });
    const result = await fetchWith({
      credentials: [first, second],
      // One plan, two organizations: the cards' own numbers and labels match.
      results: [
        successResult({ identity: { organizationId: "organization-one" } }),
        successResult({ identity: { organizationId: "organization-two" } }),
      ],
    });

    const cards = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "summary" },
      nowMs: NOW,
    });

    expect(cards).toHaveLength(2);
    // The card title stays provider-only: no login alias, no "(active)" marker.
    expect(cards.map((card) => [card.providerLabel, card.planLabel, card.accountLabel])).toEqual([
      ["Mistral Vibe", "Pro", "Mistral Vibe"],
      ["Mistral Vibe", "Pro", "Mistral Vibe"],
    ]);
    // Settings still tells the two credentials apart by their own origin.
    expect(cards.map((card) => cardIdentityLabel(card))).toEqual([
      "Mistral Vibe · Pro · work-laptop",
      "Mistral Vibe · Pro · MISTRAL_API_KEY",
    ]);
  });

  it("keeps a failed account visible as its own card and error row", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        {
          success: false,
          error:
            "Mistral denied access to this account usage (HTTP 403): the credential is missing the see_org_inference_usage permission.",
          failureCategory: "credentials",
          httpStatus: 403,
        },
      ],
    });

    expect(result.entries).toEqual([]);
    expect(result.accounts).toHaveLength(1);
    expect(result.errors).toEqual([
      {
        label: "Mistral Vibe",
        message:
          "Mistral denied access to this account usage (HTTP 403): the credential is missing the see_org_inference_usage permission.",
        sourceId: "vibe-dotenv",
        failureCategory: "credentials",
      },
    ]);
  });

  it("reports a successful read with no budget as an unclassified state", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [successResult({ vibeBudget: undefined, subscription: undefined })],
    });

    expect(result.entries).toEqual([]);
    expect(result.errors).toEqual([
      {
        label: "Mistral Vibe",
        message: "Mistral reported no Vibe or API budget for this account.",
        sourceId: "vibe-dotenv",
      },
    ]);
    expect(result.errors[0]?.failureCategory).toBeUndefined();
  });

  it("attempts nothing without a credential", async () => {
    const result = await fetchWith({ credentials: [], results: [] });
    expect(result.attempted).toBe(false);
    expect(result.entries).toEqual([]);
  });
});

describe("Mistral Vibe diagnostics", () => {
  it("reports credential source kinds and counts without any absolute path", async () => {
    const home = path.join(os.tmpdir(), "fixture-home");
    const envPath = path.join(home, ".vibe", ".env");
    const databasePath = path.join(home, ".local", "share", "opencode", "opencode.db");

    const result = await fetchWith({
      credentials: [
        credential({ source: "env", sourceId: "vibe-env" }),
        credential({
          key: "key-two",
          source: "opencode.db",
          sourceId: "credential-row-1",
          label: "Mistral Vibe 2",
        }),
      ],
      results: [successResult(), successResult()],
      checkedPaths: [envPath],
      credentialDatabasePaths: [databasePath],
    });

    // Two credentials with no identity in their results: the identity read was
    // asked for and answered nothing, so no card stands behind another.
    expect(result.statusDetails).toEqual([
      { key: "credential_count", value: "2" },
      { key: "credential_sources", value: "env | opencode.db" },
      { key: "credential_source_counts", value: "env=1 | vibe_dotenv=0 | opencode.db=1" },
      { key: "billing_identity", value: "0/2" },
      { key: "presentation_duplicates", value: "0" },
    ]);

    // The cache and the JSON export persist every status detail, so neither the
    // fixture home directory nor a path separator may appear anywhere. The one
    // slash allowed is the `billing_identity` count ratio ("0/2"), which is
    // pinned to digits so it can never carry a path (on POSIX `path.sep` is "/").
    const serialized = JSON.stringify(result.statusDetails);
    expect(serialized).not.toContain(home);
    expect(serialized).not.toContain(os.tmpdir());
    for (const detail of result.statusDetails ?? []) {
      if (detail.key === "billing_identity") {
        expect(detail.value).toMatch(/^\d+\/\d+$/u);
      } else {
        expect(detail.value).not.toContain("/");
        expect(detail.value).not.toContain("\\");
      }
    }
    expect(serialized).not.toContain("vibe_env_path");
    expect(serialized).not.toContain("credential_database_paths");
    expect(JSON.stringify(result)).not.toContain(envPath);
    expect(JSON.stringify(result)).not.toContain(databasePath);
  });

  it("enumerates every source kind with zero counts when nothing resolves", async () => {
    const result = await fetchWith({ credentials: [], results: [] });

    expect(result.statusDetails).toEqual([
      { key: "credential_count", value: "0" },
      { key: "credential_sources", value: "(none)" },
      { key: "credential_source_counts", value: "env=0 | vibe_dotenv=0 | opencode.db=0" },
      { key: "billing_identity", value: "not-requested" },
      { key: "presentation_duplicates", value: "0" },
    ]);
  });
});

describe("Mistral Vibe visibility and notification policy", () => {
  it("emits exactly the declared optional Visibility rows", async () => {
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        successResult({
          apiBudget: {
            usagePercentage: 10,
            initialBudget: 50,
            currency: "EUR",
            resetTimeIso: RESET_AT_ISO,
            paygEnabled: true,
          },
        }),
      ],
    });
    const cards = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    });
    const card = cards[0];
    expect(card).toBeDefined();
    const rowIds = new Set(card?.rows.map((row) => row.rowId) ?? []);

    const declared = getQuotaProviderRegistration("mistral")?.optionalVisibilityRows ?? [];
    expect(declared.map((row) => row.rowKey)).toEqual([
      MISTRAL_VIBE_BUDGET_ROW_KEY,
      MISTRAL_VIBE_API_BUDGET_ROW_KEY,
    ]);
    for (const row of declared) {
      expect(row.rowKey.startsWith("named:")).toBe(true);
      const declaredId = optionalRowId(card!.cardId, row.rowKey, row.resultType, row.kind);
      expect(rowIds.has(declaredId), `${row.rowKey} -> ${declaredId}`).toBe(true);
    }
  });

  it("keeps budget rows outside the low/exhausted notification policy", async () => {
    // Same policy outcome as OpenCode Zen's budget meter: only `quota` and
    // `rate_limit` percent rows alarm, so a budget row never does.
    const result = await fetchWith({
      credentials: [credential()],
      results: [
        successResult({
          vibeBudget: {
            usagePercentage: 99.5,
            initialBudget: 300,
            currency: "EUR",
            resetTimeIso: RESET_AT_ISO,
            paygEnabled: false,
          },
        }),
      ],
    });
    const card = buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "summary" },
      nowMs: NOW,
    })[0];
    expect(card?.rows[0]?.resultType).toBe("budget");
    expect(card?.rows[0]?.kind).toBe("percent");
  });
});

/**
 * One organization, one subscription, one shown card.
 *
 * Mistral bills the organization: keys are Workspace-scoped and every key uses
 * the organization's plan and pay-as-you-go settings, so `/v1/billing/budget`
 * reports the organization's budgets. Two keys of one organization therefore
 * report the same subscription. The documented `GET /v1/whoami` identity read is
 * the only thing allowed to group them; the grouped pair keeps both accounts,
 * cards, rows and ids, and only the card that is not shown is marked.
 */
describe("Mistral Vibe billing consolidation", () => {
  const ORGANIZATION_ID = "1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d";
  const OTHER_ORGANIZATION_ID = "9f8e7d6c-5b4a-4321-8765-0f1e2d3c4b5a";

  function apiBudget() {
    return {
      usagePercentage: 10,
      initialBudget: 50,
      currency: "EUR",
      resetTimeIso: RESET_AT_ISO,
      paygEnabled: true,
    };
  }

  function cardsFor(result: QuotaProviderResult) {
    return buildProviderCards({
      probes: [{ providerId: "mistral", result }],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    });
  }

  const envKey = () => credential({ key: "key-one", source: "env", sourceId: "vibe-env" });
  const storedKey = () =>
    credential({ key: "key-two", source: "opencode.db", sourceId: "credential-row-1" });

  /** One cycle that proves both saved keys bill the same organization. */
  async function proveSameOrganization(): Promise<void> {
    await fetchWith({
      credentials: [envKey(), storedKey()],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
      ],
    });
  }

  function duplicatesBySource(result: QuotaProviderResult): Map<string, string | undefined> {
    return new Map(
      (result.accounts ?? []).map((account) => [account.sourceId, account.duplicateOfSourceId]),
    );
  }

  it("asks for the identity read only when two credentials must be compared", async () => {
    queryMock.queryMistralVibeQuota.mockClear();
    await fetchWith({ credentials: [credential()], results: [successResult()] });
    expect(queryMock.queryMistralVibeQuota.mock.calls[0]?.[0]).toMatchObject({
      readAccountIdentity: false,
    });

    queryMock.queryMistralVibeQuota.mockClear();
    await fetchWith({
      credentials: [credential(), credential({ key: "key-two", sourceId: "vibe-env" })],
      results: [successResult(), successResult()],
    });
    expect(
      queryMock.queryMistralVibeQuota.mock.calls.map(
        (call) => (call[0] as { readAccountIdentity?: boolean }).readAccountIdentity,
      ),
    ).toEqual([true, true]);
  });

  it("marks the second card of one organization and keeps both ids and rows", async () => {
    const env = credential({ key: "key-one", source: "env", sourceId: "vibe-env" });
    const stored = credential({
      key: "key-two",
      source: "opencode.db",
      sourceId: "credential-row-1",
      label: "Mistral Vibe 2",
      active: true,
    });

    const result = await fetchWith({
      credentials: [env, stored],
      // One organization's budgets, reported by both keys.
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        successResult({ identity: { organizationId: ORGANIZATION_ID }, apiBudget: apiBudget() }),
      ],
    });

    // The account carrying the API budget is shown; the other defers to it.
    expect(result.accounts?.map((account) => account.sourceId)).toEqual([
      "vibe-env",
      "credential-row-1",
    ]);
    // `fetchWith` feeds results in credential order, so the API budget belongs to
    // the saved login and it becomes the shown card.
    expect(result.accounts?.[0]?.duplicateOfSourceId).toBe("credential-row-1");
    expect(result.accounts?.[1]?.duplicateOfSourceId).toBeUndefined();
    const [envCard, storedCard] = cardsFor(result);
    expect(envCard?.presentation).toEqual({ duplicateOf: storedCard?.cardId });
    expect(storedCard?.presentation).toBeUndefined();

    // Nothing is merged: both cards exist, with their own ids and their own rows.
    // The golden id is the one an unconsolidated read of this account produces.
    const goldenCardId = buildProviderCards({
      probes: [
        {
          providerId: "mistral",
          result: { attempted: true, entries: [], errors: [], accounts: [env] },
        },
      ],
      preferences: { accountingDetail: "detailed" },
      nowMs: NOW,
    })[0]?.cardId;
    expect(envCard?.cardId).toBe(goldenCardId);
    expect(envCard?.rows).toHaveLength(1);
    expect(storedCard?.rows.map((row) => row.label)).toEqual(["Vibe", "Studio"]);
    // Both accounts are still recorded: their rows keep their own card prefixes.
    expect(envCard?.rows[0]?.rowId.startsWith(`${envCard?.cardId}#`)).toBe(true);
    expect(storedCard?.rows[0]?.rowId.startsWith(`${storedCard?.cardId}#`)).toBe(true);
    expect(result.entries.map((entry) => entry.accounting.sourceId)).toEqual([
      "vibe-env",
      "credential-row-1",
      "credential-row-1",
    ]);
  });

  it("keeps two organizations apart even when their budgets are identical", async () => {
    const first = credential({ key: "key-one", source: "env", sourceId: "vibe-env" });
    const second = credential({
      key: "key-two",
      source: "opencode.db",
      sourceId: "credential-row-1",
      active: true,
    });

    const result = await fetchWith({
      credentials: [first, second],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID }, apiBudget: apiBudget() }),
        successResult({
          identity: { organizationId: OTHER_ORGANIZATION_ID },
          apiBudget: apiBudget(),
        }),
      ],
    });

    expect(result.accounts?.some((account) => account.duplicateOfSourceId !== undefined)).toBe(
      false,
    );
    const cards = cardsFor(result);
    expect(cards).toHaveLength(2);
    expect(cards.every((card) => card.presentation === undefined)).toBe(true);
  });

  it("marks nothing when the identity read fails or reports no id", async () => {
    const first = credential({ key: "key-one", source: "env", sourceId: "vibe-env" });
    const second = credential({
      key: "key-two",
      source: "opencode.db",
      sourceId: "credential-row-1",
    });

    const result = await fetchWith({
      credentials: [first, second],
      results: [successResult(), successResult({ identity: undefined })],
    });

    // No proven identity on either side: two accounts, two visible cards.
    expect(result.accounts?.map((account) => account.duplicateOfSourceId)).toEqual([
      undefined,
      undefined,
    ]);
    const cards = cardsFor(result);
    expect(cards).toHaveLength(2);
    expect(cards.every((card) => card.presentation === undefined)).toBe(true);
  });

  it("reports identity and duplicate counts without any id", async () => {
    const result = await fetchWith({
      credentials: [
        credential({ key: "key-one", source: "env", sourceId: "vibe-env" }),
        credential({ key: "key-two", source: "opencode.db", sourceId: "credential-row-1" }),
      ],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
      ],
    });

    const details = Object.fromEntries(
      (result.statusDetails ?? []).map((detail) => [detail.key, detail.value]),
    );
    // Two identity reads answered; one card stands behind the other.
    expect(details.billing_identity).toBe("2/2");
    expect(details.presentation_duplicates).toBe("1");
    // Counts only: no organization id, customer id or card id is a diagnostic.
    const serialized = JSON.stringify(result.statusDetails);
    expect(serialized).not.toContain(ORGANIZATION_ID);
    expect(serialized).not.toContain("mistral:");
  });

  it("shows a Vibe-only and a Studio-only key of one organization as one card with both budgets", async () => {
    const vibe = credential({ key: "key-vibe", source: "vibe_dotenv", sourceId: "vibe-dotenv" });
    const studio = credential({
      key: "key-studio",
      source: "opencode.db",
      sourceId: "credential-row-1",
    });
    const VIBE_OBSERVED_AT_ISO = "2026-12-02T12:00:01.000Z";

    const result = await fetchWith({
      credentials: [vibe, studio],
      results: [
        successResult({
          identity: { organizationId: ORGANIZATION_ID },
          observedAtIso: VIBE_OBSERVED_AT_ISO,
        }),
        successResult({
          identity: { organizationId: ORGANIZATION_ID },
          vibeBudget: undefined,
          subscription: undefined,
          apiBudget: apiBudget(),
        }),
      ],
    });

    // The Studio key is shown and the Vibe key stands behind it.
    expect(result.accounts?.[0]?.duplicateOfSourceId).toBe("credential-row-1");
    expect(result.accounts?.[1]?.duplicateOfSourceId).toBeUndefined();
    // The organization's plan reaches the shown card even though its own key
    // read no subscription.
    expect(result.accounts?.[1]?.planLabel).toBe("Pro");

    const [vibeCard, studioCard] = cardsFor(result);
    expect(vibeCard?.presentation).toEqual({ duplicateOf: studioCard?.cardId });
    // Both budgets on the shown card, each once, never summed.
    expect(studioCard?.rows.map((row) => row.label)).toEqual(["Vibe", "Studio"]);
    expect(studioCard?.rows.every((row) => row.rowId.startsWith(`${studioCard.cardId}#`))).toBe(
      true,
    );
    const studioEntries = result.entries.filter(
      (entry) => entry.accounting.sourceId === "credential-row-1",
    );
    expect(studioEntries.map((entry) => entry.percentRemaining)).toEqual([57.5, 90]);
    // The borrowed Vibe row keeps the observation time of the read that saw it.
    expect(studioEntries[0]?.accounting.observedAtIso).toBe(VIBE_OBSERVED_AT_ISO);
    // The hidden Vibe card keeps its own account, row and history.
    expect(vibeCard?.rows.map((row) => row.label)).toEqual(["Vibe"]);
    expect(vibeCard?.rows[0]?.rowId.startsWith(`${vibeCard?.cardId}#`)).toBe(true);
  });

  it("keeps the shown card's own budget when a sibling reports the same kind", async () => {
    const result = await fetchWith({
      credentials: [
        credential({ key: "key-one", source: "env", sourceId: "vibe-env" }),
        credential({ key: "key-two", source: "opencode.db", sourceId: "credential-row-1" }),
      ],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        successResult({
          identity: { organizationId: ORGANIZATION_ID },
          vibeBudget: {
            usagePercentage: 80,
            initialBudget: 300,
            currency: "EUR",
            resetTimeIso: RESET_AT_ISO,
            paygEnabled: false,
          },
        }),
      ],
    });

    // The env key is shown (stable slot order); its own Vibe budget is used,
    // never replaced by or added to the sibling's report of the same budget.
    const shown = result.entries.filter((entry) => entry.accounting.sourceId === "vibe-env");
    expect(shown.map((entry) => entry.percentRemaining)).toEqual([57.5]);
  });

  it("consolidates a customer-only Vibe key with the organization key that proved it", async () => {
    const CUSTOMER_ID = "3b241101-e2bb-4255-8caf-4136c566a962";
    const VIBE_OBSERVED_AT_ISO = "2026-12-02T12:00:01.000Z";
    const vibe = credential({ key: "key-vibe", source: "vibe_dotenv", sourceId: "vibe-dotenv" });
    const studio = credential({
      key: "key-studio",
      source: "opencode.db",
      sourceId: "credential-row-1",
    });

    const result = await fetchWith({
      credentials: [vibe, studio],
      results: [
        // The Vibe key proves only the billing customer…
        successResult({
          identity: { customerId: CUSTOMER_ID },
          observedAtIso: VIBE_OBSERVED_AT_ISO,
        }),
        // …while the Studio key's own read puts that customer in this organization.
        successResult({
          identity: { organizationId: ORGANIZATION_ID, customerId: CUSTOMER_ID },
          vibeBudget: undefined,
          subscription: undefined,
          apiBudget: apiBudget(),
        }),
      ],
    });

    // One shown card: the Studio key (it reports the Studio API budget), with the
    // Vibe key standing behind it and marked, not merged.
    expect(result.accounts?.[0]?.duplicateOfSourceId).toBe("credential-row-1");
    expect(result.accounts?.[1]?.duplicateOfSourceId).toBeUndefined();

    const [vibeCard, studioCard] = cardsFor(result);
    expect(vibeCard?.presentation).toEqual({ duplicateOf: studioCard?.cardId });
    expect(studioCard?.rows.map((row) => row.label)).toEqual(["Vibe", "Studio"]);
    expect(studioCard?.rows.every((row) => row.rowId.startsWith(`${studioCard.cardId}#`))).toBe(
      true,
    );
    const studioEntries = result.entries.filter(
      (entry) => entry.accounting.sourceId === "credential-row-1",
    );
    // Both budgets once each, never summed, and the borrowed row keeps its own
    // observation time.
    expect(studioEntries.map((entry) => entry.percentRemaining)).toEqual([57.5, 90]);
    expect(studioEntries[0]?.accounting.observedAtIso).toBe(VIBE_OBSERVED_AT_ISO);
    // The hidden Vibe card keeps its own card, row and history.
    expect(vibeCard?.rows.map((row) => row.label)).toEqual(["Vibe"]);
    expect(vibeCard?.rows[0]?.rowId.startsWith(`${vibeCard?.cardId}#`)).toBe(true);
  });

  it("keeps two organizations' cards apart when both claim one customer id", async () => {
    const CUSTOMER_ID = "3b241101-e2bb-4255-8caf-4136c566a962";
    const first = credential({ key: "key-a", source: "opencode.db", sourceId: "credential-row-1" });
    const second = credential({
      key: "key-b",
      source: "opencode.db",
      sourceId: "credential-row-2",
    });
    const customerOnly = credential({ key: "key-c", source: "env", sourceId: "vibe-env" });

    const result = await fetchWith({
      credentials: [first, second, customerOnly],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID, customerId: CUSTOMER_ID } }),
        successResult({
          identity: { organizationId: OTHER_ORGANIZATION_ID, customerId: CUSTOMER_ID },
        }),
        successResult({ identity: { customerId: CUSTOMER_ID } }),
      ],
    });

    // No card stands behind another: the ambiguous customer-only key stays its
    // own account and the two known organizations never meet.
    expect(result.accounts?.every((account) => account.duplicateOfSourceId === undefined)).toBe(
      true,
    );
    expect(cardsFor(result)).toHaveLength(3);
  });

  it("reuses a proven identity instead of reading it every poll", async () => {
    const credentials = [
      credential({ key: "key-one", source: "env", sourceId: "vibe-env" }),
      credential({ key: "key-two", source: "opencode.db", sourceId: "credential-row-1" }),
    ];
    const readFlags = () =>
      queryMock.queryMistralVibeQuota.mock.calls.map(
        (call) => (call[0] as { readAccountIdentity?: boolean }).readAccountIdentity,
      );

    queryMock.queryMistralVibeQuota.mockClear();
    await fetchWith({
      credentials,
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        // This key's identity read failed: nothing is remembered for it.
        successResult(),
      ],
    });
    expect(readFlags()).toEqual([true, true]);

    queryMock.queryMistralVibeQuota.mockClear();
    const second = await fetchWith({
      credentials,
      results: [successResult(), successResult({ identity: { organizationId: ORGANIZATION_ID } })],
    });
    // The proven key is not asked again; the unproven one is.
    expect(readFlags()).toEqual([false, true]);
    // The remembered identity still groups the pair.
    expect(second.accounts?.some((account) => account.duplicateOfSourceId !== undefined)).toBe(
      true,
    );

    queryMock.queryMistralVibeQuota.mockClear();
    await fetchWith({
      credentials,
      results: [
        {
          success: false,
          error: "Mistral rejected this credential (HTTP 401).",
          failureCategory: "credentials",
        },
        successResult(),
      ],
    });
    expect(readFlags()).toEqual([false, false]);

    // A rejected key forgets its identity and is asked again.
    queryMock.queryMistralVibeQuota.mockClear();
    await fetchWith({ credentials, results: [successResult(), successResult()] });
    expect(readFlags()).toEqual([true, false]);
  });

  it("forgets the identity of a key that left the credential set", async () => {
    const one = credential({ key: "key-one", source: "env", sourceId: "vibe-env" });
    const two = credential({ key: "key-two", source: "opencode.db", sourceId: "credential-row-1" });
    const three = credential({ key: "key-three", source: "vibe_dotenv", sourceId: "vibe-dotenv" });
    await fetchWith({
      credentials: [one, two],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
      ],
    });
    await fetchWith({ credentials: [one, three], results: [successResult(), successResult()] });

    queryMock.queryMistralVibeQuota.mockClear();
    await fetchWith({ credentials: [one, two], results: [successResult(), successResult()] });
    expect(
      queryMock.queryMistralVibeQuota.mock.calls.map(
        (call) => (call[0] as { readAccountIdentity?: boolean }).readAccountIdentity,
      ),
    ).toEqual([false, true]);
  });

  it("forgets every identity when no key is left, so re-added keys are asked again", async () => {
    const credentials = [
      credential({ key: "key-one", source: "env", sourceId: "vibe-env" }),
      credential({ key: "key-two", source: "opencode.db", sourceId: "credential-row-1" }),
    ];
    await fetchWith({
      credentials,
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
      ],
    });
    await fetchWith({ credentials: [], results: [] });

    queryMock.queryMistralVibeQuota.mockClear();
    await fetchWith({ credentials, results: [successResult(), successResult()] });
    expect(
      queryMock.queryMistralVibeQuota.mock.calls.map(
        (call) => (call[0] as { readAccountIdentity?: boolean }).readAccountIdentity,
      ),
    ).toEqual([true, true]);
  });

  it("ignores a hint that names an unknown or chained account", async () => {
    const result: QuotaProviderResult = {
      attempted: true,
      entries: [],
      errors: [],
      accounts: [
        { sourceId: "a", identityKey: "a", duplicateOfSourceId: "missing" },
        { sourceId: "b", identityKey: "b", duplicateOfSourceId: "c" },
        { sourceId: "c", identityKey: "c", duplicateOfSourceId: "b" },
        { sourceId: "d", identityKey: "d", duplicateOfSourceId: "d" },
      ],
    };

    // A hint that cannot resolve is dropped, so no card can hide every card.
    expect(cardsFor(result).map((card) => card.presentation)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("keeps one card after a restart when no identity read proves it again", async () => {
    await proveSameOrganization();

    // A restart keeps the private presentation state but loses process memory.
    resetMistralVibeIdentityCache();
    const afterRestart = await fetchWith({
      credentials: [envKey(), storedKey()],
      results: [successResult(), successResult()],
    });

    // The same card survives: the env slot won the proven pair before, and the
    // saved login stands behind it again without a fresh identity answer.
    expect(duplicatesBySource(afterRestart)).toEqual(
      new Map([
        ["vibe-env", undefined],
        ["credential-row-1", "vibe-env"],
      ]),
    );
    expect(cardsFor(afterRestart).filter((card) => card.presentation === undefined)).toHaveLength(
      1,
    );
  });

  it("keeps one card while one key's budget read fails", async () => {
    await proveSameOrganization();

    resetMistralVibeIdentityCache();
    const withFailure = await fetchWith({
      credentials: [envKey(), storedKey()],
      results: [
        {
          success: false,
          error: "Mistral request failed (network error).",
          failureCategory: "provider_api",
        },
        successResult(),
      ],
    });

    // The card that still reports a budget is shown; the failed one keeps its
    // own account, error and history behind it instead of a second visible card.
    expect(duplicatesBySource(withFailure)).toEqual(
      new Map([
        ["vibe-env", "credential-row-1"],
        ["credential-row-1", undefined],
      ]),
    );
  });

  it("ends the relation once both keys prove different organizations", async () => {
    await proveSameOrganization();

    resetMistralVibeIdentityCache();
    const apart = await fetchWith({
      credentials: [envKey(), storedKey()],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        successResult({ identity: { organizationId: OTHER_ORGANIZATION_ID } }),
      ],
    });
    expect(apart.accounts?.every((account) => account.duplicateOfSourceId === undefined)).toBe(
      true,
    );

    // The remembered relation is gone, not merely unused for one cycle.
    resetMistralVibeIdentityCache();
    const unproven = await fetchWith({
      credentials: [envKey(), storedKey()],
      results: [successResult(), successResult()],
    });
    expect(unproven.accounts?.every((account) => account.duplicateOfSourceId === undefined)).toBe(
      true,
    );
  });

  it("shows the remaining card when the shown account's login is removed", async () => {
    await proveSameOrganization();

    resetMistralVibeIdentityCache();
    const remaining = await fetchWith({
      credentials: [storedKey()],
      results: [successResult()],
    });

    expect(remaining.accounts?.map((account) => account.sourceId)).toEqual(["credential-row-1"]);
    expect(remaining.accounts?.[0]?.duplicateOfSourceId).toBeUndefined();
  });

  it("never hides a card whose account was not proven", async () => {
    const result = await fetchWith({
      credentials: [envKey(), storedKey()],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        // This key's identity read failed: a failure proves nothing about it.
        successResult(),
      ],
    });

    expect(result.accounts?.every((account) => account.duplicateOfSourceId === undefined)).toBe(
      true,
    );
    expect(cardsFor(result)).toHaveLength(2);
  });

  it("keeps a proven pair together when the fallback reports another customer", async () => {
    await proveSameOrganization();

    resetMistralVibeIdentityCache();
    const mixed = await fetchWith({
      credentials: [envKey(), storedKey()],
      results: [
        successResult({ identity: { organizationId: ORGANIZATION_ID } }),
        // The console fallback proves a billing customer only - and one the
        // organization read did not name. The two group keys therefore differ,
        // yet the account was already proven to be shared.
        successResult({ identity: { customerId: "3b241101-e2bb-4255-8caf-4136c566a962" } }),
      ],
    });

    expect(duplicatesBySource(mixed)).toEqual(
      new Map([
        ["vibe-env", undefined],
        ["credential-row-1", "vibe-env"],
      ]),
    );
  });

  it("stores only opaque card ids in its private state", async () => {
    await proveSameOrganization();

    const raw = await readFile(
      path.join(stateHome, "opencode", "opencode-quota-gui", "billing-account-links.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version: number; links: Record<string, string> };
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.links)).toHaveLength(1);
    for (const [duplicate, shown] of Object.entries(parsed.links)) {
      expect(duplicate).toMatch(/^mistral:[a-f0-9]{64}$/u);
      expect(shown).toMatch(/^mistral:[a-f0-9]{64}$/u);
    }
    // No key, organization id or label reaches the file.
    expect(raw).not.toContain(ORGANIZATION_ID);
    expect(raw).not.toContain("key-one");
    expect(raw).not.toContain("key-two");
    expect(raw).not.toContain("Mistral Vibe");
  });
});

describe("billing account link state", () => {
  const duplicate = `mistral:${"a".repeat(64)}` as CardId;
  const shown = `mistral:${"b".repeat(64)}` as CardId;

  function linksPath(): string {
    return path.join(stateHome, "opencode", "opencode-quota-gui", "billing-account-links.json");
  }

  it("releases the lock when the update throws", async () => {
    await expect(
      updateBillingAccountLinks(() => {
        throw new Error("compute failed");
      }, linksPath()),
    ).rejects.toThrow("compute failed");

    // The lock did not leak: the next update can still persist.
    await updateBillingAccountLinks(
      () => ({ links: new Map([[duplicate, shown]]), value: undefined }),
      linksPath(),
    );
    expect([...(await readBillingAccountLinks(linksPath()))]).toEqual([[duplicate, shown]]);
  });

  it("answers the cycle when the link file cannot be written", async () => {
    const blocked = path.join(stateHome, "blocked");
    await writeFile(blocked, "not a directory");

    const value = await updateBillingAccountLinks(
      () => ({ links: new Map([[duplicate, shown]]), value: "answered" }),
      path.join(blocked, "billing-account-links.json"),
    );
    expect(value).toBe("answered");
  });
});
