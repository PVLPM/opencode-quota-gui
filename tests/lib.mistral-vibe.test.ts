/**
 * Mistral Vibe billing reads, pinned to the documented platform payloads.
 *
 * Every request is served by an injected fetch: no test reaches api.mistral.ai.
 */
import { describe, expect, it, vi } from "vitest";

import {
  isWellFormedMistralVibeApiKey,
  MISTRAL_VIBE_BILLING_UNAVAILABLE_MESSAGE,
  MISTRAL_VIBE_BUDGET_URL,
  MISTRAL_VIBE_CONSOLE_IDENTITY_URL,
  MISTRAL_VIBE_FORBIDDEN_MESSAGE,
  MISTRAL_VIBE_IDENTITY_URL,
  MISTRAL_VIBE_INVALID_KEY_MESSAGE,
  MISTRAL_VIBE_INVALID_RESPONSE_MESSAGE,
  MISTRAL_VIBE_NETWORK_ERROR_MESSAGE,
  MISTRAL_VIBE_REDIRECT_MESSAGE,
  MISTRAL_VIBE_SUBSCRIPTION_URL,
  MISTRAL_VIBE_TIMEOUT_MESSAGE,
  MISTRAL_VIBE_UNAUTHORIZED_MESSAGE,
  parseMistralVibeAccountIdentity,
  parseMistralVibeBudget,
  parseMistralVibeConsoleIdentity,
  parseMistralVibeSubscription,
  queryMistralVibeQuota,
} from "../src/lib/mistral-vibe.js";

const API_KEY = "mistral-test-key";

const VIBE_BUDGET = {
  usage_percentage: 42.5,
  initial_budget: 300,
  currency: "EUR",
  reset_at: "2026-12-01T00:00:00Z",
  payg_enabled: false,
};

const API_BUDGET = {
  usage_percentage: 10,
  initial_budget: 50,
  currency: "EUR",
  reset_at: "2026-12-01T00:00:00Z",
  payg_enabled: true,
};

const SUBSCRIPTION = {
  plan_name: "INDIVIDUAL",
  payg_enabled: false,
  vibe_payg_enabled: false,
  enterprise: false,
};

type RouteResult = { status: number; body?: unknown; raw?: string };

function jsonResponse(result: RouteResult): Response {
  return new Response(result.raw ?? JSON.stringify(result.body ?? {}), {
    status: result.status,
    headers: { "content-type": "application/json" },
  });
}

