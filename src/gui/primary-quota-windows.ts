/**
 * Server-side primary quota-window classification for the native
 * `session.header` tokens (migration architecture §8, Stage 6).
 *
 * The projection only promotes an **existing** finite allowance percentage row
 * whose provider-owned identity says it is one of the subscription's main usage
 * windows. Display labels, emission position, current utilization and the
 * "most constraining" row never decide membership or track. Spend, balance,
 * credits, model/tool-specific secondary allowances and response-defined
 * dynamic rows stay in the combined preview and full card; a `budget`
 * percentage is promoted only where the rule for that provider names its plan
 * allowance explicitly (Mistral Vibe reports the allowance that way).
 *
 * A rule declares a `rank` per identity — the ring membership key and the
 * fallback order — and never the painted track. Ring *order* is the effective
 * Quota row order: the caller passes every candidate row's display position
 * under the saved `dashboard.rowOrder`, so the rings follow the rows exactly as
 * the card, the combined preview and Settings list them. The card's own set of
 * reported windows decides the tracks: the rings that survive are packed from
 * the outermost track inward, so one or two ring windows always occupy the outer
 * tracks and a missing bucket never leaves a gap. A row the caller gives no
 * display position falls back to its rule rank, which is also the whole order
 * when no row order is saved. Identity follows `rowIdForEntry` exactly:
 * `semantic.metric` first, then an explicit provider `rowKey`, then the
 * aggregate result-type identity. Rules are keyed by provider id so a shared row
 * key cannot leak across providers.
 */
import { PRIMARY_QUOTA_WINDOW_LIMIT, type PrimaryQuotaWindowSlot } from "../contracts/dashboard.js";
import {
  MISTRAL_VIBE_BUDGET_METRIC_NAME,
  MISTRAL_VIBE_BUDGET_ROW_KEY,
} from "../contracts/mistral-vibe-quota.js";
import type {
  AccountingComponent,
  AccountingResultType,
  AccountingWindow,
  QuotaToastEntry,
} from "../lib/entries.js";
import { isPercentEntry } from "../lib/entries.js";

interface RankValue<T> {
  readonly value: T;
  /**
   * Provider preference, lower first: the ring membership key, the shared-rank
   * dedupe key, and the sort key for a row the caller gives no display position.
   */
  readonly rank: number;
  /**
   * A five-hour window. Only Antigravity declares one, because only its card
   * rings everything while the account reports few windows and just these once
   * it reports more.
   */
  readonly fiveHour?: true;
}

interface PrimaryQuotaWindowRule {
  /** Explicit provider row keys (providers with no typed semantic). */
  readonly rowKeys?: readonly RankValue<string>[];
  /** Typed semantic window metrics. */
  readonly windows?: readonly RankValue<AccountingWindow>[];
  /** Typed semantic named metrics that the provider itself marks primary. */
  readonly namedMetrics?: readonly RankValue<string>[];
  /** Typed semantic component metrics that still represent the plan quota. */
  readonly components?: readonly RankValue<AccountingComponent>[];
  /** Providers whose single static percent row has no semantic or rowKey. */
  readonly untypedRank?: number;
  /**
   * Result types this provider's rule may promote. Defaults to
   * `DEFAULT_RULE_RESULT_TYPES`; a rule adds `budget` only when the provider
   * reports its plan allowance as spend against a budget.
   */
  readonly resultTypes?: readonly AccountingResultType[];
  /**
   * How many reported windows this card still rings completely. Above it, only
   * the candidates marked `fiveHour` ring, so a longer window never substitutes
   * for a missing five-hour one. Antigravity is the one provider whose ring
   * membership depends on what the account reports.
   */
  readonly ringAllAtMost?: number;
}

const ANTHROPIC_SUBSCRIPTION_WINDOWS: PrimaryQuotaWindowRule = {
  ...windowRule([
    ["five_hour", 0],
    ["week", 1],
  ]),
  namedMetrics: [{ value: "Fable weekly", rank: 2 }],
};

