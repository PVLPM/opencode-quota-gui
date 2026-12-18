/**
 * The Usage tab's account cards, in the window's own nodes.
 *
 * v1.4.0 drew one compact card per account (`74e8fcfd:src/ui/components/usage-account.tsx`):
 * the Quota card's identity header, the provenance lines that say which
 * recorders contributed, one step chart per quota window with that window's
 * latest balance and its own recorded totals, the card's model breakdown, and —
 * once, below every card — the legend that explains the plots
 * (`74e8fcfd:src/ui/views/usage.tsx:78-125`). A harness whose activity no card of
 * its billing provider covers keeps its own section, so recorded history is
 * never dropped (`74e8fcfd:src/ui/components/usage-imported.tsx:11-32`).
 *
 * The chart is the host's own surface (`./charts/usage-step-chart-view.ts`): a
 * figure decoded once per payload, a crosshair drawn over it, and the step the
 * pointer or the keyboard inspects. Its lifetime is the placement's — the
 * window's row on the account's card — because a figure holds an image until it
 * is released (`./charts/chart-host.ts`). The host asks for the keys this frame
 * draws and the caller sweeps at the end of that frame.
 *
 * Every number and sentence is the v1.4.0 formatter's, taken from
 * `../../ui/usage-model-no-intl.js`, which the window may import because it
 * reads no locale. Nothing here invents a state: an absent enrichment read is
 * the absence it was, and a card whose numbers are the last known ones says so
 * in the same sentence v1.4.0 used.
 */
import type { CostedTokens, ProviderCard, UtcOffsetSpan } from "../../contracts/dashboard.js";
import type {
  UsageAccount,
  UsageAccountActivityRecorded,
  UsageActivitySnapshot,
  UsageActivitySource,
  UsageActivityWindowTotals,
  UsageImportedActivity,
  UsageSnapshot,
  UsageWindowSeries,
} from "../../contracts/usage.js";
import { USAGE_HARNESS_QUOTA_PROVIDER } from "../../contracts/usage.js";
import { offsetFromSpansBeyond } from "../../shared/date-format.js";
import { formatExactCount } from "../../shared/number-format.js";
import { formatModelIdentity, formatPercent, formatTokenCount } from "../../ui/format-no-intl.js";
import { costValueTitle, formatCostText } from "../../ui/model-analytics.js";
import { resolveProviderPresentation } from "../../ui/provider-catalog.js";
import {
  accountLabelDisambiguates,
  type DisplayPreferences,
  inlineAccountLabel,
  quotaSeverity,
} from "../../ui/quota-semantics.js";
import {
  activityTokenTotal,
  displayPercent,
  effortLabel,
  harnessLabel,
  percentModeLabel,
  USAGE_MONITORED_LEGEND_TEXT,
  type UsageActivityCardState,
  usageActivityCardState,
  usageActivityStateText,
  type WindowRecordedTotals,
  windowHeaderStats,
} from "../../ui/usage-model-no-intl.js";
import {
  type UsageRunwayHint,
  usageRunwayIndex,
  usageRunwayKey,
  usageRunwayProjection,
} from "../../ui/usage-runway.js";
import { usageWindowKind } from "../../ui/usage-window-kind.js";
import { createUsageStepChartView } from "./charts/usage-step-chart-view.js";
import { HINT, NOTE, PRESSABLE, SUBTITLE, severityColor, TITLE, VALUE_LINE } from "./design.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/** One account card: 1.4.0's `.qg-card` (border, radius, raised paper). */
const CARD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  pad: 8,
  radius: 6,
  fill: "surface-1",
  border: "border-weak",
});
/** The identity line: mark, provider name, then the plan and account behind it. */
const IDENTITY: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, align: "center", minW: 0 });
/** One quota window: its header, then its plot. */
const WINDOW: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 4 });
/** A window's header line: the name and its tag, then the figures. */
const WINDOW_HEAD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  wrap: true,
});
/** The figures 1.4.0 kept on the header's right, one atom per number. */
const WINDOW_STATS: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 0, align: "center", wrap: true });
/** The card's windows, stacked full width. */
const WINDOWS: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 10 });
/** One breakdown row: model, then its tokens, cost and steps. */
const BREAKDOWN_ROW: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  pad: 2,
  minH: 22,
});
/** The legend under the cards: one quiet paragraph per sentence. */
const LEGEND: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 2 });
/** The 1.4.0 inline spinner's own 10 px box (`74e8fcfd:src/ui/components/busy.tsx:101-111`). */
const BUSY: UiBoxProps = Object.freeze<UiBoxProps>({ w: 10, h: 10, shrink: true });

