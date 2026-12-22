/**
 * Browser-safe quota provider identity.
 *
 * The registration catalog in `src/lib/provider-registration.ts` owns each
 * provider's label, runtime ids and shape, but the browser layer may not import
 * `src/lib` (`tests/gui.import-graph.test.ts`). This contract carries the one
 * fact a page needs from it: which raw id names which canonical provider.
 *
 * Ids and synonyms only — no labels, shapes or runtime ids. It is deliberately
 * a second copy kept honest by `tests/provider-identity.test.ts`, which pins it
 * to `QUOTA_PROVIDER_REGISTRATION_SOURCE` in both directions, so a provider
 * added there cannot silently stay unknown here.
 */

/** Each canonical quota provider id and the raw ids that name it. */
export const QUOTA_PROVIDER_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  anthropic: [],
  "claude-agent": ["claude-code", "claude"],
  copilot: ["github-copilot", "copilot-chat", "github-copilot-chat"],
  openai: [],
  openrouter: [],
  kilo: [],
  cursor: ["cursor-acp", "open-cursor", "@rama_nigg/open-cursor"],
  "alibaba-coding-plan": ["alibaba"],
  "alibaba-token-plan": [],
  synthetic: [],
  chutes: [],
  "google-gemini-cli": ["gemini-cli", "google-gemini", "opencode-gemini-auth", "gemini"],
  "google-agy": ["opencode-agy-auth", "google-agy-auth"],
  "antigravity-cli": ["agy", "antigravity"],
  zai: [],
  zhipu: ["glm-coding-plan", "zhipu-coding-plan", "zhipuai-coding-plan"],
  nanogpt: ["nano-gpt"],
  "minimax-coding-plan": ["minimax"],
  "minimax-china-coding-plan": ["minimax-cn", "minimax-china", "minimax-cn-coding-plan"],
  "kimi-code-plan-global": [],
  "kimi-code-plan-cn": ["kimi", "kimi-for-code", "kimi-code", "kimi-for-coding"],
  deepseek: ["deep-seek"],
  mistral: ["mistral-vibe", "vibe"],
  xai: [],
  xiaomi: ["xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp"],
  "opencode-go": ["opencode-go-subscription"],
  opencode: ["opencode-zen"],
  "ollama-cloud": [],
  "quota-providers": [],
};

/**
 * Synonym to canonical id. A `Map` has no inherited keys, so `constructor` or
 * `__proto__` can never resolve to something that merely looks like an entry.
 */
const CANONICAL_BY_SYNONYM: ReadonlyMap<string, string> = new Map(
  Object.entries(QUOTA_PROVIDER_SYNONYMS).flatMap(([id, synonyms]) =>
    synonyms.map((synonym) => [synonym, id] as const),
  ),
);

/**
 * The canonical quota provider id a raw id names, or `undefined` when it is
 * unknown. Exactly `getQuotaProviderRegistration(id)?.id`: trim, lowercase,
 * resolve a synonym, then require a canonical id.
 */
export function canonicalQuotaProviderId(id: string): string | undefined {
  const normalized = id.trim().toLowerCase();
  const synonym = CANONICAL_BY_SYNONYM.get(normalized);
  if (synonym !== undefined) return synonym;
  return Object.hasOwn(QUOTA_PROVIDER_SYNONYMS, normalized) ? normalized : undefined;
}
