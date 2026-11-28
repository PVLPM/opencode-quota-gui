/**
 * Server-side primary quota-window classification for the native
 * `session.header` tokens (migration architecture §8, Stage 6).
 *
 * The projection only promotes an **existing** finite allowance percentage row
 * whose provider-owned identity says it is one of the subscription's main usage
 * windows. Display labels, emission position, current utilization and the
 * "most constraining" row never decide membership or slot. Spend, balance,
 * credits, model/tool-specific secondary allowances and response-defined
 * dynamic rows stay in the combined preview and full card; a `budget`
 * percentage is promoted only where the rule for that provider names its plan
 * allowance explicitly (Mistral Vibe reports the allowance that way).
 *
 * Slots are stable per-card family positions in full-card order (0 outer,
 * 1 middle, 2 inner), not global time-unit ranks; they are assigned from
 * established window semantics, never from utilization. A missing earlier
 * window leaves later windows on their original slot. Identity follows
 * `rowIdForEntry` exactly: `semantic.metric` first, then an explicit provider
 * `rowKey`, then the aggregate result-type identity. Rules are keyed by
 * provider id so a shared row key cannot leak across providers.
 */
import type { PrimaryQuotaWindowSlot } from "../contracts/dashboard.js";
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

interface SlotValue<T> {
  readonly value: T;
  readonly slot: PrimaryQuotaWindowSlot;
}

interface PrimaryQuotaWindowRule {
  /** Explicit provider row keys (providers with no typed semantic). */
  readonly rowKeys?: readonly SlotValue<string>[];
  /** Typed semantic window metrics. */
  readonly windows?: readonly SlotValue<AccountingWindow>[];
  /** Typed semantic named metrics that the provider itself marks primary. */
  readonly namedMetrics?: readonly SlotValue<string>[];
  /** Typed semantic component metrics that still represent the plan quota. */
  readonly components?: readonly SlotValue<AccountingComponent>[];
  /** Providers whose single static percent row has no semantic or rowKey. */
  readonly untypedSlot?: PrimaryQuotaWindowSlot;
  /**
   * Result types this provider's rule may promote. Defaults to
   * `DEFAULT_RULE_RESULT_TYPES`; a rule adds `budget` only when the provider
   * reports its plan allowance as spend against a budget.
   */
  readonly resultTypes?: readonly AccountingResultType[];
}

const ANTHROPIC_SUBSCRIPTION_WINDOWS: PrimaryQuotaWindowRule = {
  ...windowRule([
    ["five_hour", 0],
    ["week", 1],
  ]),
  namedMetrics: [{ value: "Fable weekly", slot: 2 }],
};

/**
 * One typed window list generates both identities: the semantic window the
 * provider emits now and the explicit `rowKey` an entry cached before that
 * migration still carries.
 */
