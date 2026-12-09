import type { CostBuckets } from "./modelsdev-pricing.js";

/**
 * Anthropic bills a cache write that keeps the one-hour TTL at 2× the model's
 * base input rate, while the catalog's single `cache_write` rate is the
 * five-minute price (1.25× input for the current Claude models).
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 */
const CACHE_WRITE_1H_INPUT_MULTIPLIER = 2;

export interface TokenBucketLike {
  input: number;
  output: number;
  reasoning: number;
  cache_read: number;
  cache_write: number;
  /**
   * Anthropic cache writes that keep the one-hour TTL. Kept apart from
   * `cache_write`, which holds the five-minute writes, because the two price
   * differently.
   */
  cache_write_1h?: number;
}

type TokenBucketKey = keyof TokenBucketLike;

const TOKEN_BUCKET_KEYS = [
  "input",
  "output",
  "cache_read",
  "cache_write",
  "cache_write_1h",
  "reasoning",
] as const;

function tokenCount(tokens: TokenBucketLike, bucket: TokenBucketKey): number {
  return tokens[bucket] ?? 0;
}

function perToken(usdPer1M?: number): number {
  return typeof usdPer1M === "number" ? usdPer1M / 1_000_000 : 0;
}

/**
 * Rate for one token bucket, including only the documented fallbacks:
 * cache read/write to input, reasoning to output. `undefined` means the entry
 * has no authoritative rate for that bucket.
 */
export function rateForTokenBucket(rates: CostBuckets, bucket: TokenBucketKey): number | undefined {
  switch (bucket) {
    case "input":
      return rates.input;
    case "output":
      return rates.output;
    case "cache_read":
      return rates.cache_read ?? rates.input;
    case "cache_write":
      return rates.cache_write ?? rates.input;
    case "cache_write_1h":
      // Never the catalog `cache_write`: that rate is the five-minute price.
      return typeof rates.input === "number"
        ? rates.input * CACHE_WRITE_1H_INPUT_MULTIPLIER
        : undefined;
    case "reasoning":
      return rates.reasoning ?? rates.output;
  }
}

/**
 * Split positive token buckets by whether an applicable rate exists. Missing
 * base input/output rates are not zero; explicit zero rates count as known.
 */
export type TokenRateCoverage = {
  /** Positive tokens in buckets with an applicable rate. */
  pricedTokens: number;
  /** Positive tokens in buckets with no applicable rate. */
  unpricedTokens: number;
};

export function tokenRateCoverage(rates: CostBuckets, tokens: TokenBucketLike): TokenRateCoverage {
  let pricedTokens = 0;
  let unpricedTokens = 0;
  for (const bucket of TOKEN_BUCKET_KEYS) {
    const count = tokenCount(tokens, bucket);
    if (!(count > 0)) continue;
    if (typeof rateForTokenBucket(rates, bucket) === "number") {
      pricedTokens += count;
    } else {
      unpricedTokens += count;
    }
  }
  return { pricedTokens, unpricedTokens };
}

/**
 * True when positive cache-read tokens are charged at the input rate because
 * the entry has no cache-read rate of its own. A prompt cache read bills below
 * fresh input, so a cost computed this way is an upper bound: the owner's own
 * rule, declared here so every pricing pipeline agrees on it.
 *
 * A missing `cache_write` rate is deliberately not part of this rule: those
 * providers bill cache writes at the input price, so no marker is due.
 */
export function cacheReadPricedAtInputRate(rates: CostBuckets, tokens: TokenBucketLike): boolean {
  return (
    tokenCount(tokens, "cache_read") > 0 &&
    rates.cache_read === undefined &&
    typeof rates.input === "number"
  );
}

/**
 * Split token counts into the buckets that can be priced and the buckets that
 * have no applicable rate. Explicit zero rates count as priced; missing rates
 * do not. Consumers that can only report one complete number use this to avoid
 * charging unpriced tokens at zero.
 */
export function splitTokenBucketsByRate(
  rates: CostBuckets,
  tokens: TokenBucketLike,
): { priced: TokenBucketLike; unpriced: TokenBucketLike } {
  const priced: TokenBucketLike = {
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_write: 0,
  };
  const unpriced: TokenBucketLike = {
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_write: 0,
  };

  for (const bucket of TOKEN_BUCKET_KEYS) {
    const count = tokenCount(tokens, bucket);
    if (!(count > 0)) continue;
    if (typeof rateForTokenBucket(rates, bucket) === "number") {
      priced[bucket] = count;
    } else {
      unpriced[bucket] = count;
    }
  }

  return { priced, unpriced };
}

export function calculateUsdFromTokenBuckets(rates: CostBuckets, tokens: TokenBucketLike): number {
  return (
    tokens.input * perToken(rateForTokenBucket(rates, "input")) +
    tokens.output * perToken(rateForTokenBucket(rates, "output")) +
    tokens.cache_read * perToken(rateForTokenBucket(rates, "cache_read")) +
    tokens.cache_write * perToken(rateForTokenBucket(rates, "cache_write")) +
    tokenCount(tokens, "cache_write_1h") * perToken(rateForTokenBucket(rates, "cache_write_1h")) +
    tokens.reasoning * perToken(rateForTokenBucket(rates, "reasoning"))
  );
}