/** 1.4.0's provider mark on a card (`74e8fcfd:src/ui/components/provider-logo.tsx`). */
const CARD_MARK: UiIconProps = Object.freeze<UiIconProps>({ size: 16, color: "icon-base" });

/** A breakdown row's name: the label's ink, and the room the figures do not need. */
const LABEL_GROW: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  color: "text-base",
  truncate: true,
  grow: 1,
});

export interface UsageCardsInput {
  readonly surface: Surface;
  readonly view: View;
  /** The tab's own history answer, over the range the route names. */
  readonly snapshot: UsageSnapshot;
  /** The recorded activity for the same range, or nothing while it is not here. */
  readonly activity: UsageActivitySnapshot | undefined;
  /** The enrichment read failed, so its absence is a state and not a frame. */
  readonly activityFailed: boolean;
  /** A newer history read is on its way over this answer. */
  readonly usageRefreshing: boolean;
  /** A newer enrichment read is on its way, or the answer is the retained one. */
  readonly activityRefreshing: boolean;
  readonly preferences: DisplayPreferences;
  /** The already-loaded quota cards, whose rows carry the charts' runway hints. */
  readonly cards: readonly ProviderCard[] | undefined;
  /** A stale quota payload suppresses that runway, exactly as the cards do. */
  readonly cardsStale: boolean;
  /**
   * The quota answer's own offset table: the same server zone, across the resets
   * its rows carry. A projection past the usage table's two-day margin is dated
   * by this one (`../../shared/date-format.ts`, `offsetFromSpansBeyond`).
   */
  readonly quotaUtcOffsets: readonly UtcOffsetSpan[] | undefined;
}

/** The 1.4.0 inline spinner: the accessible name is the whole of it. */
function busyMark(label: string, key: string): UiNode {
  return ui.loader({ ...BUSY, key, role: "status", label, help: label });
}

/** One recorded-activity source's display name (`74e8fcfd:src/ui/components/usage-account.tsx:25-28`). */
function activitySourceLabel(source: UsageActivitySource): string {
  return source === "opencode" ? "OpenCode" : harnessLabel(source);
}

/**
 * The muted provenance lines under the header: which recorders contributed to
 * this card's merged total, and which harness's history could not be read
 * (`74e8fcfd:src/ui/components/usage-account.tsx:30-48`).
 */
function usageSourceNotes(activity: UsageAccountActivityRecorded): string[] {
  const notes: string[] = [];
  if (activity.sources.some((source) => source !== "opencode")) {
    const names = activity.sources.map(activitySourceLabel);
    const last = names[names.length - 1] as string;
    const list = names.length === 1 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
    notes.push(`Includes ${list} history`);
  }
  for (const harness of activity.unavailableHarnesses ?? []) {
    notes.push(`${harnessLabel(harness)} history could not be read`);
  }
  return notes;
}

/** The sections the view must still render: no card of their quota provider exists. */
function standaloneImportedActivity(
  sections: readonly UsageImportedActivity[],
  accounts: readonly UsageAccount[],
): UsageImportedActivity[] {
  const providers = new Set(accounts.map((account) => account.providerId));
  return sections.filter(
    (section) => !providers.has(USAGE_HARNESS_QUOTA_PROVIDER[section.harness]),
  );
}

