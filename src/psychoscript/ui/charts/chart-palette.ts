/**
 * Every chart ink in the window, resolved from one theme.
 *
 * v1.4.0 held its inks in a stylesheet and let CSS resolve them per element
 * (`74e8fcfd:src/ui/styles.css:17-71`, the variable block; `:77-86`, its one
 * `prefers-color-scheme: dark` block, which restates the same five token hexes and
 * therefore adds no light variant). A plugin has no stylesheet, so a figure is
 * serialized once with its colours written into the markup — and the colours
 * arrive as `#RRGGBBAA` strings from `Theme.Resolve` (`opencode.d.ts:10163`). This
 * module is the one place that answers "which ink is `--qg-chart-context` for the
 * theme in force", so two charts cannot resolve the same variable two ways and a
 * test can read every answer back.
 *
 * Each field resolves one of two ways, and 1.4.0's own declaration decides which:
 *
 * - A **theme or chrome colour** — a text rank, a border, a surface, a status
 *   scale — was the app's ink in 1.4.0, so it becomes the host token of that rank
 *   and the window's theme decides its value. The ranks follow what this window
 *   already draws: `--qg-text-muted` is `text-weak`
 *   (`./models-ranking-chart.ts:491`), `--qg-text-secondary` is `text-base`
 *   (`./chart-frame.ts:128-133`), and `--qg-text` is `text-strong`, the rank those
 *   two sit under.
 * - A **data ink** — a token category, a rank, the cost amber — was a literal
 *   plugin-owned hex in 1.4.0 (`:46-70`), and it stays that exact hex. Those hexes
 *   are what a reader of the dashboard learned: the cache-read blue is the same
 *   blue in the legend, in the stack and in the session plot, and no theme token
 *   carries them.
 *
 * Neither is a new colour. The one mixed ink is 1.4.0's own formula
 * (`color-mix(in srgb, var(--qg-bg) 62%, var(--qg-frame))`, `:3917`), applied to
 * the two tokens those variables resolve to.
 *
 * | field | 1.4.0 | resolves to |
 * |---|---|---|
 * | `usageStep.stage` | `--qg-usage-stage`, mixed at `:3917` | `bg-base` 62% + `surface-1` |
 * | `usageStep.grid` | `--qg-border` `:21`, drawn at `:4044-4046` | `border-base` (`opencode.d.ts:35`) |
 * | `usageStep.axisText` | `--qg-text-muted` `:25`, drawn at `:1289` | `text-weak` (`opencode.d.ts:22`) |
 * | `usageStep.line` | `--qg-chart-context` `:55`, drawn at `:4058` | `#51a2ff` |
 * | `usageStep.projection` | `--qg-warning` `:31` = `var(--icon-warning-base)`, drawn at `:4100` | `status-warning` (`opencode.d.ts:42`) |
 * | `usageStep.boundary` | `--qg-text-secondary` `:24`, drawn at `:4078` | `text-base` (`opencode.d.ts:21`) |
 * | `usageStep.reset` | `--qg-success` `:34` = `var(--icon-success-base)`, drawn at `:4088` | `status-success` (`opencode.d.ts:41`) |
 * | `usageStep.inspected` | `--qg-text` `:23`, drawn at `:4108` | `text-strong` (`opencode.d.ts:20`) |
 * | `usageStacked.categories` | `--qg-token-cache-read` … `--qg-token-cache-write` `:46-50` | the same five hexes |
 * | `usageStacked.rate` | `--qg-chart-rate` `:54`, drawn at `:1376`, `:1384`, `:1410` | `#ffb900` |
 * | `usageStacked.grid` | `--border-weaker-base`, drawn at `:1276` | `border-weak` (`opencode.d.ts:36`) |
 * | `usageStacked.axisText` | `--qg-text-muted` `:25`, drawn at `:1289`, `:1474` | `text-weak` |
 * | `models.ranks` | `--qg-rank-1` … `--qg-rank-5` `:65-69` | the same five hexes |
 * | `models.other` | `--qg-rank-other` `:70` = `var(--qg-text-muted)` | `text-weak` |
 * | `models.cost` | `--qg-chart-cost-strong` `:61`, drawn at `:1395`, `:1485` | `#ffb900` |
 * | `models.costQuiet` | `--qg-chart-cost` `:60`, drawn at `:1995`, `:2000` | `#b9b9b9` |
 * | `models.grid` | `--border-weaker-base`, drawn at `:1276` | `border-weak` |
 * | `models.axisText` | `--qg-text-muted` `:25`, drawn at `:1289` | `text-weak` |
 * | `models.highlight` | `--qg-text` `:23`, drawn at `:1365` | `text-strong` |
 * | `session.context` | `--qg-chart-context` `:55`, drawn at `:1511`, `:1531`, `:1557` | `#51a2ff` |
 * | `session.own` | `--qg-chart-own` `:56` = `var(--qg-token-reasoning)`, drawn at `:1517`, `:1539`, `:1561` | `#00d5be` |
 * | `session.tree` | `--qg-chart-total` `:57`, drawn at `:1524`, `:1549`, `:1565` | `#ff8904` |
 * | `session.rate` | `--qg-chart-rate` `:54`, drawn at `:1376` | `#ffb900` |
 * | `session.grid` | `--border-weaker-base`, drawn at `:1506-1507` | `border-weak` |
 * | `session.axisText` | `--qg-text-muted` `:25`, drawn at `:1289` | `text-weak` |
 * | `session.markerText` | `--qg-text-secondary` `:24`, drawn at `:1427`, `:1433`, `:1440` | `text-base` |
 * | `session.surface` | `--qg-surface-raised` `:20`, drawn at `:1421`, `:1432` | `surface-3` (`opencode.d.ts:14`) |
 *
 * The surface ranks are 1.4.0's own four-step scale — `#0a0a0a` < `#161616` <
 * `#232323` < `#292929` (`:17-20`) — read onto the host's raised ladder. The panel
 * 1.4.0 painted `--qg-frame` is this window's `surface-1` (`./chart-frame.ts:80`),
 * which fixes the step: `--qg-surface` is the next one up and `--qg-surface-raised`
 * — the paper behind the session's hollow square and its active rate point — two
 * up. The stage keeps 1.4.0's relation rather than its absolute value: it is the
 * frame's own paper pulled three fifths of the way back to the page, so it stays
 * the quieter surface inside its panel at any theme.
 *
 * Nothing here is resolved on demand. One snapshot is built, and every palette in
 * it comes from that one pass: a token is asked once, so two charts can never
 * disagree about `--qg-text-muted`, and `chartPaletteDigest` is a stable, short
 * name for the whole answer. `createChartPalette` owns the snapshot's lifetime —
 * one `Theme.Changed` subscriber (`opencode.d.ts:10167`) that rebuilds it once per
 * change and then asks for the frame that draws it.
 */