function windowRule(
  windows: readonly (readonly [AccountingWindow, PrimaryQuotaWindowSlot])[],
  extraRowKeys: readonly SlotValue<string>[] = [],
): Pick<PrimaryQuotaWindowRule, "rowKeys" | "windows"> {
  return {
    rowKeys: [
      ...windows.map(([value, slot]) => ({ value: `window:${value}`, slot })),
      ...extraRowKeys,
    ],
    windows: windows.map(([value, slot]) => ({ value, slot })),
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
  // The plan entitlement is Copilot's only primary window, so it occupies the
  // outer slot; the additional-usage row is a budget percent
  // (`src/providers/copilot.ts`).
  copilot: {
    ...windowRule([["month", 0]]),
  },
  // Daily/monthly subscription limits are the provider's two-window family in
  // full-card order (`src/providers/nanogpt.ts` 70-105).
  nanogpt: {
    windows: [
      { value: "day", slot: 0 },
      { value: "month", slot: 1 },
    ],
  },
  // MiniMax token-plan 5h/weekly windows (`src/providers/minimax-coding-plan.ts`
  // 105-126, 246-260).
  "minimax-coding-plan": {
    windows: [
      { value: "five_hour", slot: 0 },
      { value: "week", slot: 1 },
    ],
  },
  "minimax-china-coding-plan": {
    windows: [
      { value: "five_hour", slot: 0 },
      { value: "week", slot: 1 },
    ],
  },
  // MiMo's plan window is the card's only primary window, so it occupies the
  // outer slot; its balance rows are quantities, not percentages
  // (`src/providers/mimo.ts` 154-189).
  xiaomi: { windows: [{ value: "month", slot: 0 }] },
  // Kilo Pass credits are a quota percentage with a used/limit/remaining basis,
  // not a balance; the card has one stable primary slot (`src/providers/kilo.ts`
  // 52-82).
  kilo: { components: [{ value: "remaining_credits", slot: 0 }] },
  // xAI always emits exactly one provider-supplied period row, so any valid
  // period identity occupies the same outer slot even when the response-defined
  // period changes (`src/providers/xai.ts`).
  xai: {
    ...windowRule(
      [
        ["day", 0],
        ["week", 0],
        ["month", 0],
      ],
      [{ value: "named:period", slot: 0 }],
    ),
    namedMetrics: [{ value: "period", slot: 0 }],
  },
  // Zen's monthly budget/quota is the subscription's primary window; spend,
  // balance and auto-reload stay supplementary (`src/providers/opencode-zen.ts`).
  opencode: {
    ...windowRule([["month", 0]]),
  },
  // Mistral Vibe's subscription allowance is the card's only plan window and the
  // pay-as-you-go API budget stays supplementary, so the allowance occupies the
  // outer slot (`src/providers/mistral-vibe.ts`). The platform reports that
  // allowance as spend against a budget, so this rule is the one that admits a
  // `budget` percentage; `rowKeys` keeps entries cached before the typed metric.
  mistral: {
    resultTypes: ["budget"],
    rowKeys: [{ value: MISTRAL_VIBE_BUDGET_ROW_KEY, slot: 0 }],
    namedMetrics: [{ value: MISTRAL_VIBE_BUDGET_METRIC_NAME, slot: 0 }],
  },
  // Antigravity CLI reports only the buckets this account has, each with its own
  // stable bucket id as row key (`antigravityCliRowKey`). The Slot shows at most
  // two rings for this card: the Gemini models' five-hour window on the outer
  // track and the Claude/GPT models' five-hour window on the inner one. The
  // weekly windows stay supplementary — they remain card and preview rows and
  // never ring, so a missing five-hour bucket leaves its track empty instead of
  // letting a weekly window take it. The bucket ids follow the
  // `<model-group>-<window>` pattern the observed ids spell (`gemini-weekly`,
  // `3p-weekly`, `3p-5h`); a Gemini five-hour bucket has never been observed on
  // any account and no public CLI documentation names the `/usage` bucket ids,
  // so that id is inferred and unverified.
  "antigravity-cli": {
    rowKeys: [
      { value: "named:gemini-5h", slot: 0 },
      { value: "named:3p-5h", slot: 1 },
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
  synthetic: { untypedSlot: 0 },
  chutes: { untypedSlot: 0 },
  "alibaba-coding-plan": { untypedSlot: 0 },
};

function slotFor<T>(
  values: readonly SlotValue<T>[] | undefined,
  value: T,
): PrimaryQuotaWindowSlot | undefined {
  return values?.find((entry) => entry.value === value)?.slot;
}

/**
 * Result types a rule promotes unless it declares its own: the two the plan
 * windows of quota- and rate-limit-reporting providers use. A rule adds
 * `budget` only for a provider that reports its plan allowance that way, so a
 * spend-against-budget percentage never rings by default.
 */
const DEFAULT_RULE_RESULT_TYPES: readonly AccountingResultType[] = ["quota", "rate_limit"];

/**
 * Stable slot for an eligible primary window, or `undefined` when the entry is
 * not classified. Callers must still apply row-id deduplication and the
 * three-reference limit.
 */
export function primaryQuotaWindowSlot(
  providerId: string,
  entry: QuotaToastEntry,
): PrimaryQuotaWindowSlot | undefined {
  const rule = PRIMARY_QUOTA_WINDOW_RULES[providerId];
  if (!rule) return undefined;
  if (!isPercentEntry(entry) || !Number.isFinite(entry.percentRemaining)) return undefined;
  const resultTypes = rule.resultTypes ?? DEFAULT_RULE_RESULT_TYPES;
  if (!resultTypes.includes(entry.accounting.resultType)) return undefined;

  if (entry.semantic) {
    if (entry.semantic.prominence !== "primary") return undefined;
    const metric = entry.semantic.metric;
    if (metric.kind === "window") return slotFor(rule.windows, metric.window);
    if (metric.kind === "named") return slotFor(rule.namedMetrics, metric.name);
    if (metric.kind === "component") return slotFor(rule.components, metric.component);
    return undefined;
  }

  if (entry.rowKey !== undefined) {
    return slotFor(rule.rowKeys, entry.rowKey);
  }
  return rule.untypedSlot;
}
