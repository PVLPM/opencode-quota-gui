/**
 * One row's price and one accumulator, shared by every usage pipeline.
 *
 * Before this module each pipeline reimplemented the same three steps — sum the
 * token buckets, call the pricing primitive, turn its outcome into a
 * completeness status — and they disagreed at the edges: only Analytics applied
 * OpenCode's recorded-cost fallback, only the imported-activity read kept the
 * one-hour cache-write split, and the cost status was re-derived per surface.
 * The status is now declared once, here, so a row is priced the same way
 * whichever read it arrived through.
 *
 * The primitive itself stays `priceTokenBuckets` / `priceTokenBucketsWithRecordedCost`
 * in `quota-stats.ts`; this module only composes it, and it never resolves a
 * route, reads a rate snapshot, or computes a cost on its own.
 */
import type { CostedTokens, TokenStack } from "../contracts/dashboard.js";
import { sumTokenStack } from "../contracts/guards.js";
import type { PricingResolution } from "./quota-stats.js";
import { priceTokenBuckets, priceTokenBucketsWithRecordedCost } from "./quota-stats.js";
import type { TokenBuckets } from "./token-buckets.js";
import { totalTokenBuckets } from "./token-buckets.js";

/**
 * How one row's cost was obtained. The four pipelines differ only in which of
 * these they can produce; the token arithmetic and the display rule are the
 * same for all of them.
 *
 * - `priced`: every recorded token carried an applicable catalog rate.
 * - `partial`: some tokens were priced, others had no applicable rate; the cost
 *   is a lower bound and `unpricedTokens` says how much was left out.
 * - `recorded_cost`: no catalog rate priced the route, so OpenCode's own
 *   recorded message cost was used (Analytics only, opt-in).
 * - `unpriced`: the route is known but carries no usable rates.
 * - `unknown`: the route could not be resolved at all.
 */
export type UsageRowPricingStatus = "priced" | "partial" | "recorded_cost" | "unpriced" | "unknown";

/** One usage row as the pricing primitive reads it. */
export interface UsageRowInput {
  providerID?: string | null;
  modelID?: string | null;
  /** Recorded buckets, including the optional one-hour cache-write split. */
  tokens: TokenBuckets;
  /** OpenCode's own recorded cost for this row, used only by the opt-in fallback. */
  recordedCostUsd?: number;
  /** Physical completion instant, for exact historical temporal rates. */
  atMs?: number;
}

export interface PriceUsageRowOptions {
  /**
   * Use OpenCode's recorded message cost when no catalog rate prices the
   * route. Only Analytics opts in: the recorded figure is the host's own
   * money, so a surface that claims an API-equivalent estimate must not adopt
   * it silently.
   */
  recordedCostFallback?: boolean;
  /** Reuse key resolution across many rows of the same source. */
  cache?: Map<string, PricingResolution>;
}

/**
 * What one row contributes to a total. The accumulator reads nothing else, so a
 * pipeline that already stores these fields flat — the incremental Analytics
 * model does, per owned step — passes its own record instead of building a
 * temporary per step.
 */
export interface UsageCostContribution {
  /** Recorded counts in contract naming. */
  tokens: TokenStack & { cacheWrite1h?: number };
  /** True when at least one token was priced, so `costUsd` is a measurement. */
  pricedAny: boolean;
  /** Cost of the priced tokens, recorded-cost fallback included. */
  costUsd: number;
  /** Positive tokens whose buckets had no applicable rate. */
  unpricedTokens: number;
  /** Positive tokens on a route no price could be resolved for. */
  unknownTokens: number;
  /** Portion of `costUsd` taken from OpenCode's recorded cost. */
  recordedCostUsd: number;
  /** Tokens the recorded-cost fallback priced. */
  recordedCostTokens: number;
  /** Cache hits were charged at the input rate: `costUsd` can only be too high. */
  upperBound: boolean;
}