import type { TokenStack } from "../../../contracts/dashboard.js";
import type { ModelUsageChartPalette } from "./models-ranking-chart.js";
import type { SessionChartPalette } from "./session-chart.js";
import type { UsageStackedChartPalette } from "./usage-stacked-chart.js";
import type { UsageStepChartPalette } from "./usage-step-chart.js";

/**
 * Resolves one semantic token for the theme in force, as `#RRGGBBAA`
 * (`Theme.Resolve`, `opencode.d.ts:10163`).
 *
 * It is a function rather than the service so a test can answer it directly, and
 * so this module never reaches a host service on its own.
 */
export type ChartInkResolver = (token: SemanticToken) => string;

/** Every palette the window's charts draw with, resolved together. */
export interface ChartPalettes {
  /** The Usage tab's per-window step chart (`./usage-step-chart.ts:92-109`). */
  readonly usageStep: UsageStepChartPalette;
  /** The Analytics range chart, and a project's composition (`./usage-stacked-chart.ts:106-121`). */
  readonly usageStacked: UsageStackedChartPalette;
  /** The Models ranking and its detail (`./models-ranking-chart.ts:133-159`). */
  readonly models: ModelUsageChartPalette;
  /** One session's steps (`./session-chart.ts:131-152`). */
  readonly session: SessionChartPalette;
}

/**
 * The five token categories' own inks, in 1.4.0's own hexes
 * (`74e8fcfd:src/ui/styles.css:46-50`).
 *
 * They are data inks, not theme inks: v1.4.0 wrote them as literals in the
 * plugin's variable block, and its `prefers-color-scheme: dark` block restated the
 * same five (`:80-84`), so there is no light variant to choose between. The
 * category each hex belongs to is what `TokenStack` keys
 * (`src/contracts/dashboard.ts:180-186`), which is also the order the stack and
 * its legend draw them in (`TOKEN_CATEGORIES`, `74e8fcfd:src/ui/format.ts:23-29`).
 */