/** `1234 tokens`, exactly as `CostValue`'s neighbours printed the count. */
function tokensText(total: number): string {
  return `${formatTokenCount(total)} tokens`;
}

/** One recorded model row's figures, in the card's own order. */
function breakdownRow(
  model: { readonly modelId: string; readonly tokens: CostedTokens; readonly stepCount: number },
  key: string,
  label: string | undefined,
): UiNode {
  return ui.row(BREAKDOWN_ROW, { key }, [
    ui.text(model.modelId, LABEL_GROW, { key: "model" }),
    ui.text(tokensText(model.tokens.total), HINT, {
      key: "tokens",
      // The exact figure stays in the hover, as 1.4.0's `title` carried it.
      help: formatExactCount(model.tokens.total),
    }),
    ui.text(formatCostText(model.tokens), HINT, {
      key: "cost",
      help: costValueTitle(model.tokens, label),
    }),
    ui.text(`${formatExactCount(model.stepCount)} steps`, HINT, { key: "steps" }),
  ]);
}

/**
 * One meta line's atoms, so the `partial` tag can carry its own explanation
 * where v1.4.0 put it in a nested `title` (`74e8fcfd:src/ui/components/usage-account.tsx:211-221`,
 * `74e8fcfd:src/ui/components/usage-imported.tsx:65-72`).
 */
interface MetaAtom {
  readonly text: string;
  readonly help?: string;
}

/** The atoms of one `steps · tokens · cost · partial` line, as its plain text too. */
function metaLine(atoms: readonly MetaAtom[]): { plain: string; nodes: UiNode[] } {
  return {
    plain: atoms.map((atom) => atom.text).join(" · "),
    nodes: atoms.map((atom, index) =>
      ui.text(index === 0 ? atom.text : ` · ${atom.text}`, HINT, {
        key: `meta-${index}`,
        ...(atom.help === undefined ? {} : { help: atom.help }),
      }),
    ),
  };
}

/**
 * The card's model breakdown, drawn where 1.4.0's `<details>` stood.
 *
 * The host has no disclosure element, so the summary is the pressable row the
 * Quota cards already use for their own details (`./panel.ts`), and the open
 * state is the surface's (`./state.ts`); its default is closed, as
 * `<details>`'s was.
 */
function breakdownNode(
  surface: Surface,
  view: View,
  accountKey: string,
  activity: UsageAccountActivityRecorded,
): UiNode {
  const key = `usage-breakdown|${accountKey}`;
  const open = surface.state.expanded[key] === true;
  const tokens = activityTokenTotal(activity.tokens, activity.unidentifiedTokens);
  const meta = metaLine([
    { text: `${formatExactCount(activity.stepCount)} steps` },
    { text: tokensText(tokens) },
    {
      text: `${formatCostText(activity.tokens)} API-equivalent`,
      help: costValueTitle(activity.tokens),
    },
    ...(activity.incomplete
      ? [
          {
            text: "partial",
            help: "Some tokens are unpriced or have no model identity",
          },
        ]
      : []),
  ]);
  const models = activity.models ?? [];
  const rows: UiNode[] =
    models.length === 0
      ? [ui.text("No modelled token activity in this range.", NOTE, { key: "no-models" })]
      : models.map((model, index) => breakdownRow(model, `model-${index}`, model.modelId));
  if ((activity.unidentifiedTokens ?? 0) > 0) {
    rows.push(
      ui.text(
        `${formatExactCount(activity.unidentifiedTokens ?? 0)} tokens have no recorded model identity and cannot be priced.`,
        NOTE,
        { key: "unidentified" },
      ),
    );
  }
  return ui.col({ key }, [
    ui.row(
      PRESSABLE,
      {
        key: `${key}-summary`,
        role: "button",
        // 1.4.0 drew this disclosure as a `<details>` whose `<summary>` was the
        // stop (`74e8fcfd:src/ui/components/usage-account.tsx:209-222`); focus is
        // opt-in here (`opencode.d.ts:929-930`).
        focusable: true,
        label: `Usage breakdown, ${meta.plain}. ${open ? "Hide" : "Show"} the models.`,
        onPress: view.Handler(() => {
          surface.toggleDetail(key);
        }),
      },
      [ui.text("Usage breakdown", LABEL_GROW, { key: "title" }), ...meta.nodes],
    ),
    open ? ui.col({ key: `${key}-list`, gap: 2, pl: 14 }, rows) : null,
  ]);
}