/** One stub serving the documented routes, recording each request. */
function fetchStub(routes: {
  budget: RouteResult | (() => Promise<Response>);
  subscription?: RouteResult | (() => Promise<Response>);
  identity?: RouteResult | (() => Promise<Response>);
  consoleIdentity?: RouteResult | (() => Promise<Response>);
}) {
  const calls: Array<{
    url: string;
    authorization: string | null;
    accept: string | null;
    redirect: RequestInit["redirect"];
  }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      authorization: headers.get("authorization"),
      accept: headers.get("accept"),
      redirect: init?.redirect,
    });
    const route =
      url === MISTRAL_VIBE_BUDGET_URL
        ? routes.budget
        : url === MISTRAL_VIBE_SUBSCRIPTION_URL
          ? routes.subscription
          : url === MISTRAL_VIBE_IDENTITY_URL
            ? routes.identity
            : url === MISTRAL_VIBE_CONSOLE_IDENTITY_URL
              ? routes.consoleIdentity
              : undefined;
    // Any route the caller did not describe is a programming error: a request
    // this test did not expect must fail loudly, never reach the network.
    if (route === undefined) throw new Error(`unexpected Mistral request: ${url}`);
    if (typeof route === "function") return await route();
    return jsonResponse(route);
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe("Mistral Vibe budget reads", () => {
  it("reads the Vibe budget and plan label from both documented endpoints", async () => {
    const { fetchFn, calls } = fetchStub({
      budget: {
        status: 200,
        body: {
          vibe_budget: VIBE_BUDGET,
          api_budget: { ...API_BUDGET, initial_budget: 0, payg_enabled: false },
        },
      },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(calls.map((call) => call.url).sort()).toEqual(
      [MISTRAL_VIBE_BUDGET_URL, MISTRAL_VIBE_SUBSCRIPTION_URL].sort(),
    );
    for (const call of calls) {
      expect(call.authorization).toBe(`Bearer ${API_KEY}`);
      expect(call.accept).toBe("application/json");
    }
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget).toEqual({
      usagePercentage: 42.5,
      initialBudget: 300,
      currency: "EUR",
      resetTimeIso: "2026-12-01T00:00:00.000Z",
      paygEnabled: false,
    });
    // A zero limit with no PAYG billing is not a limit this account is measured
    // against, so no empty Studio row is invented.
    expect(result.apiBudget).toBeUndefined();
    expect(result.subscription?.planLabel).toBe("Pro");
    expect(result.subscription?.planName).toBe("INDIVIDUAL");
    expect(Number.isNaN(Date.parse(result.observedAtIso))).toBe(false);
  });

  it("reports the Studio API budget the platform reports a limit for, pay-as-you-go or not", async () => {
    const { fetchFn } = fetchStub({
      budget: {
        status: 200,
        body: {
          vibe_budget: VIBE_BUDGET,
          api_budget: { ...API_BUDGET, initial_budget: 25.5, payg_enabled: false },
        },
      },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(true);
    if (!result.success) return;
    // The owner's organization has a €25.5 Studio limit without PAYG billing
    // enabled: a real limit is shown even when the flag is absent.
    expect(result.apiBudget?.initialBudget).toBe(25.5);
    expect(result.apiBudget?.paygEnabled).toBe(false);
  });

  it("reports a zero-limit API budget only while the platform bills it as pay-as-you-go", async () => {
    const enabled = fetchStub({
      budget: {
        status: 200,
        body: {
          vibe_budget: VIBE_BUDGET,
          api_budget: { ...API_BUDGET, initial_budget: 0, payg_enabled: true },
        },
      },
      subscription: { status: 200, body: SUBSCRIPTION },
    });
    const onTheBudget = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn: enabled.fetchFn });
    expect(onTheBudget.success && onTheBudget.apiBudget?.initialBudget).toBe(0);

    const viaSubscription = fetchStub({
      budget: {
        status: 200,
        body: {
          vibe_budget: VIBE_BUDGET,
          api_budget: { ...API_BUDGET, initial_budget: 0, payg_enabled: false },
        },
      },
      subscription: { status: 200, body: { ...SUBSCRIPTION, payg_enabled: true } },
    });
    const onTheSubscription = await queryMistralVibeQuota({
      apiKey: API_KEY,
      fetchFn: viaSubscription.fetchFn,
    });
    expect(onTheSubscription.success && onTheSubscription.apiBudget?.initialBudget).toBe(0);

    const absent = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: { ...SUBSCRIPTION, payg_enabled: true } },
    });
    const withoutObject = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn: absent.fetchFn });
    // A pay-as-you-go flag alone never invents a budget object to show.
    expect(withoutObject.success && withoutObject.apiBudget).toBeUndefined();
  });

  it("reports the API budget when the platform enables pay-as-you-go billing", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET, api_budget: API_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.apiBudget?.usagePercentage).toBe(10);
    expect(result.apiBudget?.initialBudget).toBe(50);
  });

  it("keeps a null currency as a fact and still reports the exact reset", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: { ...VIBE_BUDGET, currency: null } } },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget?.currency).toBeNull();
    expect(result.vibeBudget?.resetTimeIso).toBe("2026-12-01T00:00:00.000Z");
  });

  it("reports success without a budget when the platform sends no vibe_budget", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: {} },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget).toBeUndefined();
    expect(result.apiBudget).toBeUndefined();
    expect(result.subscription?.planLabel).toBe("Pro");
  });

  it("drops an unparsable reset instead of inventing one", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: { ...VIBE_BUDGET, reset_at: "not-a-date" } } },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget?.resetTimeIso).toBeUndefined();
  });

  it("keeps the budget when only the plan read fails", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 500 },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget?.usagePercentage).toBe(42.5);
    expect(result.subscription).toBeUndefined();
  });
});