const TOKEN_INK: Readonly<Record<keyof TokenStack, string>> = Object.freeze({
  cacheRead: "#51a2ff",
  input: "#a684ff",
  reasoning: "#00d5be",
  output: "#9ae600",
  cacheWrite: "#00d3f2",
});

/** The order a stack and a legend walk the categories in, coarsest first. */
const CATEGORY_ORDER: readonly (keyof TokenStack)[] = Object.freeze([
  "cacheRead",
  "input",
  "reasoning",
  "output",
  "cacheWrite",
]);

/**
 * The five rank inks, in rank order.
 *
 * v1.4.0 chained the first four to the token categories
 * (`--qg-rank-1: var(--qg-token-cache-read)` and its siblings, `:65-68`) and gave
 * the fifth an independent green (`:69`), so the ranking's hues are the stack's
 * hues and one more.
 */
const RANK_INK: readonly string[] = Object.freeze([
  TOKEN_INK.cacheRead,
  TOKEN_INK.input,
  TOKEN_INK.reasoning,
  TOKEN_INK.output,
  "#00bc7d",
]);

/** `--qg-chart-rate` `:54`: the cache-hit line, its points and the rate axis' ink. */
const RATE_INK = "#ffb900";
/** `--qg-chart-context` `:55`: the context series, and the step plot's line. */
const CONTEXT_INK = "#51a2ff";
/** `--qg-chart-total` `:57`: the tree cumulative, in 1.4.0's fixed orange. */
const TOTAL_INK = "#ff8904";
/** `--qg-chart-cost` `:60`: the cost line while a legend entry is emphasised. */
const COST_QUIET_INK = "#b9b9b9";

/**
 * `--qg-usage-stage`'s own share of the page (`:3917`): the plot is the frame's
 * paper three fifths of the way back toward `--qg-bg`.
 */
const STAGE_PAGE_SHARE = 0.62;

/**
 * A hex colour's channels, or nothing when the answer is not a hex colour.
 *
 * `Theme.Resolve` answers `#RRGGBBAA` (`opencode.d.ts:10163`); `#RRGGBB` is the
 * other spelling a `HexColor` may take (`opencode.d.ts:343`), so both are read.
 */
function hexChannels(value: string): [number, number, number, number] | undefined {
  if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/iu.test(value)) return undefined;
  const hex = value.slice(1);
  const channels: [number, number, number, number] = [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16),
    hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) : 255,
  ];
  return channels;
}

/**
 * `color-mix(in srgb, under STAGE_PAGE_SHARE, over)`, for the two resolved inks.
 *
 * The mix is 1.4.0's formula (`:3917`) applied to the tokens its two variables
 * became, so it invents no colour: every channel is a weighted average of two
 * answers the theme gave, alpha included, so the result is opaque only when both
 * answers were opaque. An answer that is not a hex colour leaves `under` — one of
 * the two inks rather than a third one — because the host contract says `Resolve`
 * answers a hex and a host that breaks it still leaves a readable plot.
 */
