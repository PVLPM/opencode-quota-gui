import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialRow } from "../src/lib/opencode-auth.js";

const mocks = vi.hoisted(() => ({
  deriveResolvedAuthIdentity: vi.fn(async (params: unknown) => {
    const input = JSON.stringify(params);
    if (input.includes("null-member")) return null;
    const { createHash } = await import("node:crypto");
    return `rai1_${createHash("sha256").update(input).digest("base64url")}`;
  }),
  composeResolvedAuthIdentities: vi.fn(async (params: unknown) => {
    const { createHash } = await import("node:crypto");
    return `rai1_${createHash("sha256")
      .update(JSON.stringify({ composed: params }))
      .digest("base64url")}`;
  }),
}));

vi.mock("../src/lib/resolved-auth-identity.js", () => ({
  deriveResolvedAuthIdentity: mocks.deriveResolvedAuthIdentity,
  composeResolvedAuthIdentities: mocks.composeResolvedAuthIdentities,
}));

import { resolveCredentialRowsAuthIdentity } from "../src/lib/credential-row-identity.js";

function row(id: string, overrides: Partial<CredentialRow> = {}): CredentialRow {
  return {
    id,
    integrationId: "synthetic",
    label: "default",
    active: false,
    value: { type: "api", key: `${id}-key` },
    ...overrides,
  };
}

describe("credential row identity", () => {
  beforeEach(() => {
    mocks.deriveResolvedAuthIdentity.mockClear();
    mocks.composeResolvedAuthIdentities.mockClear();
  });

  it("composes every member sorted by source id so row order does not matter", async () => {
    const members = [
      { row: row("row_b"), credential: "secret-b", state: "usable" },
      { row: row("row_a"), credential: "secret-a", state: "usable" },
    ];

    const first = await resolveCredentialRowsAuthIdentity({
      providerId: "synthetic",
      members,
    });
    const reversed = await resolveCredentialRowsAuthIdentity({
      providerId: "synthetic",
      members: [...members].reverse(),
    });

    expect(first).not.toBeNull();
    expect(reversed).toBe(first);
    expect(first).not.toContain("secret-a");
    expect(first).not.toContain("secret-b");
    expect(mocks.composeResolvedAuthIdentities).toHaveBeenCalledTimes(2);
    expect(
      mocks.deriveResolvedAuthIdentity.mock.calls.map(
        (call) => (call[0] as { principal: { value: string } }).principal.value,
      ),
    ).toEqual(["secret-a", "secret-b", "secret-a", "secret-b"]);
  });

  it("returns null when any member identity is null instead of dropping the member", async () => {
    const identity = await resolveCredentialRowsAuthIdentity({
      providerId: "synthetic",
      members: [
        { row: row("row_a"), credential: "secret-a", state: "usable" },
        {
          row: row("row_failed"),
          state: "failed",
          error: "null-member",
          qualifiers: ["null-member"],
        },
      ],
    });

    expect(identity).toBeNull();
    expect(mocks.composeResolvedAuthIdentities).not.toHaveBeenCalled();
  });

  it("keeps resolveError rows distinct by connection id and never crashes on fallback values", async () => {
    const failedA = row("row_failed_a", {
      value: { type: "api" },
      resolveError: "refresh_failed: denied",
    });
    const failedB = row("row_failed_b", {
      value: { type: "api" },
      resolveError: "refresh_failed: denied",
    });

    const identity = await resolveCredentialRowsAuthIdentity({
      providerId: "synthetic",
      members: [
        { row: failedA, state: "failed", error: "refresh_failed: denied" },
        { row: failedB, state: "failed", error: "refresh_failed: denied" },
      ],
    });

    expect(identity).not.toBeNull();
    expect(mocks.deriveResolvedAuthIdentity).toHaveBeenCalledTimes(2);
    expect(mocks.deriveResolvedAuthIdentity.mock.calls[0]?.[0]).toMatchObject({
      providerId: "synthetic",
      principal: { kind: "stable-id", value: "account:row_failed_a" },
    });
    expect(mocks.deriveResolvedAuthIdentity.mock.calls[1]?.[0]).toMatchObject({
      providerId: "synthetic",
      principal: { kind: "stable-id", value: "account:row_failed_b" },
    });
  });

  it("returns null for a row with neither a credential nor a stable connection id", async () => {
    const identity = await resolveCredentialRowsAuthIdentity({
      providerId: "synthetic",
      members: [{ row: row(""), state: "failed", error: "missing principal" }],
    });

    expect(identity).toBeNull();
    expect(mocks.deriveResolvedAuthIdentity).not.toHaveBeenCalled();
  });

  it("includes connection id, label, active state, failure state, and qualifiers", async () => {
    const base = {
      row: row("row_a", { label: "Work", active: true }),
      credential: "secret-a",
      state: "usable",
      qualifiers: ["api=https://a.example"],
    };
    const baseline = await resolveCredentialRowsAuthIdentity({
      providerId: "synthetic",
      members: [base],
    });
    expect(baseline).not.toBeNull();

    const variants = [
      { ...base, row: { ...base.row, id: "row_b" } },
      { ...base, row: { ...base.row, label: "Personal" } },
      { ...base, row: { ...base.row, active: false } },
      { ...base, state: "failed", error: "HTTP 401" },
      { ...base, qualifiers: ["api=https://b.example"] },
    ];
    for (const variant of variants) {
      const changed = await resolveCredentialRowsAuthIdentity({
        providerId: "synthetic",
        members: [variant],
      });
      expect(changed).not.toBeNull();
      expect(changed).not.toBe(baseline);
    }
  });
});