/**
 * The recorded tokens and cost of one window, from this card's own interval
 * totals (`74e8fcfd:src/ui/components/usage-window-chart.tsx:212-262`).
 *
 * Only an interval that still describes the plotted one contributes: the chart
 * and the enrichment are two reads generated moments apart. A retained payload
 * is a read from before this plot by definition, so its own intervals are this
 * window's last known totals even where the grid has moved since.
 */
function recordedTotals(
  window: UsageWindowSeries,
  activityWindow: UsageActivityWindowTotals | undefined,
  retained: boolean,
): WindowRecordedTotals | undefined {
  if (activityWindow === undefined) return undefined;
  let matched = 0;
  let tokens = 0;
  let unidentified = 0;
  let cost = 0;
  let priced = false;
  let incomplete = false;
  let upperBound = false;
  for (const entry of activityWindow.intervals) {
    const plotted = window.intervals[entry.index];
    if (plotted !== undefined) {
      if (!retained && (entry.endMs <= plotted.startMs || entry.startMs >= plotted.endMs)) {
        continue;
      }
      matched += 1;
    }
    tokens += entry.tokens.total;
    unidentified += entry.unidentifiedTokens ?? 0;
    incomplete ||= entry.incomplete;
    upperBound ||= entry.tokens.upperBound === true;
    const usd = entry.tokens.apiEquivalentCostUsd;
    if (typeof usd === "number" && Number.isFinite(usd)) {
      cost += usd;
      priced = true;
    }
  }
  if (!retained && activityWindow.intervals.length > 0 && matched === 0) return undefined;
  return {
    tokens,
    unidentified,
    incomplete: incomplete || (!retained && matched < window.intervals.length),
    ...(priced ? { cost } : {}),
    ...(upperBound ? { upperBound } : {}),
  };
}

/**
 * One window's plot: the figure, its crosshair and its readout.
 *
 * The view is the placement's, by the account and the window row it draws, so a
 * frame that redraws the same card asks for the same figure — and a card that
 * leaves asks for nothing, which is what the caller's sweep releases.
 */
