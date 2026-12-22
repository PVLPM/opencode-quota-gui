/**
 * Mistral billing consolidation: which credential represents one organization.
 *
 * The platform bills an organization, not a key, so two keys of one organization
 * report one set of budgets. Only the documented `GET /v1/whoami` identity may
 * group them; identical balances never do. These tests are pure: no request is
 * made and no credential value is asserted.
 */
import { describe, expect, it } from "vitest";

import {
  type MistralBillingCandidate,
  mistralBillingConsolidation,
  mistralBillingDuplicates,
  mistralBillingGroupKey,
} from "../src/lib/mistral-billing-consolidation.js";
import type { MistralVibeQuotaResult } from "../src/lib/mistral-vibe.js";
import type { MistralVibeCredential } from "../src/lib/mistral-vibe-auth.js";
import { mistralVibeIdentityKey } from "../src/lib/mistral-vibe-auth.js";

const OBSERVED_AT_ISO = "2026-12-02T12:00:00.000Z";
const RESET_AT_ISO = "2027-01-01T00:00:00.000Z";
const ORGANIZATION_ID = "1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d";
const OTHER_ORGANIZATION_ID = "9f8e7d6c-5b4a-4321-8765-0f1e2d3c4b5a";
const CUSTOMER_ID = "3b241101-e2bb-4255-8caf-4136c566a962";

function credential(overrides: Partial<MistralVibeCredential> = {}): MistralVibeCredential {
  const key = overrides.key ?? "key-one";
  return {
    key,
    source: "vibe_dotenv",
    sourceId: "vibe-dotenv",
    identityKey: mistralVibeIdentityKey(key),
    label: "Mistral Vibe",
    ...overrides,
  };
}