/**
 * One typed window list generates both identities: the semantic window the
 * provider emits now and the explicit `rowKey` an entry cached before that
 * migration still carries.
 */
function windowRule(
  windows: readonly (readonly [AccountingWindow, number])[],
  extraRowKeys: readonly RankValue<string>[] = [],
): Pick<PrimaryQuotaWindowRule, "rowKeys" | "windows"> {
  return {
    rowKeys: [
      ...windows.map(([value, rank]) => ({ value: `window:${value}`, rank })),
      ...extraRowKeys,
    ],
    windows: windows.map(([value, rank]) => ({ value, rank })),
  };
}

/**
 * Explicit, evidence-backed mapping. Omitted providers intentionally have no
 * defensible primary/auxiliary split in their current source (see the Stage 6
 * report); adding one is a provider-semantics change, not a label heuristic.
 */
const PRIMARY_QUOTA_WINDOW_RULES: Readonly<Record<string, PrimaryQuotaWindowRule>> = {
  // 5h, weekly, and the provider's explicit Fable weekly slot; `window:month`
  // is Usage Credits (`anthropicQuotaEntries` in `src/providers/anthropic.ts`).
  anthropic: ANTHROPIC_SUBSCRIPTION_WINDOWS,
  // Claude Agent emits the same subscription rows from its Claude CLI login.
  "claude-agent": ANTHROPIC_SUBSCRIPTION_WINDOWS,
  // 5h/weekly/monthly ChatGPT windows; Code Review is a special secondary
  // window. `rowKeys` stays for entries cached before typed window semantics.
  openai: {
    ...windowRule([
      ["five_hour", 0],
      ["week", 1],
      ["month", 2],
    ]),
  },
  // GLM five-hour/weekly plan windows; MCP is a tool-specific allowance
  // (`src/providers/glm-coding-plan-provider.ts`).
  zai: {
    ...windowRule([
      ["five_hour", 0],
      ["week", 1],
    ]),
  },
  zhipu: {
    ...windowRule([
      ["five_hour", 0],
      ["week", 1],
    ]),
  },
  // Rolling/weekly/monthly Go plan windows (`src/providers/opencode-go.ts`).
  "opencode-go": {
    ...windowRule([
      ["five_hour", 0],
      ["week", 1],
      ["month", 2],
    ]),
  },
  // The plan entitlement is Copilot's only primary window; the additional-usage
  // row is a budget percent (`src/providers/copilot.ts`).
  copilot: {
    ...windowRule([["month", 0]]),
  },
  // Daily/monthly subscription limits are the provider's two-window family
  // (`src/providers/nanogpt.ts` 70-105).
  nanogpt: {
    windows: [
      { value: "day", rank: 0 },
      { value: "month", rank: 1 },
    ],
  },
  // MiniMax token-plan 5h/weekly windows (`src/providers/minimax-coding-plan.ts`
  // 105-126, 246-260).
  "minimax-coding-plan": {
    windows: [
      { value: "five_hour", rank: 0 },
      { value: "week", rank: 1 },
    ],
  },
  "minimax-china-coding-plan": {
    windows: [
      { value: "five_hour", rank: 0 },
      { value: "week", rank: 1 },
    ],
  },
  // MiMo's plan window is the card's only primary window; its balance rows are
  // quantities, not percentages (`src/providers/mimo.ts` 154-189).
  xiaomi: { windows: [{ value: "month", rank: 0 }] },
  // Kilo Pass credits are a quota percentage with a used/limit/remaining basis,
  // not a balance; the card has one stable primary window
  // (`src/providers/kilo.ts` 52-82).
  kilo: { components: [{ value: "remaining_credits", rank: 0 }] },
  // xAI always emits exactly one provider-supplied period row, so any valid
  // period identity occupies the same single window even when the response-
  // defined period changes (`src/providers/xai.ts`).
  xai: {
    ...windowRule(
      [
        ["day", 0],
        ["week", 0],
        ["month", 0],
      ],
      [{ value: "named:period", rank: 0 }],
    ),
    namedMetrics: [{ value: "period", rank: 0 }],
  },
  // Zen's monthly budget/quota is the subscription's primary window; spend,
  // balance and auto-reload stay supplementary (`src/providers/opencode-zen.ts`).
  opencode: {
    ...windowRule([["month", 0]]),
  },
  // Mistral Vibe's subscription allowance is the card's only plan window and the
  // pay-as-you-go API budget stays supplementary (`src/providers/mistral-vibe.ts`).
  // The platform reports that allowance as spend against a budget, so this rule
  // is the one that admits a `budget` percentage; `rowKeys` keeps entries cached
  // before the typed metric.
  mistral: {
    resultTypes: ["budget"],
    rowKeys: [{ value: MISTRAL_VIBE_BUDGET_ROW_KEY, rank: 0 }],
    namedMetrics: [{ value: MISTRAL_VIBE_BUDGET_METRIC_NAME, rank: 0 }],
  },
  // Antigravity CLI reports only the buckets this account has, each with its own
  // stable bucket id as row key (`antigravityCliRowKey`). Ring membership is the
  // owner's rule: while the card reports three windows or fewer, every reported
  // window rings, so a weekly window fills the track a missing five-hour bucket
  // would leave empty; at four or more only the two five-hour windows ring and a
  // weekly window never substitutes for either. The ranks below are the
  // provider's own row order (model group, then shorter window first) and decide
  // membership; the painted order follows the effective Quota row order, so the
  // three buckets the observed account reports ring Gemini Weekly outside,
  // Claude/GPT 5h in the middle and Claude/GPT Weekly inside. The bucket ids
  // follow the `<model-group>-<window>` pattern the observed ids spell
  // (`gemini-weekly`, `3p-weekly`, `3p-5h`); a Gemini
  // five-hour bucket has never been observed on any account and no public CLI
  // documentation names the `/usage` bucket ids, so that id is inferred and
  // unverified.
  "antigravity-cli": {
    ringAllAtMost: 3,
    rowKeys: [
      { value: "named:gemini-5h", rank: 0, fiveHour: true },
      { value: "named:3p-5h", rank: 1, fiveHour: true },
      { value: "named:gemini-weekly", rank: 2 },
      { value: "named:3p-weekly", rank: 3 },
    ],
  },
  // These provider cards compact their quota entries into one aggregate row.
  // Synthetic returns 5h before weekly; Bailian CLI Coding Plan may return any
  // of 5h/weekly/monthly in that order; Chutes returns one daily-reset window
  // (`src/providers/synthetic.ts` 84-103, `src/providers/alibaba-coding-plan.ts`
  // 116-159, `src/providers/chutes.ts` 43-55).
  //
  // Deliberately omitted untyped providers:
  // - Alibaba Token Plan emits optional 5h/weekly
  //   (`src/providers/alibaba-token-plan.ts` 69-74).
  // - Ollama Cloud emits optional session/weekly/included-credit rows
  //   (`src/providers/ollama-cloud.ts` 35-80).
  // Their shared aggregate row keeps one rowId while the represented window
  // changes with availability, so a reference would be unstable.
  // - Custom `quota-providers` result types are user configuration, not
  //   provider-owned primary/auxiliary evidence.
  synthetic: { untypedRank: 0 },
  chutes: { untypedRank: 0 },
  "alibaba-coding-plan": { untypedRank: 0 },
};