function windowChartNode(
  input: UsageCardsInput,
  account: UsageAccount,
  window: UsageWindowSeries,
  accountLabel: string,
  sessions: UsageWindowSeries | undefined,
  weeks: UsageWindowSeries | undefined,
  runway: UsageRunwayHint | undefined,
  activityWindow: UsageActivityWindowTotals | undefined,
  activityState: UsageActivityCardState,
): UiNode | null {
  const { surface, snapshot } = input;
  const charts = surface.charts;
  // A host with no theme or no image cache draws no chart; the card keeps every
  // number it would have drawn beside one.
  if (charts === undefined) return null;
  const host = charts.host("usage-step", () =>
    createUsageStepChartView({
      images: charts.images,
      // An inspection moves the crosshair and the readout, never the image. It
      // is recorded first so the panel's memo version covers it (`./panel.ts`,
      // `panelVersion`), then the window is asked to draw the frame that shows
      // it.
      fire: () => {
        charts.noteInteraction();
        charts.fire();
      },
    }),
  );
  const view = host.view(`usage:${account.accountKey}:${window.rowId}`);
  const utcOffsets =
    snapshot.utcOffsets === undefined || snapshot.utcOffsets.length === 0
      ? undefined
      : snapshot.utcOffsets;
  const quotaUtcOffsets =
    input.quotaUtcOffsets === undefined || input.quotaUtcOffsets.length === 0
      ? undefined
      : input.quotaUtcOffsets;
  const usageOffsetAt = surface.zoneOf(utcOffsets);
  // The payload's table is the server zone, which is what 1.4.0 dated the chart's
  // axis in. A server older than the field (`UsageSnapshot.utcOffsets` is
  // additive) can only provide the window's own offset, which is what this card
  // has always drawn (`./surface.ts:166`, `:275-276`); routing it through
  // `zoneOf(undefined)` is also what reports the missing field once
  // (`./surface.ts:343-356`). The quota answer, when it carries a table too and
  // this window's runway projection extends the axis past the usage table's own
  // margin, dates the instants past that axis — the projection can end at a reset
  // a week or a month out (`../../gui/time-zone.ts:37`), and both tables name the
  // same server zone. A window whose projection stays inside the axis reads no
  // instant past it, so its figure takes no second table and is not re-decoded
  // when the quota answer is re-read.
  const projection = usageRunwayProjection({
    last: window.points.at(-1),
    hint: runway,
    axis: window.axis,
    range: snapshot.range,
    nowMs: snapshot.generatedAtMs,
  });
  const beyond =
    quotaUtcOffsets !== undefined &&
    projection !== undefined &&
    projection.endMs > window.axis.endMs
      ? quotaUtcOffsets
      : undefined;
  const offsetAt =
    utcOffsets === undefined || beyond === undefined
      ? usageOffsetAt
      : offsetFromSpansBeyond(utcOffsets, beyond, window.axis.endMs);
  return view.render({
    window,
    accountLabel,
    mode: input.preferences.percentMode,
    range: snapshot.range,
    nowMs: snapshot.generatedAtMs,
    offsetAt,
    ...(utcOffsets === undefined ? {} : { utcOffsets }),
    // The table keys the figure's rebuild beside the usage one
    // (`./charts/usage-step-chart-view.ts:510-521`): a re-read whose hand-over
    // crosses a drawn instant dates that instant differently.
    ...(beyond === undefined ? {} : { beyondUtcOffsets: beyond }),
    ...(sessions === undefined ? {} : { sessions }),
    ...(weeks === undefined ? {} : { weeks }),
    ...(runway === undefined ? {} : { runway }),
    activityState,
    ...(activityWindow === undefined ? {} : { activityWindow }),
    palette: charts.palette().usageStep,
    version: charts.version(),
  });
}

/**
 * One quota-window block: 1.4.0's compact header — the window's name, the
 * `est.` tag, the latest balance chip and the monitored/recorded figures — then
 * the plot (`74e8fcfd:src/ui/components/usage-window-chart.tsx:420-615`).
 */