function success(overrides: Partial<Extract<MistralVibeQuotaResult, { success: true }>> = {}) {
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

const API_BUDGET = {
  usagePercentage: 10,
  initialBudget: 50,
  currency: "EUR",
  resetTimeIso: RESET_AT_ISO,
  paygEnabled: true,
};

function failure(): MistralVibeQuotaResult {
  return { success: false, error: "Mistral request failed (network error)." };
}

function candidate(
  overrides: Partial<MistralVibeCredential> = {},
  result: MistralVibeQuotaResult = success({ identity: { organizationId: ORGANIZATION_ID } }),
): MistralBillingCandidate {
  return { credential: credential(overrides), result };
}

/** Pairs as a comparable, order-independent list. */
function pairs(candidates: readonly MistralBillingCandidate[]): [string, string][] {
  return [...mistralBillingDuplicates(candidates)]
    .map(([duplicate, shown]) => [duplicate, shown] as [string, string])
    .sort((left, right) => left[0].localeCompare(right[0]));
}

describe("Mistral billing group keys", () => {
  it("prefixes the id kind so an organization and a customer can never collide", () => {
    expect(mistralBillingGroupKey({ organizationId: ORGANIZATION_ID })).toBe(
      `org:${ORGANIZATION_ID}`,
    );
    expect(mistralBillingGroupKey({ customerId: CUSTOMER_ID })).toBe(`billing:${CUSTOMER_ID}`);
    expect(
      mistralBillingGroupKey({ organizationId: ORGANIZATION_ID, customerId: CUSTOMER_ID }),
    ).toBe(`org:${ORGANIZATION_ID}`);
    // The same string in both roles is two different documented identifiers.
    expect(mistralBillingGroupKey({ organizationId: CUSTOMER_ID })).not.toBe(
      mistralBillingGroupKey({ customerId: CUSTOMER_ID }),
    );
    expect(mistralBillingGroupKey(undefined)).toBeUndefined();
    expect(mistralBillingGroupKey({})).toBeUndefined();
  });
});

describe("Mistral billing duplicate detection", () => {
  it("groups two keys of one organization and shows the environment key", () => {
    const env = candidate({
      key: "key-env",
      source: "env",
      sourceId: "vibe-env",
      label: "Work",
    });
    const dotenv = candidate({
      key: "key-dotenv",
      source: "vibe_dotenv",
      sourceId: "vibe-dotenv",
      label: "Personal",
    });

    // Labels and array order are display data, never the preference.
    expect(pairs([dotenv, env])).toEqual([["vibe-dotenv", "vibe-env"]]);
    expect(pairs([env, dotenv])).toEqual([["vibe-dotenv", "vibe-env"]]);
  });

  it("falls back to the billing customer when no organization is reported", () => {
    const first = candidate(
      { key: "key-a", source: "env", sourceId: "vibe-env" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );
    const second = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "credential-row-1" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );

    expect(pairs([first, second])).toEqual([["credential-row-1", "vibe-env"]]);
  });

  it("keeps two different organizations apart even when every value matches", () => {
    const first = candidate(
      { key: "key-a", source: "env", sourceId: "vibe-env" },
      success({ identity: { organizationId: ORGANIZATION_ID } }),
    );
    const second = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "credential-row-1" },
      success({ identity: { organizationId: OTHER_ORGANIZATION_ID } }),
    );

    expect(pairs([first, second])).toEqual([]);
  });

  it("never groups a credential without a proven identity", () => {
    const withIdentity = candidate({ key: "key-a", source: "env", sourceId: "vibe-env" });
    const withoutIdentity = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "credential-row-1" },
      success(),
    );

    expect(pairs([withIdentity, withoutIdentity])).toEqual([]);
  });

  it("never groups an organization read against a billing-customer read", () => {
    const organization = candidate(
      { key: "key-a", source: "env", sourceId: "vibe-env" },
      success({ identity: { organizationId: CUSTOMER_ID } }),
    );
    const customer = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "credential-row-1" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );

    expect(pairs([organization, customer])).toEqual([]);
  });

  it("joins the single organization that reported its customer id", () => {
    const studio = candidate(
      { key: "key-studio", source: "opencode.db", sourceId: "studio-row" },
      success({ identity: { organizationId: ORGANIZATION_ID, customerId: CUSTOMER_ID } }),
    );
    const vibe = candidate(
      { key: "key-vibe", source: "env", sourceId: "vibe-env" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );

    // The customer-only Vibe key is the same billing account as the studio key.
    expect(pairs([studio, vibe])).toEqual([["studio-row", "vibe-env"]]);
  });

  it("never merges two known organizations that both claim one customer", () => {
    const firstOrganization = candidate(
      { key: "key-a", source: "opencode.db", sourceId: "studio-a" },
      success({ identity: { organizationId: ORGANIZATION_ID, customerId: CUSTOMER_ID } }),
    );
    const secondOrganization = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "studio-b" },
      success({ identity: { organizationId: OTHER_ORGANIZATION_ID, customerId: CUSTOMER_ID } }),
    );
    const firstCustomerOnly = candidate(
      { key: "key-c", source: "env", sourceId: "vibe-env" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );
    const secondCustomerOnly = candidate(
      { key: "key-d", source: "vibe_dotenv", sourceId: "vibe-dotenv" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );

    // Neither organization absorbs the customer-only keys, and the two
    // organizations never meet; the customer-only pair keeps its own fallback.
    expect(
      pairs([firstOrganization, secondOrganization, firstCustomerOnly, secondCustomerOnly]),
    ).toEqual([["vibe-dotenv", "vibe-env"]]);
  });

  it("never links two organizations through one customer-only credential", () => {
    const withCustomer = candidate(
      { key: "key-a", source: "opencode.db", sourceId: "studio-a" },
      success({ identity: { organizationId: ORGANIZATION_ID, customerId: CUSTOMER_ID } }),
    );
    const otherOrganization = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "studio-b" },
      success({ identity: { organizationId: OTHER_ORGANIZATION_ID } }),
    );
    const customerOnly = candidate(
      { key: "key-c", source: "env", sourceId: "vibe-env" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );

    // The customer-only key joins the one organization that proved the link,
    // and the organization-only key stays its own account.
    expect(pairs([withCustomer, otherOrganization, customerOnly])).toEqual([
      ["studio-a", "vibe-env"],
    ]);
  });

  it("is order-independent and resolves every association before assigning any", () => {
    const studio = candidate(
      { key: "key-a", source: "opencode.db", sourceId: "studio-a" },
      success({ identity: { organizationId: ORGANIZATION_ID, customerId: CUSTOMER_ID } }),
    );
    const vibe = candidate(
      { key: "key-b", source: "env", sourceId: "vibe-env" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );
    const organizationOnly = candidate(
      { key: "key-c", source: "vibe_dotenv", sourceId: "vibe-dotenv" },
      success({ identity: { organizationId: ORGANIZATION_ID } }),
    );

    const expected = pairs([studio, vibe, organizationOnly]);
    expect(expected).toHaveLength(2);
    for (const order of [
      [studio, vibe, organizationOnly],
      [studio, organizationOnly, vibe],
      [vibe, studio, organizationOnly],
      [vibe, organizationOnly, studio],
      [organizationOnly, studio, vibe],
      [organizationOnly, vibe, studio],
    ]) {
      expect(pairs(order)).toEqual(expected);
    }
  });

  it("keeps a customer-only credential without a known organization on its own key", () => {
    const first = candidate(
      { key: "key-a", source: "env", sourceId: "vibe-env" },
      success({ identity: { customerId: CUSTOMER_ID } }),
    );
    const second = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "credential-row-1" },
      success({ identity: { organizationId: ORGANIZATION_ID } }),
    );

    expect(pairs([first, second])).toEqual([]);
  });

  it("leaves a failed credential as its own account and never shows it", () => {
    // The environment slot would win the tie-break, but it has no measurement
    // and no identity of its own.
    const failedEnv = candidate({ key: "key-env", source: "env", sourceId: "vibe-env" }, failure());
    const stored = candidate({
      key: "key-stored",
      source: "opencode.db",
      sourceId: "credential-row-1",
    });

    expect(pairs([failedEnv, stored])).toEqual([]);
  });

  it("never lets a credential with no reported budget hide one that has a budget", () => {
    // The environment key wins every slot tie-break, but this cycle reported no
    // budget for it. Showing its empty card would hide the stored login's real
    // numbers, so completeness decides instead.
    const emptyEnv = candidate(
      { key: "key-a", source: "env", sourceId: "vibe-env", active: true },
      success({
        identity: { organizationId: ORGANIZATION_ID },
        vibeBudget: undefined,
        subscription: undefined,
      }),
    );
    const withBudget = candidate({
      key: "key-b",
      source: "opencode.db",
      sourceId: "credential-row-1",
    });

    expect(pairs([emptyEnv, withBudget])).toEqual([["vibe-env", "credential-row-1"]]);
  });

  it("prefers the credential that reports the pay-as-you-go API budget", () => {
    const withoutApi = candidate({
      key: "key-a",
      source: "env",
      sourceId: "vibe-env",
      active: false,
    });
    const withApi = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "credential-row-1" },
      success({ identity: { organizationId: ORGANIZATION_ID }, apiBudget: API_BUDGET }),
    );

    // Completeness (the API budget) outranks the source slot.
    expect(pairs([withoutApi, withApi])).toEqual([["vibe-env", "credential-row-1"]]);
  });

  it("prefers the active OpenCode connection over the Vibe environment key", () => {
    const env = candidate({ key: "key-env", source: "env", sourceId: "vibe-env" });
    const activeStored = candidate({
      key: "key-stored",
      source: "opencode.db",
      sourceId: "credential-row-1",
      active: true,
    });

    expect(pairs([env, activeStored])).toEqual([["vibe-env", "credential-row-1"]]);
  });

  it("orders the remaining slots env, dotenv, then stored logins by source id", () => {
    const storedLater = candidate({
      key: "key-c",
      source: "opencode.db",
      sourceId: "credential-row-2",
      active: false,
    });
    const storedFirst = candidate({
      key: "key-b",
      source: "opencode.db",
      sourceId: "credential-row-1",
      active: false,
    });
    const dotenv = candidate({ key: "key-d", source: "vibe_dotenv", sourceId: "vibe-dotenv" });
    const env = candidate({ key: "key-a", source: "env", sourceId: "vibe-env" });

    expect(pairs([storedLater, dotenv, storedFirst, env])).toEqual([
      ["credential-row-1", "vibe-env"],
      ["credential-row-2", "vibe-env"],
      ["vibe-dotenv", "vibe-env"],
    ]);
  });

  it("collapses three keys of one organization into one shown account", () => {
    const env = candidate({ key: "key-a", source: "env", sourceId: "vibe-env" });
    const activeStored = candidate({
      key: "key-b",
      source: "opencode.db",
      sourceId: "credential-row-1",
      active: true,
    });
    const inactiveStored = candidate({
      key: "key-c",
      source: "opencode.db",
      sourceId: "credential-row-2",
      active: false,
    });

    // The active saved login wins the group, so both other accounts defer to it.
    expect(pairs([env, activeStored, inactiveStored])).toEqual([
      ["credential-row-2", "credential-row-1"],
      ["vibe-env", "credential-row-1"],
    ]);
  });

  it("keeps two organizations that move identically as their own cards", () => {
    // The owner-facing risk: two organizations on identical plans report
    // identical budgets. Identity, never the values, decides the grouping.
    const first = candidate(
      { key: "key-a", source: "env", sourceId: "vibe-env" },
      success({
        identity: { organizationId: ORGANIZATION_ID },
        apiBudget: API_BUDGET,
      }),
    );
    const second = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "credential-row-1" },
      success({
        identity: { organizationId: OTHER_ORGANIZATION_ID },
        apiBudget: API_BUDGET,
      }),
    );

    expect(pairs([first, second])).toEqual([]);
  });

  it("never chains two known organizations through remembered links", () => {
    const failed = candidate({ key: "key-a", source: "env", sourceId: "vibe-env" }, failure());
    const firstOrganization = candidate(
      { key: "key-b", source: "opencode.db", sourceId: "studio-a" },
      success({ identity: { organizationId: ORGANIZATION_ID } }),
    );
    const secondOrganization = candidate(
      { key: "key-c", source: "opencode.db", sourceId: "studio-b" },
      success({ identity: { organizationId: OTHER_ORGANIZATION_ID } }),
    );

    const { duplicates } = mistralBillingConsolidation(
      [failed, firstOrganization, secondOrganization],
      new Map([
        [failed.credential.identityKey, firstOrganization.credential.identityKey],
        [firstOrganization.credential.identityKey, secondOrganization.credential.identityKey],
      ]),
    );

    // The stale chain may join the failed key to one organization, but two
    // proven organizations never meet through it.
    expect([...duplicates]).toEqual([["vibe-env", "studio-a"]]);
  });
});