/**
 * Result types a rule promotes unless it declares its own: the two the plan
 * windows of quota- and rate-limit-reporting providers use. A rule adds
 * `budget` only for a provider that reports its plan allowance that way, so a
 * spend-against-budget percentage never rings by default.
 */
const DEFAULT_RULE_RESULT_TYPES: readonly AccountingResultType[] = ["quota", "rate_limit"];

/** Tracks in paint order, so a packed position is never a cast. */
const SLOT_BY_POSITION = [0, 1, 2] as const satisfies readonly PrimaryQuotaWindowSlot[];

interface Candidate {
  /** Position in the caller's entry list, so the caller maps it back to its row. */
  readonly index: number;
  readonly rank: number;
  readonly fiveHour: boolean;
}

type RankMatch = Omit<Candidate, "index">;

function matchRank<T>(
  values: readonly RankValue<T>[] | undefined,
  value: T,
): RankMatch | undefined {
  const match = values?.find((entry) => entry.value === value);
  return match === undefined ? undefined : { rank: match.rank, fiveHour: match.fiveHour === true };
}

/** The rule's rank for one entry, or `undefined` when the entry never rings. */
function candidateFor(rule: PrimaryQuotaWindowRule, entry: QuotaToastEntry): RankMatch | undefined {
  if (!isPercentEntry(entry) || !Number.isFinite(entry.percentRemaining)) return undefined;
  const resultTypes = rule.resultTypes ?? DEFAULT_RULE_RESULT_TYPES;
  if (!resultTypes.includes(entry.accounting.resultType)) return undefined;

  if (entry.semantic) {
    if (entry.semantic.prominence !== "primary") return undefined;
    const metric = entry.semantic.metric;
    if (metric.kind === "window") return matchRank(rule.windows, metric.window);
    if (metric.kind === "named") return matchRank(rule.namedMetrics, metric.name);
    if (metric.kind === "component") return matchRank(rule.components, metric.component);
    return undefined;
  }

  if (entry.rowKey !== undefined) return matchRank(rule.rowKeys, entry.rowKey);
  return rule.untypedRank === undefined ? undefined : { rank: rule.untypedRank, fiveHour: false };
}