/**
 * One priced row: a contribution plus how its price was obtained and the
 * recorded token count.
 */
export interface PricedUsageRow extends UsageCostContribution {
  total: number;
  status: UsageRowPricingStatus;
}

/** Token counts in contract naming, with the optional one-hour write split kept. */
function contractTokens(tokens: TokenBuckets): TokenStack & { cacheWrite1h?: number } {
  const oneHour = tokens.cache_write_1h ?? 0;
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cacheRead: tokens.cache_read,
    cacheWrite: tokens.cache_write,
    ...(oneHour > 0 ? { cacheWrite1h: oneHour } : {}),
  };
}

/**
 * Price one row. Every pipeline's per-row cost comes from here, so the status
 * rule below is the single declaration of what "complete" means.
 */
export function priceUsageRow(
  row: UsageRowInput,
  options: PriceUsageRowOptions = {},
): PricedUsageRow {
  const tokens = contractTokens(row.tokens);
  const total = totalTokenBuckets(row.tokens);
  const outcome =
    options.recordedCostFallback === true
      ? priceTokenBucketsWithRecordedCost({
          providerID: row.providerID,
          modelID: row.modelID,
          tokens: row.tokens,
          recordedCostUsd: row.recordedCostUsd,
          atMs: row.atMs,
          cache: options.cache,
        })
      : priceTokenBuckets({
          providerID: row.providerID,
          modelID: row.modelID,
          tokens: row.tokens,
          atMs: row.atMs,
          cache: options.cache,
        });

  const priced = (
    status: UsageRowPricingStatus,
    costUsd: number,
    rest: Partial<PricedUsageRow> = {},
  ): PricedUsageRow => ({
    tokens,
    total,
    status,
    pricedAny: true,
    costUsd,
    unpricedTokens: 0,
    unknownTokens: 0,
    recordedCostUsd: 0,
    recordedCostTokens: 0,
    upperBound: false,
    ...rest,
  });

  switch (outcome.status) {
    case "priced":
      return priced("priced", outcome.costUsd, {
        upperBound: outcome.cacheReadAtInputRate === true,
      });
    case "partial":
      return priced("partial", outcome.costUsd, {
        unpricedTokens: outcome.unpricedTokens,
        upperBound: outcome.cacheReadAtInputRate === true,
      });
    case "recorded_cost":
      // The recorded figure is the host's own money, not a rate calculation:
      // no upper-bound marker applies to it.
      return priced("recorded_cost", outcome.costUsd, {
        recordedCostUsd: outcome.costUsd,
        recordedCostTokens: outcome.recordedTokens,
      });
    case "unpriced":
      return {
        ...priced("unpriced", 0),
        pricedAny: false,
        unpricedTokens: total,
      };
    default:
      return {
        ...priced("unknown", 0),
        pricedAny: false,
        unknownTokens: total,
      };
  }
}

/**
 * Recorded tokens and cost of many rows. One accumulation shape for every
 * pipeline; `pricedCount` and `upperBoundCount` make the statuses exact under
 * the incremental model's add/remove cycles, where a plain boolean would drift.
 */
export interface UsageCostAccumulator {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** Anthropic 1h-TTL writes, only recorded by the transcript readers. */
  cacheWrite1h: number;
  output: number;
  reasoning: number;
  costUsd: number;
  /** Rows that priced at least one token; `> 0` is what makes a cost exist. */
  pricedCount: number;
  unpricedTokens: number;
  unknownTokens: number;
  recordedCostUsd: number;
  recordedCostTokens: number;
  /** Rows whose cost is an upper bound; `> 0` marks the whole total. */
  upperBoundCount: number;
}

export function createUsageCostAccumulator(): UsageCostAccumulator {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: 0,
    reasoning: 0,
    costUsd: 0,
    pricedCount: 0,
    unpricedTokens: 0,
    unknownTokens: 0,
    recordedCostUsd: 0,
    recordedCostTokens: 0,
    upperBoundCount: 0,
  };
}