function mixStage(under: string, over: string): string {
  const below = hexChannels(under);
  const above = hexChannels(over);
  if (below === undefined || above === undefined) return under;
  const share = STAGE_PAGE_SHARE;
  const channel = (index: number): string => {
    const value = (below[index] ?? 0) * share + (above[index] ?? 0) * (1 - share);
    return Math.round(value).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(1)}${channel(2)}${channel(3)}`;
}

/**
 * Every chart palette, from one pass over the theme.
 *
 * Each token is resolved once, however many palettes draw with it, which is what
 * makes "one snapshot" true of the values and not only of the object: a theme that
 * answered differently on a second call would otherwise put two ink scales in one
 * figure.
 */
export function buildChartPalette(resolve: ChartInkResolver): ChartPalettes {
  const page = resolve("bg-base");
  const panel = resolve("surface-1");
  const raised = resolve("surface-3");
  const textStrong = resolve("text-strong");
  const textBase = resolve("text-base");
  const textWeak = resolve("text-weak");
  const borderBase = resolve("border-base");
  const borderWeak = resolve("border-weak");
  const statusSuccess = resolve("status-success");
  const statusWarning = resolve("status-warning");

  const usageStep: UsageStepChartPalette = Object.freeze({
    // `--qg-usage-stage` (`:3917`): the page mixed with the panel's own paper.
    stage: mixStage(page, panel),
    // `--qg-border` (`:21`), the step plot's percent grid (`:4044-4046`).
    grid: borderBase,
    // `--qg-text-muted` (`:25`), its percent and time figures (`:1289`).
    axisText: textWeak,
    // `--qg-chart-context` (`:55`), its line and marks (`:4058`, `:4069`).
    line: CONTEXT_INK,
    // `--qg-warning` (`:31`), the dashed runway projection (`:4100`).
    projection: statusWarning,
    // `--qg-text-secondary` (`:24`), a break that is not a reset (`:4078`).
    boundary: textBase,
    // `--qg-success` (`:34`), a boundary the provider proved to be a reset (`:4088`).
    reset: statusSuccess,
    // `--qg-text` (`:23`), the inspected point (`:4108`).
    inspected: textStrong,
  });

  const usageStacked: UsageStackedChartPalette = Object.freeze({
    // The five token categories (`:46-50`), bottom to top.
    categories: Object.freeze({
      cacheRead: TOKEN_INK.cacheRead,
      input: TOKEN_INK.input,
      reasoning: TOKEN_INK.reasoning,
      output: TOKEN_INK.output,
      cacheWrite: TOKEN_INK.cacheWrite,
    }),
    // `--qg-chart-rate` (`:54`), the cache-hit line, its point and the rate axis (`:1376`, `:1384`, `:1410`).
    rate: RATE_INK,
    // `--border-weaker-base`, the plot's grid lines and tick marks (`:1276`).
    grid: borderWeak,
    // `--qg-text-muted` (`:25`), every axis figure and both axis titles (`:1289`, `:1474`).
    axisText: textWeak,
  });

  const models: ModelUsageChartPalette = Object.freeze({
    // `--qg-rank-1` … `--qg-rank-5` (`:65-69`).
    ranks: RANK_INK,
    // `--qg-rank-other` (`:70`): the aggregate has no identity, so no hue.
    other: textWeak,
    // `--qg-chart-cost-strong` (`:61`), the cost line and its axis figures (`:1395`, `:1485`).
    cost: RATE_INK,
    // `--qg-chart-cost` (`:60`), the same line while a legend entry is emphasised (`:1995`, `:2000`).
    costQuiet: COST_QUIET_INK,
    // `--border-weaker-base`, the grid lines and the cost axis' tick marks (`:1276`).
    grid: borderWeak,
    // `--qg-text-muted` (`:25`), every axis figure and both axis titles (`:1289`).
    axisText: textWeak,
    // `--qg-text` (`:23`), the stroke a selected child slice takes (`:1365`).
    highlight: textStrong,
  });

  const session: SessionChartPalette = Object.freeze({
    // `--qg-chart-context` (`:55`), the context area, its line and its points (`:1511`, `:1531`, `:1557`).
    context: CONTEXT_INK,
    // `--qg-chart-own` (`:56`), the own cumulative (`:1517`, `:1539`, `:1561`).
    own: TOKEN_INK.reasoning,
    // `--qg-chart-total` (`:57`), the tree cumulative (`:1524`, `:1549`, `:1565`).
    tree: TOTAL_INK,
    // `--qg-chart-rate` (`:54`), the cache-rate line and its points (`:1376`).
    rate: RATE_INK,
    // `--border-weaker-base`, the grid lines and the right axis' tick marks (`:1506-1507`).
    grid: borderWeak,
    // `--qg-text-muted` (`:25`), the right axis' figures and both other titles (`:1289`).
    axisText: textWeak,
    // `--qg-text-secondary` (`:24`), the transition diamonds and the prompt squares (`:1427`, `:1433`, `:1440`).
    markerText: textBase,
    // `--qg-surface-raised` (`:20`), the paper an effort change's hollow square is cut from (`:1432`).
    surface: raised,
  });

  return Object.freeze({ usageStep, usageStacked, models, session });
}

/**
 * A short, stable name for a snapshot: 32 bits of FNV-1a over every field, in a
 * fixed order.
 *
 * It is what a chart view folds into its own key, so the image it decoded is the
 * image for these inks: two themes that resolve the same colours keep every
 * figure they have, and one change rebuilds all of them. FNV-1a is not a
 * cryptographic hash and does not need to be — the snapshot is a handful of
 * strings this window itself assembled, and a collision only costs a stale figure
 * on a theme a reader cannot tell apart.
 */
export function chartPaletteDigest(palette: ChartPalettes): string {
  const fields: string[] = [
    palette.usageStep.stage,
    palette.usageStep.grid,
    palette.usageStep.axisText,
    palette.usageStep.line,
    palette.usageStep.projection,
    palette.usageStep.boundary,
    palette.usageStep.reset,
    palette.usageStep.inspected,
  ];
  for (const key of CATEGORY_ORDER) fields.push(palette.usageStacked.categories[key]);
  fields.push(palette.usageStacked.rate, palette.usageStacked.grid, palette.usageStacked.axisText);
  fields.push(...palette.models.ranks);
  fields.push(
    palette.models.other,
    palette.models.cost,
    palette.models.costQuiet,
    palette.models.grid,
    palette.models.axisText,
    palette.models.highlight,
  );
  fields.push(
    palette.session.context,
    palette.session.own,
    palette.session.tree,
    palette.session.rate,
    palette.session.grid,
    palette.session.axisText,
    palette.session.markerText,
    palette.session.surface,
  );
  return digestOf(fields.join("|"));
}

/** 32 bits of FNV-1a over UTF-16 code units, as eight lower-case hex digits. */
function digestOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    // The FNV prime, 16777619, with the multiply kept exact in 32 bits.
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * The theme's chart inks, kept current for as long as the window is.
 *
 * One `Theme.Changed` subscriber (`opencode.d.ts:10167`) rebuilds the snapshot once
 * per change and then asks for the frame that draws it; `dispose` releases it, so a
 * window that is going away leaves nothing connected. A rebuild that fails keeps
 * the snapshot it had — the last inks a reader saw, never a half-resolved one — and
 * still asks for the frame, because the theme did change and something that reads
 * `view.dark` may need to draw again.
 *
 * A *first* build that fails is the other case, and it has no snapshot to keep:
 * `createChartPalette` then answers nothing, and answers it before it connects, so
 * the window draws no chart at all — never a figure in inks no theme chose — and
 * leaves no subscriber for a window that would have to release it.
 */
export interface ChartPaletteService {
  /** The chart inks of the theme in force. */
  current(): ChartPalettes;
  /** That snapshot's digest: the `version` a chart view's key carries. */
  digest(): string;
  /** Stops following the theme. */
  dispose(): void;
}

export interface ChartPaletteOptions {
  /** The host's theme: the one service every ink here is resolved through. */
  readonly theme: ThemeService;
  /** Asks the window to draw again, after the snapshot moved. */
  readonly fire: () => void;
}

export function createChartPalette(options: ChartPaletteOptions): ChartPaletteService | undefined {
  const resolve: ChartInkResolver = (token) => options.theme.Resolve(token);
  let palette: ChartPalettes;
  let digest: string;
  try {
    palette = buildChartPalette(resolve);
    digest = chartPaletteDigest(palette);
  } catch {
    // A theme that throws at setup is the same answer as no theme at all: no
    // snapshot, no stand-in inks, and nothing connected, so the caller draws no
    // chart rather than one in colours no host chose.
    return undefined;
  }
  let connection: Connection | undefined;
  try {
    connection = options.theme.Changed.Connect(() => {
      try {
        palette = buildChartPalette(resolve);
        digest = chartPaletteDigest(palette);
      } catch {
        // The snapshot the window drew last frame stays the one it draws this
        // frame: a theme that cannot answer is the host's failure, not a reason
        // to empty every figure.
      }
      options.fire();
    });
  } catch {
    // A host that withdraws the signal leaves the inks where they were: a window
    // that cannot be told about a theme change still draws, it just keeps the
    // inks it resolved at setup.
    connection = undefined;
  }
  return {
    current: () => palette,
    digest: () => digest,
    dispose() {
      connection?.Disconnect();
      connection = undefined;
    },
  };
}