function windowNode(
  input: UsageCardsInput,
  account: UsageAccount,
  window: UsageWindowSeries,
  activity: UsageAccountActivityRecorded | undefined,
  activityState: UsageActivityCardState,
  activityStale: boolean,
  runway: UsageRunwayHint | undefined,
  index: number,
): UiNode {
  const { preferences } = input;
  const mode = preferences.percentMode;
  const accountLabel = account.accountLabel ?? account.providerLabel;
  const retained = activityStale || activity?.retainedAtMs !== undefined;
  const activityWindow = activity?.windows.find((entry) => entry.rowId === window.rowId);
  const recorded = recordedTotals(window, activityWindow, retained);
  const stats = windowHeaderStats({
    observedBurnPercentPoints: window.totals.observedBurnPercentPoints,
    recorded,
  });
  const latest = window.points.at(-1);
  const latestShown =
    latest === undefined
      ? undefined
      : `${formatPercent(displayPercent(latest.remainingPercent, mode))} ${percentModeLabel(mode).toLowerCase()}`;
  // The chip uses the Quota severity rule on the used share, as 1.4.0's did
  // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:201-205`).
  const severity = latest === undefined ? undefined : quotaSeverity(100 - latest.remainingPercent);
  const sessionSource = account.windows.find((entry) => usageWindowKind(entry) === "five_hour");
  const weekSource = account.windows.find((entry) => usageWindowKind(entry) === "week");
  const chart = windowChartNode(
    input,
    account,
    window,
    accountLabel,
    sessionSource,
    weekSource,
    runway,
    activityWindow,
    activityState,
  );
  // The two figures 1.4.0 marked busy while a newer read was on its way: the
  // latest balance for the history read, the recorded figures for the
  // enrichment (`74e8fcfd:src/ui/components/usage-window-chart.tsx:437-447`,
  // `:473-476`).
  const recordedBusy =
    stats !== undefined && (input.activityRefreshing || retained)
      ? busyMark("Updating recorded tokens and cost", "stats-busy")
      : null;
  return ui.col(
    WINDOW,
    // 1.4.0's window was a `<section aria-labelledby>` naming its title
    // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:420-430`).
    { key: `window-${index}`, role: "region", label: window.label },
    [
      ui.row(WINDOW_HEAD, { key: "head" }, [
        ui.text(window.label, TITLE, { key: "title", role: "heading" }),
        window.measurement === "locally-estimated"
          ? ui.text("est.", HINT, {
              key: "estimate",
              help: "Locally estimated, not a provider measurement",
            })
          : null,
        latestShown === undefined || severity === undefined
          ? null
          : ui.row({ key: "latest", gap: 4, align: "center" }, [
              ui.text(latestShown, VALUE_LINE, {
                key: "value",
                color: severityColor(severity),
                help: "Latest observed balance",
              }),
              input.usageRefreshing
                ? busyMark("Updating the latest observed balance", "latest-busy")
                : null,
            ]),
        stats === undefined
          ? null
          : ui.row(WINDOW_STATS, { key: "stats" }, [
              ...stats.map((part, atom) =>
                ui.text(atom === 0 ? part : ` · ${part}`, HINT, {
                  key: `stat-${atom}`,
                  // The first atom is the monitored burn by contract, so the
                  // legend's own sentence is its tooltip
                  // (`74e8fcfd:src/ui/components/usage-window-chart.tsx:465-480`).
                  ...(atom === 0 ? { help: USAGE_MONITORED_LEGEND_TEXT } : {}),
                }),
              ),
              recordedBusy,
            ]),
      ]),
      chart,
    ],
  );
}