/**
 * Packed ring slot per entry, aligned with the caller's list: `undefined` where
 * that entry never rings.
 *
 * `displayPositions` is the effective Quota row order: each entry's row position
 * under the saved `dashboard.rowOrder`, aligned with `entries`. It is the only
 * ring-order input, so the outermost ring is always the first ringing row of the
 * card. An entry with no display position keeps its rule rank as the sort key,
 * which is also the whole order when the caller passes none. Membership still
 * comes from the rule alone. The rings that survive always start at the
 * outermost track (0) and leave none empty between them. One ring per rank, so
 * two identities that share a rank (xAI's response-defined period) ring once and
 * the outermost of them in row order wins. A card is capped at the
 * three-reference limit. Hiding a row is a client display choice: the native
 * preview drops a hidden reference and repacks the tracks it keeps.
 */
export function primaryQuotaWindowSlots(
  providerId: string,
  entries: readonly QuotaToastEntry[],
  displayPositions?: readonly (number | undefined)[],
): (PrimaryQuotaWindowSlot | undefined)[] {
  const slots = entries.map((): PrimaryQuotaWindowSlot | undefined => undefined);
  const rule = PRIMARY_QUOTA_WINDOW_RULES[providerId];
  if (!rule) return slots;

  const candidates: Candidate[] = [];
  for (const [index, entry] of entries.entries()) {
    const candidate = candidateFor(rule, entry);
    if (candidate !== undefined) candidates.push({ index, ...candidate });
  }
  // Above the rule's complete-ring count only the five-hour windows ring, so a
  // longer window never stands in for a missing one.
  const ringing =
    rule.ringAllAtMost !== undefined && candidates.length > rule.ringAllAtMost
      ? candidates.filter((candidate) => candidate.fiveHour)
      : candidates;

  // The row's display position decides the ring order; the rule rank is only the
  // fallback for a row the caller placed nowhere.
  const sortKey = (candidate: Candidate): number =>
    displayPositions?.[candidate.index] ?? candidate.rank;

  const claimed = new Set<number>();
  let position = 0;
  for (const candidate of [...ringing].sort((left, right) => sortKey(left) - sortKey(right))) {
    if (claimed.has(candidate.rank)) continue;
    const slot = SLOT_BY_POSITION[position];
    if (slot === undefined) break;
    claimed.add(candidate.rank);
    slots[candidate.index] = slot;
    position += 1;
    if (position === PRIMARY_QUOTA_WINDOW_LIMIT) break;
  }
  return slots;
}