describe("Mistral Vibe auth and error mapping", () => {
  it("maps 401 to an invalid-credential failure", async () => {
    const { fetchFn } = fetchStub({ budget: { status: 401 } });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result).toEqual({
      success: false,
      error: MISTRAL_VIBE_UNAUTHORIZED_MESSAGE,
      failureCategory: "credentials",
      httpStatus: 401,
    });
  });

  it("reports the exact 403 permission error for a personal credential", async () => {
    const { fetchFn } = fetchStub({ budget: { status: 403 } });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBe(MISTRAL_VIBE_FORBIDDEN_MESSAGE);
    expect(result.error).toContain("see_org_inference_usage");
    expect(result.failureCategory).toBe("credentials");
    expect(result.httpStatus).toBe(403);
    expect(result.error).not.toContain(API_KEY);
  });

  it("maps 404 to a platform without the billing API", async () => {
    const { fetchFn } = fetchStub({ budget: { status: 404 } });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result).toEqual({
      success: false,
      error: MISTRAL_VIBE_BILLING_UNAVAILABLE_MESSAGE,
      failureCategory: "provider_api",
      httpStatus: 404,
    });
  });

  it("maps a non-JSON body to a provider API failure", async () => {
    const { fetchFn } = fetchStub({ budget: { status: 200, raw: "<html>gateway</html>" } });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBe("Mistral budget response was not valid JSON.");
    expect(result.failureCategory).toBe("provider_api");
  });

  it("fails on a request that never answers, without echoing the key", async () => {
    const { fetchFn } = fetchStub({
      budget: () => new Promise<Response>(() => {}),
      subscription: () => new Promise<Response>(() => {}),
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn, requestTimeoutMs: 20 });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBe(MISTRAL_VIBE_TIMEOUT_MESSAGE);
    expect(result.error).not.toContain(API_KEY);
    expect(result.failureCategory).toBe("provider_api");
  });

  it("pins both billing reads with redirect: error", async () => {
    const { fetchFn, calls } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.redirect).toBe("error");
  });

  it("maps a refused redirect to a fixed message", async () => {
    const fetchFn = (async () => {
      throw new TypeError("unexpected redirect");
    }) as typeof fetch;

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result).toEqual({
      success: false,
      error: MISTRAL_VIBE_REDIRECT_MESSAGE,
      failureCategory: "provider_api",
    });
  });

  it("maps a thrown transport error to a fixed message that never quotes the key", async () => {
    const fetchFn = (async () => {
      throw new TypeError(`fetch failed: header value ${API_KEY} rejected`);
    }) as typeof fetch;

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result).toEqual({
      success: false,
      error: MISTRAL_VIBE_NETWORK_ERROR_MESSAGE,
      failureCategory: "provider_api",
    });
    if (result.success) return;
    expect(result.error).not.toContain(API_KEY);
  });

  it("maps an unreadable response to a fixed invalid-response message", async () => {
    const fetchFn = (async () => {
      throw new SyntaxError(`Unexpected token < in JSON for ${API_KEY}`);
    }) as typeof fetch;

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    expect(result).toEqual({
      success: false,
      error: MISTRAL_VIBE_INVALID_RESPONSE_MESSAGE,
      failureCategory: "provider_api",
    });
  });
});

describe("Mistral Vibe credential syntax", () => {
  it("accepts only printable non-whitespace ASCII of a sane length", () => {
    expect(isWellFormedMistralVibeApiKey(API_KEY)).toBe(true);
    expect(isWellFormedMistralVibeApiKey("a")).toBe(true);
    expect(isWellFormedMistralVibeApiKey("")).toBe(false);
    expect(isWellFormedMistralVibeApiKey("key with space")).toBe(false);
    expect(isWellFormedMistralVibeApiKey("key\twith\ttab")).toBe(false);
    expect(isWellFormedMistralVibeApiKey("key\nwith\nnewline")).toBe(false);
    expect(isWellFormedMistralVibeApiKey(`key${String.fromCharCode(7)}bell`)).toBe(false);
    expect(isWellFormedMistralVibeApiKey("clé")).toBe(false);
    expect(isWellFormedMistralVibeApiKey("k".repeat(513))).toBe(false);
  });

  it("refuses an unusable key before any request exists", async () => {
    const fetchFn = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

    for (const key of [`sk-mistral${String.fromCharCode(10)}X-Injected: 1`, "sk-mistral key", ""]) {
      const result = await queryMistralVibeQuota({ apiKey: key, fetchFn });

      expect(result).toEqual({
        success: false,
        error: MISTRAL_VIBE_INVALID_KEY_MESSAGE,
        failureCategory: "credentials",
      });
      expect(fetchFn).not.toHaveBeenCalled();
      if (result.success) continue;
      expect(result.error).not.toContain("sk-mistral");
      expect(result.error).not.toContain("X-Injected");
    }
    expect(MISTRAL_VIBE_INVALID_KEY_MESSAGE).toContain("invalid");
  });
});

describe("Mistral Vibe payload parsing", () => {
  it("keeps a FREE plan labelled and never derives identity from the plan", () => {
    expect(parseMistralVibeSubscription({ ...SUBSCRIPTION, plan_name: "FREE" })?.planLabel).toBe(
      "Free",
    );
    expect(parseMistralVibeSubscription({ ...SUBSCRIPTION, plan_name: "TEAM" })?.planLabel).toBe(
      "Team",
    );
    expect(parseMistralVibeSubscription({ ...SUBSCRIPTION, plan_name: "OTHER" })?.planLabel).toBe(
      undefined,
    );
    expect(parseMistralVibeSubscription({})?.planLabel).toBeUndefined();
  });

  it("rejects a budget object without the reported facts", () => {
    expect(parseMistralVibeBudget({ usage_percentage: 1 })).toBeUndefined();
    expect(parseMistralVibeBudget({ initial_budget: 10 })).toBeUndefined();
    expect(parseMistralVibeBudget(null)).toBeUndefined();
    expect(parseMistralVibeBudget({ usage_percentage: 0, initial_budget: 10 })).toEqual({
      usagePercentage: 0,
      initialBudget: 10,
      currency: null,
      paygEnabled: false,
    });
  });
});