/** One account's card: identity, provenance, windows and the breakdown. */
function accountCard(
  input: UsageCardsInput,
  account: UsageAccount,
  index: number,
  runway: ReadonlyMap<string, UsageRunwayHint>,
): UiNode {
  const activity = input.activity?.accounts.find(
    (entry) => entry.accountKey === account.accountKey,
  );
  const activityState = usageActivityCardState(activity, input.activityFailed);
  const recorded = activity !== undefined && activity.state === "recorded" ? activity : undefined;
  const activityStale = input.activity?.stale === true;
  const presentation = resolveProviderPresentation(account.providerId);

  const notes: string[] = [];
  if (recorded === undefined) {
    // A card whose read failed says so instead of standing silently empty; a
    // card still loading, or one nothing can be recorded for, says nothing.
    if (activityState === "unavailable") notes.push(usageActivityStateText("unavailable"));
  } else {
    notes.push(...usageSourceNotes(recorded));
    // Only this card's own retained read says so; a whole stale payload marks
    // its numbers busy instead (`74e8fcfd:src/ui/components/usage-account.tsx:124-140`).
    if (recorded.retainedAtMs !== undefined) {
      notes.push(usageActivityStateText("unavailable"));
    }
  }

  const plan = account.planLabel;
  const accountLabel =
    account.accountLabel !== undefined &&
    accountLabelDisambiguates(account.providerLabel, account.accountLabel)
      ? inlineAccountLabel(account.providerLabel, account.accountLabel)
      : undefined;

  const breakdownRecorded =
    recorded !== undefined &&
    ((recorded.models?.length ?? 0) > 0 ||
      activityTokenTotal(recorded.tokens, recorded.unidentifiedTokens) > 0 ||
      recorded.stepCount > 0)
      ? recorded
      : undefined;

  // 1.4.0 put the `·` before the plan and the account in its own
  // `aria-hidden` span (`74e8fcfd:src/ui/components/card-account.tsx:21`,
  // `:35`). Contract 1.21 has no hidden-text flag; a text's `label` is its
  // accessible name, so the separator stays in the line and out of the name.
  return ui.col(CARD, { key: `account-${index}`, role: "region", label: account.providerLabel }, [
    ui.row(IDENTITY, { key: "identity" }, [
      presentation.logoKey === undefined
        ? null
        : ui.icon(presentation.logoKey, CARD_MARK, { key: "mark" }),
      ui.text(account.providerLabel, TITLE, {
        key: "provider",
        role: "heading",
        grow: 1,
        truncate: true,
      }),
      plan === undefined
        ? null
        : ui.text(`· ${plan}`, SUBTITLE, { key: "plan", truncate: true, label: plan }),
      accountLabel === undefined
        ? null
        : ui.text(`· ${accountLabel}`, SUBTITLE, {
            key: "account",
            truncate: true,
            label: accountLabel,
          }),
    ]),
    ...notes.map((note, noteIndex) => ui.text(note, NOTE, { key: `source-${noteIndex}` })),
    account.windows.length === 0
      ? ui.text("No quota windows have been observed for this account yet.", NOTE, {
          key: "no-windows",
        })
      : ui.col(
          WINDOWS,
          { key: "windows" },
          account.windows.map((window, windowIndex) =>
            windowNode(
              input,
              account,
              window,
              recorded,
              activityState,
              activityStale,
              runway.get(usageRunwayKey(account.accountKey, window.rowId)),
              windowIndex,
            ),
          ),
        ),
    breakdownRecorded === undefined
      ? null
      : breakdownNode(input.surface, input.view, account.accountKey, breakdownRecorded),
  ]);
}

/**
 * One imported harness's own section, when no card of its provider exists.
 *
 * A model is 1.4.0's own `<details>`: its summary is the model identity, its
 * tokens and its cost, and its body is the step count and the effort rows
 * (`74e8fcfd:src/ui/components/usage-imported.tsx:74-107`). Closed until
 * pressed, as `<details>` was.
 */