describe("Mistral billing complementary budgets", () => {
  it("gives the shown card the Vibe budget only its sibling reports, and nothing else", () => {
    // The Studio key reports only the API budget; the Vibe key only the Vibe one.
    const studio = candidate(
      { key: "key-studio", source: "opencode.db", sourceId: "credential-row-1" },
      success({
        identity: { organizationId: ORGANIZATION_ID },
        vibeBudget: undefined,
        apiBudget: API_BUDGET,
      }),
    );
    const vibe = candidate({ key: "key-vibe", source: "vibe_dotenv", sourceId: "vibe-dotenv" });

    const { duplicates, complements } = mistralBillingConsolidation([vibe, studio]);

    // The API-budget key is shown; the Vibe key stands behind it.
    expect([...duplicates]).toEqual([["vibe-dotenv", "credential-row-1"]]);
    const borrowed = complements.get("credential-row-1");
    expect(borrowed?.vibeBudget?.credential.sourceId).toBe("vibe-dotenv");
    // The shown card reports its own API budget, so none is borrowed.
    expect(borrowed?.apiBudget).toBeUndefined();
  });

  it("never replaces or adds to a budget kind the shown card reports itself", () => {
    const first = candidate(
      { key: "key-one", source: "env", sourceId: "vibe-env" },
      success({ identity: { organizationId: ORGANIZATION_ID }, apiBudget: API_BUDGET }),
    );
    const second = candidate(
      { key: "key-two", source: "vibe_dotenv", sourceId: "vibe-dotenv" },
      success({ identity: { organizationId: ORGANIZATION_ID }, apiBudget: API_BUDGET }),
    );

    const { duplicates, complements } = mistralBillingConsolidation([first, second]);

    expect(duplicates.size).toBe(1);
    expect(complements.size).toBe(0);
  });

  it("borrows nothing across organizations or from an unproven credential", () => {
    const studio = candidate(
      { key: "key-studio", source: "opencode.db", sourceId: "credential-row-1" },
      success({
        identity: { organizationId: ORGANIZATION_ID },
        vibeBudget: undefined,
        apiBudget: API_BUDGET,
      }),
    );
    const otherOrganization = candidate(
      { key: "key-other", source: "env", sourceId: "vibe-env" },
      success({ identity: { organizationId: OTHER_ORGANIZATION_ID } }),
    );
    const unproven = candidate(
      { key: "key-unproven", source: "vibe_dotenv", sourceId: "vibe-dotenv" },
      success(),
    );

    const { duplicates, complements } = mistralBillingConsolidation([
      studio,
      otherOrganization,
      unproven,
    ]);

    expect(duplicates.size).toBe(0);
    expect(complements.size).toBe(0);
  });
});