/**
 * Add one priced row. The row's own fields are read as given, so a caller that
 * already stores them flat can pass its record directly instead of building a
 * temporary.
 */
export function addPricedUsageRow(
  accumulator: UsageCostAccumulator,
  row: UsageCostContribution,
): void {
  applyRow(accumulator, row, 1);
}

/** Undo one priced row: the incremental model replaces a row by removing it. */
export function removePricedUsageRow(
  accumulator: UsageCostAccumulator,
  row: UsageCostContribution,
): void {
  applyRow(accumulator, row, -1);
}

function applyRow(
  accumulator: UsageCostAccumulator,
  row: UsageCostContribution,
  sign: 1 | -1,
): void {
  accumulator.input += sign * row.tokens.input;
  accumulator.cacheRead += sign * row.tokens.cacheRead;
  accumulator.cacheWrite += sign * row.tokens.cacheWrite;
  accumulator.cacheWrite1h += sign * (row.tokens.cacheWrite1h ?? 0);
  accumulator.output += sign * row.tokens.output;
  accumulator.reasoning += sign * row.tokens.reasoning;
  accumulator.costUsd += sign * row.costUsd;
  if (row.pricedAny) accumulator.pricedCount += sign;
  accumulator.unpricedTokens += sign * row.unpricedTokens;
  accumulator.unknownTokens += sign * row.unknownTokens;
  accumulator.recordedCostUsd += sign * row.recordedCostUsd;
  accumulator.recordedCostTokens += sign * row.recordedCostTokens;
  if (row.upperBound) accumulator.upperBoundCount += sign;
}

/** Fold one accumulator into another. */
export function mergeUsageCost(target: UsageCostAccumulator, source: UsageCostAccumulator): void {
  target.input += source.input;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.cacheWrite1h += source.cacheWrite1h;
  target.output += source.output;
  target.reasoning += source.reasoning;
  target.costUsd += source.costUsd;
  target.pricedCount += source.pricedCount;
  target.unpricedTokens += source.unpricedTokens;
  target.unknownTokens += source.unknownTokens;
  target.recordedCostUsd += source.recordedCostUsd;
  target.recordedCostTokens += source.recordedCostTokens;
  target.upperBoundCount += source.upperBoundCount;
}

/**
 * The recorded total one accumulator describes. `null` cost means no row priced
 * anything, never a measured zero; the flags carry the two directions a price
 * can be wrong in.
 */
export function finalizeUsageCost(accumulator: UsageCostAccumulator): CostedTokens {
  // Both TTLs are cache writes, so one recorded bucket reports their sum; the
  // split only ever reached pricing, where the two rates differ.
  const stack: TokenStack = {
    input: accumulator.input,
    cacheRead: accumulator.cacheRead,
    cacheWrite: accumulator.cacheWrite + accumulator.cacheWrite1h,
    output: accumulator.output,
    reasoning: accumulator.reasoning,
  };
  return {
    ...stack,
    total: sumTokenStack(stack),
    apiEquivalentCostUsd: accumulator.pricedCount > 0 ? accumulator.costUsd : null,
    unpricedTokens: accumulator.unpricedTokens,
    unknownTokens: accumulator.unknownTokens,
    ...recordedCostFields(accumulator.recordedCostUsd, accumulator.recordedCostTokens),
    ...(accumulator.upperBoundCount > 0 ? { upperBound: true as const } : {}),
  };
}

/** Recorded-cost provenance fields; omitted when no fallback contributed. */
export function recordedCostFields(
  costUsd: number,
  tokens: number,
): Partial<Pick<CostedTokens, "recordedCostUsd" | "recordedCostTokens">> {
  return costUsd > 0 ? { recordedCostUsd: costUsd, recordedCostTokens: tokens } : {};
}
