import { describe, expect, it } from "vitest";
import {
  canonicalQuotaProviderId,
  QUOTA_PROVIDER_SYNONYMS,
} from "../src/contracts/provider-identity.js";
import { getQuotaProviderRegistration } from "../src/lib/provider-metadata.js";
import { QUOTA_PROVIDER_REGISTRATION_SOURCE } from "../src/lib/provider-registration.js";

/**
 * The browser-safe identity table is a second copy of the registration
 * catalog's ids and synonyms. This pins the copy to its source in both
 * directions, so it cannot drift into a second source of truth.
 */
describe("browser-safe quota provider identity", () => {
  it("matches the registration source's ids and synonyms exactly, in both directions", () => {
    const source = Object.fromEntries(
      QUOTA_PROVIDER_REGISTRATION_SOURCE.map((entry) => [entry.id, [...entry.synonyms].sort()]),
    );
    const table = Object.fromEntries(
      Object.entries(QUOTA_PROVIDER_SYNONYMS).map(([id, synonyms]) => [id, [...synonyms].sort()]),
    );

    // One comparison covers every direction: a missing id, an extra id, and a
    // changed synonym list each make the records differ.
    expect(table).toEqual(source);
  });

  it("agrees with the registration catalog for every id, synonym, variant and unknown id", () => {
    const known = QUOTA_PROVIDER_REGISTRATION_SOURCE.flatMap((entry) => [
      entry.id,
      ...entry.synonyms,
    ]);
    const variants = known.flatMap((id) => [id.toUpperCase(), ` \t${id.toUpperCase()}  `]);
    const unknown = [
      "",
      "   ",
      "SENTINEL_PRIVATE_PROVIDER",
      "gemini-x",
      "constructor",
      "__proto__",
      "toString",
    ];

    for (const id of [...known, ...variants, ...unknown]) {
      expect(canonicalQuotaProviderId(id), JSON.stringify(id)).toBe(
        getQuotaProviderRegistration(id)?.id,
      );
    }
  });
});