function importedSection(
  input: UsageCardsInput,
  section: UsageImportedActivity,
  index: number,
): UiNode {
  const { surface, view } = input;
  const title = `Imported from ${harnessLabel(section.harness)} — recorded activity, not attributed to quota`;
  const presentation = resolveProviderPresentation(section.harness);
  const meta = metaLine([
    { text: `${formatExactCount(section.stepCount)} steps` },
    { text: tokensText(section.totals.total) },
    {
      text: `${formatCostText(section.totals)} API-equivalent`,
      help: costValueTitle(section.totals),
    },
    ...(section.incomplete
      ? [{ text: "partial", help: "Some tokens are unpriced, so the total is partial" }]
      : []),
  ]);
  return ui.col(CARD, { key: `imported-${index}`, role: "region", label: title }, [
    ui.row(IDENTITY, { key: "identity" }, [
      presentation.logoKey === undefined
        ? null
        : ui.icon(presentation.logoKey, CARD_MARK, { key: "mark" }),
      ui.text(harnessLabel(section.harness), TITLE, { key: "title", role: "heading" }),
      ui.text("imported", SUBTITLE, { key: "tag" }),
    ]),
    ui.row({ key: "meta", gap: 0, wrap: true }, meta.nodes),
    ...(section.models.length === 0
      ? [ui.text("No imported token activity in this range.", NOTE, { key: "empty" })]
      : section.models.map((model, modelIndex) => {
          const key = `usage-imported|${section.harness}|${modelIndex}`;
          const open = surface.state.expanded[key] === true;
          const identity = formatModelIdentity(model);
          const cost = formatCostText(model.tokens);
          return ui.col({ key: `imported-model-${modelIndex}` }, [
            ui.row(
              PRESSABLE,
              {
                key: `${key}-summary`,
                role: "button",
                // 1.4.0's imported-model disclosure was a `<details>` whose
                // `<summary>` was the stop
                // (`74e8fcfd:src/ui/components/usage-imported.tsx:74-83`); focus
                // is opt-in here (`opencode.d.ts:929-930`).
                focusable: true,
                label: `${identity}, ${tokensText(model.tokens.total)}, ${cost}. ${open ? "Hide" : "Show"} the effort breakdown.`,
                onPress: view.Handler(() => {
                  surface.toggleDetail(key);
                }),
              },
              [
                ui.text(identity, LABEL_GROW, { key: "model" }),
                ui.text(tokensText(model.tokens.total), HINT, {
                  key: "tokens",
                  help: formatExactCount(model.tokens.total),
                }),
                ui.text(cost, HINT, { key: "cost", help: costValueTitle(model.tokens) }),
              ],
            ),
            open
              ? ui.col({ key: `${key}-body`, gap: 2, pl: 14 }, [
                  ui.text(`${formatExactCount(model.stepCount)} steps`, NOTE, { key: "steps" }),
                  ...model.efforts.map((effort, effortIndex) =>
                    ui.row(BREAKDOWN_ROW, { key: `effort-${effortIndex}` }, [
                      ui.text(effortLabel(effort.effort), LABEL_GROW, { key: "name" }),
                      ui.text(tokensText(effort.tokens.total), HINT, {
                        key: "tokens",
                        help: formatExactCount(effort.tokens.total),
                      }),
                      ui.text(formatCostText(effort.tokens), HINT, {
                        key: "cost",
                        help: costValueTitle(effort.tokens),
                      }),
                      ui.text(`${formatExactCount(effort.stepCount)} steps`, HINT, {
                        key: "steps",
                      }),
                    ]),
                  ),
                ])
              : null,
          ]);
        })),
  ]);
}

/**
 * The tab's body: the history notice, one card per account, the imported
 * sections no card covers, and the one legend below them.
 *
 * The order, the two empty states and every sentence are 1.4.0's
 * (`74e8fcfd:src/ui/views/usage.tsx:78-125`).
 */
export function usageCardsNode(input: UsageCardsInput): UiNode {
  const { snapshot, activity } = input;
  const runway = usageRunwayIndex(input.cards, { stale: input.cardsStale });
  const standalone = standaloneImportedActivity(
    activity?.importedActivity ?? [],
    snapshot.accounts,
  );
  return ui.col({ key: "usage-cards", gap: 12, role: "region", label: "Usage" }, [
    snapshot.historyUnavailable === true
      ? ui.text(
          "Usage history could not be read. Existing observations are unavailable until the history database is readable again.",
          NOTE,
          { key: "history-unavailable", role: "status" },
        )
      : null,
    snapshot.accounts.length === 0
      ? ui.text(
          "No usage history has been collected yet. Open Quota and let the existing provider poll record observations.",
          NOTE,
          { key: "no-accounts" },
        )
      : ui.col(
          { key: "accounts", gap: 10 },
          snapshot.accounts.map((account, index) => accountCard(input, account, index, runway)),
        ),
    ...standalone.map((section, index) => importedSection(input, section, index)),
    snapshot.accounts.length === 0
      ? null
      : ui.col(LEGEND, { key: "legend" }, [
          ui.text(USAGE_MONITORED_LEGEND_TEXT, NOTE, { key: "monitored" }),
          ui.text(
            "Tokens and cost are recorded provider activity; API-equivalent cost is not the charge.",
            NOTE,
            { key: "recorded" },
          ),
          ui.text(
            "Dots mark each step's latest reading — one per five-hour session, week or month on a long window — the tooltip names a monitoring gap, amber dashes project runway, green marks a reset.",
            NOTE,
            { key: "marks" },
          ),
        ]),
  ]);
}
