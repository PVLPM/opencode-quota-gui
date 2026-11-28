/**
 * Mistral Vibe credential discovery.
 *
 * Every test uses temporary directories and injected environment/stored rows, so
 * no test reads the real home directory, the real Vibe dotenv or OpenCode's real
 * credential store. A credential value is asserted only where the test must
 * prove discovery worked; it never reaches an error, a status detail or a log.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getVibeEnvFilePath,
  getVibeHomeDir,
  MISTRAL_API_KEY_ENV_VAR,
  MISTRAL_VIBE_DEFAULT_LABEL,
  mistralVibeIdentityKey,
  parseDotenvValue,
  resolveMistralVibeCredentials,
} from "../src/lib/mistral-vibe-auth.js";
import type { CredentialRow } from "../src/lib/opencode-auth.js";
import { QUOTA_PROVIDER_REGISTRATION_SOURCE } from "../src/lib/provider-registration.js";

const temporaryRoots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "mistral-vibe-auth-"));
  temporaryRoots.push(root);
  return root;
}

async function writeDotenv(dir: string, content: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, ".env");
  await writeFile(filePath, content, "utf8");
  return filePath;
}

function storedRow(overrides: Partial<CredentialRow> = {}): CredentialRow {
  return {
    id: "credential-row-1",
    integrationId: "mistral",
    label: "",
    active: true,
    value: { type: "api", key: "stored-key" },
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe("Vibe home resolution", () => {
  it("uses VIBE_HOME when set and the documented default otherwise", async () => {
    const root = await makeRoot();
    expect(getVibeHomeDir({ VIBE_HOME: root }, "/unused-home")).toBe(root);
    expect(getVibeHomeDir({ VIBE_HOME: `  ${root}  ` }, "/unused-home")).toBe(root);
    // No VIBE_HOME: `~/.vibe` under the injected home, never the real one.
    expect(getVibeHomeDir({}, root)).toBe(path.join(root, ".vibe"));
    expect(getVibeEnvFilePath({}, root)).toBe(path.join(root, ".vibe", ".env"));
  });
});

describe("dotenv value parsing", () => {
  it("reads the Vibe key through comments, export and quoting", () => {
    const content = [
      "# Vibe configuration",
      "OTHER=1",
      "export MISTRAL_API_KEY=plain-value",
      "TRAILING=space",
    ].join("\n");
    expect(parseDotenvValue(content, MISTRAL_API_KEY_ENV_VAR)).toBe("plain-value");
    expect(parseDotenvValue(`MISTRAL_API_KEY="double-quoted"`, MISTRAL_API_KEY_ENV_VAR)).toBe(
      "double-quoted",
    );
    expect(parseDotenvValue("MISTRAL_API_KEY='single-quoted'", MISTRAL_API_KEY_ENV_VAR)).toBe(
      "single-quoted",
    );
    expect(parseDotenvValue("MISTRAL_API_KEY=value # comment", MISTRAL_API_KEY_ENV_VAR)).toBe(
      "value",
    );
    expect(
      parseDotenvValue("# MISTRAL_API_KEY=commented", MISTRAL_API_KEY_ENV_VAR),
    ).toBeUndefined();
    expect(parseDotenvValue("MISTRAL_API_KEY=", MISTRAL_API_KEY_ENV_VAR)).toBeUndefined();
    expect(parseDotenvValue("", MISTRAL_API_KEY_ENV_VAR)).toBeUndefined();
  });

  it("strips an inline comment from an unquoted value only", () => {
    expect(parseDotenvValue("MISTRAL_API_KEY=unquoted # note", MISTRAL_API_KEY_ENV_VAR)).toBe(
      "unquoted",
    );
    // A `#` inside the quotes belongs to the value; what follows the closing
    // quote is a comment.
    expect(
      parseDotenvValue('MISTRAL_API_KEY="double # kept" # note', MISTRAL_API_KEY_ENV_VAR),
    ).toBe("double # kept");
    expect(
      parseDotenvValue("MISTRAL_API_KEY='single # kept' # note", MISTRAL_API_KEY_ENV_VAR),
    ).toBe("single # kept");
    // A `#` glued to the value is not a comment, matching the dotenv grammar.
    expect(parseDotenvValue("MISTRAL_API_KEY=value#glued", MISTRAL_API_KEY_ENV_VAR)).toBe(
      "value#glued",
    );
  });

  it("keeps the last assignment of a duplicated key, as python-dotenv does", () => {
    expect(
      parseDotenvValue(
        "MISTRAL_API_KEY=first\nOTHER=1\nMISTRAL_API_KEY=second",
        MISTRAL_API_KEY_ENV_VAR,
      ),
    ).toBe("second");
    // An empty assignment never clears a value set later in the file.
    expect(
      parseDotenvValue("MISTRAL_API_KEY=\nMISTRAL_API_KEY=set-later", MISTRAL_API_KEY_ENV_VAR),
    ).toBe("set-later");
    // A trailing empty assignment leaves no key at all, which is how the Vibe
    // CLI reads the merged mapping.
    expect(
      parseDotenvValue("MISTRAL_API_KEY=set\nMISTRAL_API_KEY=", MISTRAL_API_KEY_ENV_VAR),
    ).toBeUndefined();
    expect(
      parseDotenvValue("MISTRAL_API_KEY= # only a comment", MISTRAL_API_KEY_ENV_VAR),
    ).toBeUndefined();
  });

  it("ignores a comment after a quoted value inside a larger file", () => {
    const content = [
      "# generated by the Vibe CLI",
      'export MISTRAL_API_KEY="quoted-key" # managed',
      "OTHER=value",
    ].join("\r\n");
    expect(parseDotenvValue(content, MISTRAL_API_KEY_ENV_VAR)).toBe("quoted-key");
  });
});

describe("Mistral Vibe credential discovery", () => {
  it("reads MISTRAL_API_KEY from <VIBE_HOME>/.env", async () => {
    const vibeHome = path.join(await makeRoot(), "vibe-home");
    const envPath = await writeDotenv(vibeHome, "MISTRAL_API_KEY=dotenv-key\n");
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome },
      readStoredRows: async () => [],
    });

    expect(resolution.credentials).toHaveLength(1);
    expect(resolution.credentials[0]?.source).toBe("vibe_dotenv");
    expect(resolution.credentials[0]?.sourceId).toBe("vibe-dotenv");
    expect(resolution.credentials[0]?.identityKey).toBe(mistralVibeIdentityKey("dotenv-key"));
    expect(resolution.checkedPaths).toEqual([envPath]);
  });

  it("defaults to <home>/.vibe without VIBE_HOME", async () => {
    const home = await makeRoot();
    await writeDotenv(path.join(home, ".vibe"), "MISTRAL_API_KEY=default-home-key\n");
    const resolution = await resolveMistralVibeCredentials({
      env: {},
      homeDir: home,
      readStoredRows: async () => [],
    });

    expect(resolution.credentials.map((credential) => credential.source)).toEqual(["vibe_dotenv"]);
    expect(resolution.checkedPaths).toEqual([path.join(home, ".vibe", ".env")]);
  });

  it("honours the MISTRAL_API_KEY environment variable", async () => {
    const vibeHome = await makeRoot();
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome, MISTRAL_API_KEY: "env-key" },
      readStoredRows: async () => [],
    });

    expect(resolution.credentials[0]?.source).toBe("env");
    expect(resolution.credentials[0]?.sourceId).toBe("vibe-env");
  });

  it("collapses the same key from both slots into one account", async () => {
    const vibeHome = await makeRoot();
    await writeDotenv(vibeHome, "MISTRAL_API_KEY=shared-key\n");
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome, MISTRAL_API_KEY: "shared-key" },
      readStoredRows: async () => [storedRow({ value: { type: "api", key: "shared-key" } })],
    });

    expect(resolution.credentials).toHaveLength(1);
    expect(resolution.credentials[0]?.source).toBe("env");
  });

  it("keeps two different slots as separate accounts and never invents identity", async () => {
    const vibeHome = await makeRoot();
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome, MISTRAL_API_KEY: "first-key" },
      readStoredRows: async () => [storedRow({ value: { type: "api", key: "second-key" } })],
    });

    expect(resolution.credentials.map((credential) => credential.sourceId)).toEqual([
      "vibe-env",
      "credential-row-1",
    ]);
    const identities = resolution.credentials.map((credential) => credential.identityKey);
    expect(new Set(identities).size).toBe(2);
    for (const identity of identities) {
      expect(identity).toMatch(/^[a-f0-9]{64}$/u);
    }
    expect(mistralVibeIdentityKey("first-key")).toBe(identities[0]);
  });

  /**
   * One Mistral subscription cannot be observed twice. The platform reports no
   * account or billing id, so the resolver keeps exactly one Vibe-side slot: the
   * environment key when it exists, otherwise `<VIBE_HOME>/.env`. A stale
   * environment key therefore cannot become a second card, and a differing
   * dotenv key is never claimed as another account.
   */
  it("lets the environment key shadow the dotenv instead of reading both", async () => {
    const vibeHome = await makeRoot();
    await writeDotenv(vibeHome, "MISTRAL_API_KEY=dotenv-key\n");
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome, MISTRAL_API_KEY: "env-key" },
      readStoredRows: async () => [],
    });

    expect(resolution.credentials.map((credential) => credential.sourceId)).toEqual(["vibe-env"]);
    expect(resolution.credentials[0]?.identityKey).toBe(mistralVibeIdentityKey("env-key"));
    // The dotenv was never read, so it is not reported as an inspected path.
    expect(resolution.checkedPaths).toEqual([]);
  });

  /**
   * Every saved OpenCode `mistral` login is a credential the user asked us to
   * monitor, active or not: a genuinely different saved account must be read
   * again. One organization's keys are collapsed for presentation by the
   * provider's documented identity read, not by dropping saved logins here.
   */
  it("reads every saved OpenCode Mistral login, active or not", async () => {
    const calls: Array<{ integrationIds: readonly string[]; firstOnly?: boolean }> = [];
    vi.resetModules();
    vi.doMock("../src/lib/opencode-auth.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/lib/opencode-auth.js")>()),
      readCredentialRows: async (
        integrationIds: readonly string[],
        options: { firstOnly?: boolean } = {},
      ) => {
        calls.push({ integrationIds, firstOnly: options.firstOnly });
        return [
          storedRow(),
          storedRow({
            id: "credential-row-2",
            label: "work",
            active: false,
            value: { type: "api", key: "second-stored-key" },
          }),
        ];
      },
    }));
    try {
      const { resolveMistralVibeCredentials: resolveFresh } = await import(
        "../src/lib/mistral-vibe-auth.js"
      );
      const resolution = await resolveFresh({ env: {}, homeDir: await makeRoot() });
      expect(resolution.credentials.map((credential) => credential.sourceId)).toEqual([
        "credential-row-1",
        "credential-row-2",
      ]);
      expect(resolution.credentials.map((credential) => credential.active)).toEqual([true, false]);
      // Two different keys stay two credentials with two identities; only the
      // provider's identity read may collapse their presentation.
      expect(new Set(resolution.credentials.map((credential) => credential.identityKey)).size).toBe(
        2,
      );
      expect(calls).toEqual([{ integrationIds: ["mistral"], firstOnly: undefined }]);
    } finally {
      vi.doUnmock("../src/lib/opencode-auth.js");
      vi.resetModules();
    }
  });

  it("uses OpenCode's stored Mistral login when no environment key exists", async () => {
    const vibeHome = await makeRoot();
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome },
      readStoredRows: async () => [
        storedRow(),
        // A failed connection keeps its id but carries no key.
        storedRow({ id: "failed-row", value: { type: "api" }, active: false }),
      ],
    });

    expect(resolution.credentials).toHaveLength(1);
    expect(resolution.credentials[0]?.source).toBe("opencode.db");
    expect(resolution.credentials[0]?.sourceId).toBe("credential-row-1");
    expect(resolution.credentials[0]?.active).toBe(true);
  });

  it("labels every credential with the provider name, never the login alias or an active marker", async () => {
    const vibeHome = await makeRoot();
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome },
      readStoredRows: async () => [
        storedRow({ label: "Mistral Studio?" }),
        storedRow({
          id: "credential-row-2",
          label: "default",
          active: false,
          value: { type: "api", key: "second-stored-key" },
        }),
      ],
    });

    // Nothing proves whether a key is a Vibe or a Studio key, so a card is never
    // labelled with the connection's own alias, and the header shows no "active"
    // marker: the account is the organization's, not the login's.
    expect(resolution.credentials.map((credential) => credential.label)).toEqual([
      MISTRAL_VIBE_DEFAULT_LABEL,
      MISTRAL_VIBE_DEFAULT_LABEL,
    ]);
    // The active flag itself stays available to the consolidation rule.
    expect(resolution.credentials.map((credential) => credential.active)).toEqual([true, false]);
  });

  it("names each credential's origin for Settings while the card keeps the provider name", async () => {
    const vibeHome = await makeRoot();
    await writeDotenv(vibeHome, "MISTRAL_API_KEY=dotenv-key");
    // The dotenv is only read when the environment supplies no key.
    const fromDotenv = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome },
      readStoredRows: async () => [],
    });
    expect(fromDotenv.credentials.map(({ label, sourceLabel }) => [label, sourceLabel])).toEqual([
      [MISTRAL_VIBE_DEFAULT_LABEL, "Vibe .env"],
    ]);

    const fromEnv = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome, MISTRAL_API_KEY: "env-key" },
      readStoredRows: async () => [],
    });
    expect(fromEnv.credentials.map(({ label, sourceLabel }) => [label, sourceLabel])).toEqual([
      [MISTRAL_VIBE_DEFAULT_LABEL, "MISTRAL_API_KEY"],
    ]);

    // A saved OpenCode login is named by the user's own connection alias; one
    // without an alias falls back to the credential source, never to an id.
    const stored = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: path.join(await makeRoot(), "no-dotenv") },
      readStoredRows: async () => [
        storedRow({ label: "work-laptop" }),
        storedRow({ id: "credential-row-2", label: "  ", value: { type: "api", key: "other" } }),
      ],
    });
    expect(stored.credentials.map(({ label, sourceLabel }) => [label, sourceLabel])).toEqual([
      [MISTRAL_VIBE_DEFAULT_LABEL, "work-laptop"],
      [MISTRAL_VIBE_DEFAULT_LABEL, "OpenCode"],
    ]);
  });

  it("never returns a credential value in its diagnostics-shaped output", async () => {
    const vibeHome = path.join(await makeRoot(), "vibe-home");
    await writeDotenv(vibeHome, "MISTRAL_API_KEY=secret-value-that-must-not-leak\n");
    const resolution = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome },
      readStoredRows: async () => [],
    });

    const serialized = JSON.stringify({
      checkedPaths: resolution.checkedPaths,
      sources: resolution.credentials.map((credential) => credential.source),
      sourceIds: resolution.credentials.map((credential) => credential.sourceId),
      identityKeys: resolution.credentials.map((credential) => credential.identityKey),
    });
    expect(serialized).not.toContain("secret-value-that-must-not-leak");
  });

  it("declares only the credential sources the resolver actually reads", async () => {
    const mistral = QUOTA_PROVIDER_REGISTRATION_SOURCE.find((entry) => entry.id === "mistral");
    expect(mistral?.shape.authFallbacks).toEqual(["env_api_key"]);

    // The resolver reads the environment variable, the Vibe dotenv and
    // OpenCode's active Mistral login, and nothing else: the registration must
    // not advertise a source this resolver never reads. Each slot is observed
    // where it applies, because the environment now shadows the dotenv.
    const vibeHome = await makeRoot();
    await writeDotenv(vibeHome, "MISTRAL_API_KEY=dotenv-key\n");
    const fromDotenv = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome },
      readStoredRows: async () => [],
    });
    expect(fromDotenv.credentials.map((credential) => credential.source)).toEqual(["vibe_dotenv"]);

    const fromEnv = await resolveMistralVibeCredentials({
      env: { VIBE_HOME: vibeHome, MISTRAL_API_KEY: "env-key" },
      readStoredRows: async () => [],
    });
    expect(fromEnv.credentials.map((credential) => credential.source)).toEqual(["env"]);

    const fromOpencode = await resolveMistralVibeCredentials({
      env: {},
      homeDir: await makeRoot(),
      readStoredRows: async () => [storedRow()],
    });
    expect(fromOpencode.credentials.map((credential) => credential.source)).toEqual([
      "opencode.db",
    ]);
  });
});