/**
 * The identity read documented at `GET /v1/whoami`.
 *
 * `/v1/billing/budget` reports the organization's budgets and carries no
 * organization, workspace or billing id, so the two billing reads alone can
 * never prove that two keys bill one organization. The identity read exists only
 * for that question and only returns ids: no name, e-mail, principal, tier or
 * workspace field is parsed.
 */
describe("Mistral Vibe identity reads", () => {
  const WHOAMI = {
    customer_id: "3b241101-e2bb-4255-8caf-4136c566a962",
    organization: {
      id: "1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d",
      name: "Acme Corp",
      internal: false,
      kind: "S",
      org_tier: "E",
    },
    principal: {
      principal_type: "user",
      id: "8f14e45f-ceea-4e0a-9b0e-8f7d3c2a1b4e",
      email: "ada@example.com",
      first_name: "Ada",
      last_name: "Lovelace",
    },
    workspace: { id: "7f8e9d0c-1b2a-4c3d-8e9f-0a1b2c3d4e5f", name: "production" },
  };

  it("asks for no identity unless the caller requests it", async () => {
    const { fetchFn, calls } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
    });

    const result = await queryMistralVibeQuota({ apiKey: API_KEY, fetchFn });

    // A single credential has nothing to compare, so no extra request is made.
    expect(calls.map((call) => call.url).sort()).toEqual(
      [MISTRAL_VIBE_BUDGET_URL, MISTRAL_VIBE_SUBSCRIPTION_URL].sort(),
    );
    expect(calls.some((call) => call.url === MISTRAL_VIBE_IDENTITY_URL)).toBe(false);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.identity).toBeUndefined();
  });

  it("reads the billing identity from the documented endpoint in the same cycle", async () => {
    const { fetchFn, calls } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
      identity: { status: 200, body: WHOAMI },
    });

    const result = await queryMistralVibeQuota({
      apiKey: API_KEY,
      readAccountIdentity: true,
      fetchFn,
    });

    expect(calls.map((call) => call.url).sort()).toEqual(
      [MISTRAL_VIBE_BUDGET_URL, MISTRAL_VIBE_SUBSCRIPTION_URL, MISTRAL_VIBE_IDENTITY_URL].sort(),
    );
    for (const call of calls) {
      expect(call.authorization).toBe(`Bearer ${API_KEY}`);
      expect(call.redirect).toBe("error");
    }
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.identity).toEqual({
      organizationId: "1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d",
      customerId: "3b241101-e2bb-4255-8caf-4136c566a962",
    });
    // The read is for ids only: a name, e-mail, principal, tier or workspace
    // never reaches the result, a diagnostic or the persisted cache.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("Acme Corp");
    expect(serialized).not.toContain("ada@example.com");
    expect(serialized).not.toContain("Lovelace");
    expect(serialized).not.toContain("production");
    expect(serialized).not.toContain(WHOAMI.principal.id);
    expect(serialized).not.toContain(WHOAMI.workspace.id);
  });

  it("keeps the budget when the identity read is denied", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
      identity: { status: 403 },
    });

    const result = await queryMistralVibeQuota({
      apiKey: API_KEY,
      readAccountIdentity: true,
      fetchFn,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget?.usagePercentage).toBe(42.5);
    // No proven identity: the caller keeps both credentials as their own accounts.
    expect(result.identity).toBeUndefined();
  });

  it("keeps the budget when the identity read answers invalid JSON", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
      identity: { status: 200, raw: "not-json" },
    });

    const result = await queryMistralVibeQuota({
      apiKey: API_KEY,
      readAccountIdentity: true,
      fetchFn,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.identity).toBeUndefined();
  });

  it("keeps the budget when the identity request throws", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
      identity: async () => {
        throw new Error("network down");
      },
    });

    const result = await queryMistralVibeQuota({
      apiKey: API_KEY,
      readAccountIdentity: true,
      fetchFn,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget?.usagePercentage).toBe(42.5);
    expect(result.identity).toBeUndefined();
  });

  /** The console `WhoAmIResult` shape the official Vibe CLI reads with an API key. */
  const CONSOLE_WHOAMI = {
    plan_type: "CHAT",
    plan_name: "INDIVIDUAL",
    organization_kind: "S",
    customer_id: "3b241101-e2bb-4255-8caf-4136c566a962",
    api_base: "https://api.mistral.ai",
    vibe_base: "https://chat.mistral.ai",
    has_paid_vibe_entitlement: true,
    primitive_access_scope: "personal_and_shared",
  };

  it("falls back to the console identity read when /v1/whoami proves nothing", async () => {
    const { fetchFn, calls } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
      identity: { status: 403 },
      consoleIdentity: { status: 200, body: CONSOLE_WHOAMI },
    });

    const result = await queryMistralVibeQuota({
      apiKey: API_KEY,
      readAccountIdentity: true,
      fetchFn,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    // Only the billing customer: the console read carries no organization id.
    expect(result.identity).toEqual({ customerId: CONSOLE_WHOAMI.customer_id });
    const consoleCall = calls.find((call) => call.url === MISTRAL_VIBE_CONSOLE_IDENTITY_URL);
    expect(consoleCall?.authorization).toBe(`Bearer ${API_KEY}`);
    expect(consoleCall?.redirect).toBe("error");
    // Plan and tenant fields are never read from it.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("chat.mistral.ai");
    expect(serialized).not.toContain("personal_and_shared");
  });

  it("never asks the console when /v1/whoami proved an identity", async () => {
    const { fetchFn, calls } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
      identity: { status: 200, body: WHOAMI },
    });

    const result = await queryMistralVibeQuota({
      apiKey: API_KEY,
      readAccountIdentity: true,
      fetchFn,
    });

    expect(result.success).toBe(true);
    expect(calls.some((call) => call.url === MISTRAL_VIBE_CONSOLE_IDENTITY_URL)).toBe(false);
  });

  it("keeps the budget and proves nothing when both identity reads fail", async () => {
    const { fetchFn } = fetchStub({
      budget: { status: 200, body: { vibe_budget: VIBE_BUDGET } },
      subscription: { status: 200, body: SUBSCRIPTION },
      identity: { status: 403 },
      consoleIdentity: { status: 401 },
    });

    const result = await queryMistralVibeQuota({
      apiKey: API_KEY,
      readAccountIdentity: true,
      fetchFn,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.vibeBudget?.usagePercentage).toBe(42.5);
    expect(result.identity).toBeUndefined();
  });

  it("reads only a well-formed customer id from the console payload", () => {
    expect(parseMistralVibeConsoleIdentity(CONSOLE_WHOAMI)).toEqual({
      customerId: CONSOLE_WHOAMI.customer_id,
    });
    // An organization object there is never trusted as an organization id.
    expect(
      parseMistralVibeConsoleIdentity({ organization: { id: "1a2b3c4d" }, customer_id: null }),
    ).toBeUndefined();
    expect(parseMistralVibeConsoleIdentity({ customer_id: "line\nbreak" })).toBeUndefined();
    expect(parseMistralVibeConsoleIdentity(null)).toBeUndefined();
  });

  it("reports only the ids the platform documents, never a malformed one", () => {
    expect(parseMistralVibeAccountIdentity(WHOAMI)).toEqual({
      organizationId: WHOAMI.organization.id,
      customerId: WHOAMI.customer_id,
    });
    // A null customer is the documented "no customer selected" state.
    expect(
      parseMistralVibeAccountIdentity({ customer_id: null, organization: WHOAMI.organization }),
    ).toEqual({ organizationId: WHOAMI.organization.id });
    // The billing customer is a documented fallback when the organization is absent.
    expect(parseMistralVibeAccountIdentity({ customer_id: WHOAMI.customer_id })).toEqual({
      customerId: WHOAMI.customer_id,
    });
    expect(parseMistralVibeAccountIdentity({})).toBeUndefined();
    expect(parseMistralVibeAccountIdentity(null)).toBeUndefined();
    expect(parseMistralVibeAccountIdentity({ organization: { id: "" } })).toBeUndefined();
    expect(parseMistralVibeAccountIdentity({ organization: { id: 42 } })).toBeUndefined();
    // Whitespace or a control character is refused rather than trimmed: a
    // malformed id must never compare as if it were a proven identity.
    expect(parseMistralVibeAccountIdentity({ customer_id: "  " })).toBeUndefined();
    expect(parseMistralVibeAccountIdentity({ customer_id: "a".repeat(65) })).toBeUndefined();
    expect(parseMistralVibeAccountIdentity({ customer_id: "line\nbreak" })).toBeUndefined();
  });
});
