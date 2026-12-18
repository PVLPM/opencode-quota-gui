/**
 * The Quota tab's peak/off-peak strip: the second header's furniture 1.4.0 kept
 * beside its section tabs (`74e8fcfd:src/native/panel.tsx:328-335`).
 *
 * v1.4.0 mounted `TemporalStatusStrip` there and only there — its `Show` read
 * `route().name === "home" ? homeSnapshot()?.temporal : undefined` (`:328`), and
 * `homeSnapshot` was the panel's own quota answer, so the strip is the quota
 * read's `temporal` half and nothing else. Visibility came from the display
 * preferences' provider overrides over the payload's own discovery marks
 * (`:331-332`, `74e8fcfd:src/ui/components/temporal-status.tsx:462-466`).
 *
 * What is drawn is 1.4.0's page, in native nodes. The chips are grouped by the
 * provider's live phase, in the strip's own order (`temporal-status.tsx:451`,
 * `:467-473`); each chip is the one press target, named by 1.4.0's sentence
 * (`:436`) and opening the same detail body (`:363-428`) in a hosted tooltip
 * instead of the web page's popover. That body's schedule half was formatted by
 * `Intl` there (`src/ui/temporal-format.ts:374-518`); this window's VM has none,
 * so the same minutes and dates go through the Intl-free helpers starting at
 * `src/shared/date-format.ts:106`, in the same server zone.
 *
 * Phase, grouping and countdown are evaluated when the strip is drawn, from the
 * window's clock — the reading `surface.now()` returns — because 1.4.0's own
 * chip, grouping and detail called `Date.now()` on every render
 * (`temporal-status.tsx:289`, `:369`, `:432`, `:471`). There is no timer and no
 * independent poll, exactly as 1.4.0 had none (`temporal-status.tsx:43-44`):
 * the next frame is what advances the countdown, and it comes from the
 * dashboard's refresh cycle or any other redraw.
 */
import type {
  TemporalModelStatus,
  TemporalPhase,
  TemporalProviderStatus,
  TemporalStatusSnapshot,
  TemporalWeekday,
  TemporalWeeklySchedule,
} from "../../contracts/temporal.js";
import {
  formatClock,
  formatClockRange,
  formatDateOnly,
  formatTimeOnly,
  formatTimestampMinutes,
  type ZoneOffset,
} from "../../shared/date-format.js";
import { displayPreferencesFromValues } from "../../ui/settings-model.js";
import {
  firstWeeklyDay,
  formatTemporalCountdown,
  groupLocalWeeklySegments,
  groupTemporalModels,
  isCurrentTemporalHoliday,
  localWeeklySegments,
  nearestTemporalHoliday,
  type TemporalLocalWeeklyWindow,
  type TemporalModelGroup,
  temporalEffectLabel,
  temporalEffectVaries,
  temporalModelNextChange,
  temporalModelPhaseLabel,
  temporalModelStateAt,
  temporalPhaseLabel,
  temporalProviderPhaseAt,
  upcomingTemporalIntervals,
} from "../../ui/temporal-format.js";
import { LABEL, NOTE, SUBTITLE, TITLE } from "./design.js";
import { temporalProviderIdentity } from "./model.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/**
 * The order 1.4.0 grouped the chips in (`temporal-status.tsx:451`): Peak, then
 * Off-peak, then Mixed, then the unresolved ones.
 */
const STRIP_PHASES: readonly TemporalPhase[] = ["peak", "offpeak", "mixed", "unknown"];

/* The strip's own styles ---------------------------------------------------- */

/**
 * The strip root: one wrapping row of phase groups.
 *
 * v1.4.0's `fieldset` was a wrapping flex with a `4px 14px` gap
 * (`74e8fcfd:src/ui/styles.css:3503-3513`); a row's single `gap` keeps its
 * column figure, and its accessible name is the fieldset's label (`:477`).
 */
const STRIP: UiFrameProps = Object.freeze<UiFrameProps>({
  gap: 14,
  align: "center",
  wrap: true,
  minH: 24,
});

/** One phase's chips: 1.4.0's 4 px between them (`styles.css:3522-3527`). */
const GROUP: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 4,
  align: "center",
  wrap: true,
});

/**
 * One chip: 1.4.0's bordered, 28 px capsule with the mark and its arrows at a
 * 3 px gap (`styles.css:3529-3547`, `:3562-3566`).
 */
const CHIP: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 3,
  align: "center",
  minH: 28,
  px: 6,
  radius: 6,
  border: "border-weak",
  fill: "surface-1",
  cursor: "pointer",
  hover: "surface-hover",
  press: "surface-press",
});

/** The provider's mark: the theme's muted ink (`styles.css:3568-3573`). */
const MARK: UiIconProps = Object.freeze<UiIconProps>({ size: 14, color: "text-weak" });

/** The phase word the arrows stood for (`temporal-status.tsx:55-87`). */
const CHIP_TEXT: UiTextProps = Object.freeze<UiTextProps>({
  size: 10,
  color: "text-weak",
  noWrap: true,
});

/** The detail column: 1.4.0's 8 px stack, 240–380 px wide (`styles.css:3604-3632`). */
const BODY: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  minW: 240,
  maxW: 380,
});

/** The head row: mark, name, phase at the end (`styles.css:3625-3645`). */
const HEAD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 6,
  align: "center",
});

/** One model's section, above its own rule (`styles.css:3656-3660`). */
const MODEL: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 3 });

/** The model ids and their phase (`styles.css:3662-3677`). */
const MODEL_LINE: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 10,
  align: "center",
});

/** The schedule's lines (`styles.css:3692-3697`). */
const SCHEDULE: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 2, pt: 2 });

/** One dated window: its text, then a future effect (`styles.css:3702-3708`). */
const INTERVAL: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 10,
  align: "center",
});

/** The model ids: 1.4.0's 12 px secondary text that broke anywhere (`:3668-3671`). */
const MODEL_ID: UiTextProps = Object.freeze<UiTextProps>({
  size: 12,
  color: "text-base",
  wrap: true,
});

/* The view ------------------------------------------------------------------ */

/** One provider's chip and the detail it opens. */
export interface TemporalChipView {
  readonly key: string;
  readonly providerId: string;
  readonly label: string;
  /** 1.4.0's trigger name, word for word (`temporal-status.tsx:436`). */
  readonly ariaLabel: string;
  readonly phase: TemporalPhase;
  readonly phaseLabel: string;
  readonly logoKey: string;
  readonly detail: TemporalDetailView;
}

/** One phase's chips, in the order the strip draws them. */
export interface TemporalGroupView {
  readonly phase: TemporalPhase;
  readonly chips: readonly TemporalChipView[];
}

/** Everything the strip needs, or nothing while there is no chip to draw. */
export interface TemporalStripView {
  readonly groups: readonly TemporalGroupView[];
}

/** `TemporalPopoverBody`'s content for one provider (`temporal-status.tsx:363-428`). */
export interface TemporalDetailView {
  readonly providerId: string;
  readonly label: string;
  readonly phaseLabel: string;
  readonly logoKey: string;
  /** A provider no account was discovered for says so (`:383-385`). */
  readonly discovered: boolean;
  readonly models: readonly TemporalModelView[];
  /** The nearest holiday and which of the two titles it takes (`:402-413`). */
  readonly holiday?: TemporalHolidayView;
  /** The every-model-unresolved note (`:414-425`). */
  readonly unresolved?: string;
}

export interface TemporalHolidayView {
  /** `"Current Holiday:"` or `"Next Holiday:"` (`:406`). */
  readonly title: string;
  readonly value: string;
}

/** One policy group's detail, as `TemporalModelDetail` drew it (`:283-360`). */
export interface TemporalModelView {
  readonly key: string;
  /** Every model id the group stands for, joined as 1.4.0 joined them (`:305-308`). */
  readonly ids: string;
  /** The phase, drawn only when the provider's own cannot say it (`:390-397`). */
  readonly state?: string;
  /** The effect and the next change, in one line (`:332-346`). */
  readonly summary?: string;
  readonly reason?: string;
  readonly schedule?: TemporalScheduleView;
}

/** A model's schedule, as `ModelSchedule` chose between its two forms (`:256-281`). */
export interface TemporalScheduleView {
  readonly kind: "weekly" | "dates";
  /** `"{phase} all week"` when a weekly descriptor names no window (`:235-242`). */
  readonly allWeek?: string;
  readonly lines: readonly TemporalScheduleLineView[];
  /** `"Local clock changes; showing exact dates."` (`:215-219`). */
  readonly clockChange?: string;
}

/**
 * One schedule line.
 *
 * A weekly line is 1.4.0's `"{phase}: {days} · {ranges}"` (`:246-247`); a dated
 * one is its phase and time side by side (`:201-205`). Both keep its
 * punctuation, and a dated line carries the window's own effect only when the
 * upcoming effects differ and the window is not the live one (`:206-210`).
 */
export interface TemporalScheduleLineView {
  readonly key: string;
  readonly text: string;
  readonly effect?: string;
}

/**
 * The strip for one quota answer, or no group at all.
 *
 * `overrides` is `DisplayPreferences.temporalProviderOverrides`: an explicit
 * choice wins, and otherwise a discovered account is on
 * (`temporal-status.tsx:462-466`). A provider's phase is recomputed from its
 * exact windows at `nowMs` (`temporalProviderPhaseAt`), which is the reading
 * 1.4.0's strip grouped by on every render (`temporal-status.tsx:471`); the
 * payload's own `phase` was evaluated at the server's `generatedAtMs` and is
 * not drawn.
 */
export function temporalStripView(
  temporal: TemporalStatusSnapshot | undefined,
  overrides: Readonly<Record<string, boolean>> | undefined,
  offsetAt: ZoneOffset,
  nowMs: number,
): TemporalStripView {
  const byPhase = new Map<TemporalPhase, TemporalChipView[]>();
  for (const provider of temporal?.providers ?? []) {
    const override = overrides?.[provider.providerId];
    if (typeof override === "boolean" ? !override : !provider.discovered) continue;
    const chip = chipView(provider, nowMs, offsetAt);
    const list = byPhase.get(chip.phase);
    if (list === undefined) byPhase.set(chip.phase, [chip]);
    else list.push(chip);
  }
  const groups: TemporalGroupView[] = [];
  for (const phase of STRIP_PHASES) {
    const chips = byPhase.get(phase);
    if (chips !== undefined) groups.push({ phase, chips });
  }
  return { groups };
}

function chipView(
  provider: TemporalProviderStatus,
  nowMs: number,
  offsetAt: ZoneOffset,
): TemporalChipView {
  const identity = temporalProviderIdentity(provider);
  const phase = temporalProviderPhaseAt(provider, nowMs);
  const phaseLabel = temporalPhaseLabel(phase);
  return {
    key: `temporal|${provider.providerId}`,
    providerId: provider.providerId,
    label: identity.label,
    ariaLabel: `${identity.label}: ${phaseLabel}. Show peak and off-peak details.`,
    phase,
    phaseLabel,
    logoKey: identity.logoKey,
    detail: detailView(provider, nowMs, offsetAt),
  };
}

/**
 * One provider's whole detail body.
 *
 * The unresolved note is 1.4.0's own condition: the provider reports models and
 * every one of them is `unknown` (`temporal-status.tsx:414-425`).
 */
function detailView(
  provider: TemporalProviderStatus,
  nowMs: number,
  offsetAt: ZoneOffset,
): TemporalDetailView {
  const identity = temporalProviderIdentity(provider);
  // 1.4.0's `TemporalPopoverBody` read the provider's phase at `now()`, not the
  // server's snapshot (`temporal-status.tsx:369-370`).
  const phase = temporalProviderPhaseAt(provider, nowMs);
  const phaseLabel = temporalPhaseLabel(phase);
  // 1.4.0 named each model's phase only when the provider's own could not: a
  // mixed provider, or an unresolved one that still has a resolved model
  // (`temporal-status.tsx:390-397`).
  const showPhase =
    phase === "mixed" ||
    (phase === "unknown" &&
      provider.models.some((model) => temporalModelStateAt(model, nowMs).state !== "unknown"));
  const models = groupTemporalModels(provider.models).map((group, index) =>
    modelView(group, index, nowMs, showPhase, offsetAt),
  );
  const holiday = nearestTemporalHoliday(provider.holidays, nowMs);
  const unresolved =
    provider.models.length > 0 &&
    provider.models.every((model) => temporalModelStateAt(model, nowMs).state === "unknown")
      ? "The current peak or off-peak window is unavailable for these models."
      : undefined;
  return {
    providerId: provider.providerId,
    label: identity.label,
    phaseLabel,
    logoKey: identity.logoKey,
    discovered: provider.discovered,
    models,
    ...(holiday === undefined
      ? {}
      : {
          holiday: {
            title: isCurrentTemporalHoliday(holiday, nowMs) ? "Current Holiday:" : "Next Holiday:",
            value: formatHoliday(holiday.startMs, holiday.endMs, offsetAt),
          },
        }),
    ...(unresolved === undefined ? {} : { unresolved }),
  };
}

/**
 * One policy group's lines.
 *
 * The effect and the next change share one line when either exists, joined by
 * 1.4.0's own separator (`temporal-status.tsx:332-346`), and the schedule is
 * drawn only when it has something to say (`:301-304`, `:350-357`).
 */
function modelView(
  group: TemporalModelGroup,
  index: number,
  nowMs: number,
  showPhase: boolean,
  offsetAt: ZoneOffset,
): TemporalModelView {
  const model = group.models[0] as TemporalModelStatus;
  // 1.4.0's `TemporalModelDetail` read the live state, effect and reason at
  // `now()` (`temporal-status.tsx:289-293`, `:309`, `:347-349`).
  const state = temporalModelStateAt(model, nowMs);
  const effect = temporalEffectLabel(state.effect);
  const next = nextChangeLine(model, nowMs, state.state);
  const summary = [effect, next].filter((part) => part !== undefined).join(" • ");
  const schedule = scheduleView(model, nowMs, offsetAt);
  return {
    key: `temporal-model|${index}`,
    ids: group.models.map((entry) => entry.modelId).join(", "),
    ...(showPhase ? { state: temporalModelPhaseLabel(state.state) } : {}),
    ...(summary.length === 0 ? {} : { summary }),
    ...(state.reason === undefined ? {} : { reason: state.reason }),
    ...(schedule === undefined ? {} : { schedule }),
  };
}

/**
 * `"<label> in <countdown>"`, where the label names the destination phase only
 * when it is another one (`temporal-status.tsx:89-99`, `:310-318`).
 */
function nextChangeLine(
  model: TemporalModelStatus,
  nowMs: number,
  currentState: TemporalModelStatus["state"],
): string | undefined {
  const change = temporalModelNextChange(model, nowMs);
  if (change === undefined) return undefined;
  const destination = change.phase;
  const namesPhase = destination === "peak" || destination === "offpeak";
  const label =
    namesPhase && destination !== currentState
      ? temporalModelPhaseLabel(destination)
      : "Next change";
  return `${label} in ${formatTemporalCountdown(nowMs, change.atMs)}`;
}

/**
 * The model's schedule, or nothing.
 *
 * It is `describeTemporalSchedule`'s decision (`src/ui/temporal-format.ts:715-750`)
 * with the zone seam swapped for the server's offsets: the weekly descriptor is
 * shown while the zone keeps one offset over the probe, and otherwise the exact
 * dated windows stand in. The window-less weekly descriptor is the one form
 * `ModelSchedule` still draws (`temporal-status.tsx:301-304`).
 */
function scheduleView(
  model: TemporalModelStatus,
  nowMs: number,
  offsetAt: ZoneOffset,
): TemporalScheduleView | undefined {
  const weekly = model.weekly;
  if (weekly === undefined) {
    const intervals = upcomingTemporalIntervals(model, nowMs, 4);
    return intervals.length === 0 ? undefined : datedSchedule(model, intervals, nowMs, offsetAt);
  }
  if (weekly.windows.length > 0 && offsetChanges(offsetAt, nowMs)) {
    const intervals = upcomingTemporalIntervals(model, nowMs, 4);
    return intervals.length === 0
      ? undefined
      : datedSchedule(model, intervals, nowMs, offsetAt, true);
  }
  return weeklySchedule(weekly, offsetAt, nowMs);
}

/** The exact dated windows 1.4.0 kept for a schedule it could not call weekly. */
function datedSchedule(
  model: TemporalModelStatus,
  intervals: ReturnType<typeof upcomingTemporalIntervals>,
  nowMs: number,
  offsetAt: ZoneOffset,
  clockChange = false,
): TemporalScheduleView {
  // 1.4.0 labelled a window's effect only when the upcoming ones differ, and
  // never on the live one (`temporal-status.tsx:206-210`, `:297-300`).
  const varies = temporalEffectVaries(model, nowMs);
  const lines: TemporalScheduleLineView[] = [];
  for (const [index, interval] of intervals.entries()) {
    const active = nowMs >= interval.startMs && nowMs < interval.endMs;
    const effect = varies && !active ? temporalEffectLabel(interval.effect) : undefined;
    lines.push({
      key: `interval|${index}`,
      text: `${temporalModelPhaseLabel(interval.phase)} ${formatInterval(
        interval.startMs,
        interval.endMs,
        offsetAt,
      )}`,
      ...(effect === undefined ? {} : { effect }),
    });
  }
  return {
    kind: "dates",
    lines,
    ...(clockChange ? { clockChange: "Local clock changes; showing exact dates." } : {}),
  };
}

/** The weekly descriptor, or its `"{phase} all week"` fallback. */
function weeklySchedule(
  weekly: TemporalWeeklySchedule,
  offsetAt: ZoneOffset,
  nowMs: number,
): TemporalScheduleView {
  const shift = Math.round(offsetAt(nowMs) / 60) - weekly.utcOffsetMinutes;
  const windows = groupWeeklyWindows(groupLocalWeeklySegments(localWeeklySegments(weekly, shift)));
  return {
    kind: "weekly",
    ...(windows.length === 0
      ? { allWeek: `${temporalModelPhaseLabel(weekly.basePhase)} all week` }
      : {}),
    lines: windows.map((group, index) => ({
      key: `weekly|${index}`,
      // 1.4.0's own shape: the phase, a colon, the weekdays and the ranges
      // (`temporal-status.tsx:246-248`).
      text: `${temporalModelPhaseLabel(group.phase)}: ${weekdayList(group.days)} · ${group.windows
        .map((window) => formatClockRange(window.startMinute, window.endMinute))
        .join(", ")}`,
    })),
  };
}

/* Schedule arithmetic ------------------------------------------------------- */

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** 1.4.0 probed one week plus a day, every six hours (`src/ui/temporal-format.ts:35-36`). */
const OFFSET_PROBE_MS = 8 * DAY_MS;
const OFFSET_PROBE_STEP_MS = 6 * HOUR_MS;

const WEEKDAY_ORDER: readonly TemporalWeekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
/** 1.4.0's own labels (`temporal-status.tsx:102`). */
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/**
 * Whether the zone's offset moves within 1.4.0's probe.
 *
 * `Intl` answered this for the browser's zone there (`localOffsetChanges`,
 * `src/ui/temporal-format.ts:478-500`); here the payload's offset table answers
 * it for the server's zone, and an instant beyond the table keeps the last
 * entry the table makes (`src/shared/date-format.ts:48-55`) — the nearest claim
 * it can make.
 */
function offsetChanges(offsetAt: ZoneOffset, nowMs: number): boolean {
  const initial = Math.round(offsetAt(nowMs) / 60);
  for (
    let offset = OFFSET_PROBE_STEP_MS;
    offset <= OFFSET_PROBE_MS;
    offset += OFFSET_PROBE_STEP_MS
  ) {
    if (Math.round(offsetAt(nowMs + offset) / 60) !== initial) return true;
  }
  return false;
}

/** Windows that repeat on the same local days and minutes, as 1.4.0 grouped them. */
interface WeeklyWindowGroup {
  days: TemporalWeekday[];
  phase: TemporalModelStatus["state"];
  windows: { startMinute: number; endMinute: number }[];
}

/** A group's place on the strip: first weekday, first range, then phase (`:151-185`). */
function compareWeeklyGroups(left: WeeklyWindowGroup, right: WeeklyWindowGroup): number {
  return (
    firstWeeklyDay(left.days) - firstWeeklyDay(right.days) ||
    (left.windows[0]?.startMinute ?? 0) - (right.windows[0]?.startMinute ?? 0) ||
    left.phase.localeCompare(right.phase)
  );
}

/** One line per local weekday set and phase, the ranges of each sorted (`:151-185`). */
function groupWeeklyWindows(windows: readonly TemporalLocalWeeklyWindow[]): WeeklyWindowGroup[] {
  const groups = new Map<string, WeeklyWindowGroup>();
  for (const window of windows) {
    const key = `${window.days.join(",")}|${window.phase}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.windows.push({ startMinute: window.startMinute, endMinute: window.endMinute });
      continue;
    }
    groups.set(key, {
      days: [...window.days],
      phase: window.phase,
      windows: [{ startMinute: window.startMinute, endMinute: window.endMinute }],
    });
  }
  const result = [...groups.values()];
  for (const group of result) {
    group.windows.sort(
      (left, right) => left.startMinute - right.startMinute || left.endMinute - right.endMinute,
    );
  }
  return result.sort(compareWeeklyGroups);
}

/**
 * 1.4.0's weekday list: one day, `Daily`, or the smallest set of Monday-first
 * runs (`temporal-status.tsx:104-149`).
 */
function weekdayList(days: readonly TemporalWeekday[]): string {
  const indices = [...new Set(days)]
    .map((day) => WEEKDAY_ORDER.indexOf(day))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right);
  if (indices.length === 0) return "—";
  if (indices.length === 7) return "Daily";
  if (indices.length === 1) return WEEKDAY_LABELS[indices[0] as number] ?? "—";

  const present = new Set(indices);
  const starts = indices.filter((index) => !present.has((index + 6) % 7));
  if (starts.length === 1) {
    const start = starts[0] as number;
    let end = start;
    for (let step = 1; step < 7; step += 1) {
      const next = (start + step) % 7;
      if (!present.has(next)) break;
      end = next;
    }
    return `${WEEKDAY_LABELS[start]}–${WEEKDAY_LABELS[end]}`;
  }

  const ranges: string[] = [];
  let rangeStart = indices[0] as number;
  let rangeEnd = rangeStart;
  for (const index of indices.slice(1)) {
    if (index === rangeEnd + 1) {
      rangeEnd = index;
      continue;
    }
    ranges.push(
      rangeStart === rangeEnd
        ? (WEEKDAY_LABELS[rangeStart] ?? "")
        : `${WEEKDAY_LABELS[rangeStart]}–${WEEKDAY_LABELS[rangeEnd]}`,
    );
    rangeStart = index;
    rangeEnd = index;
  }
  ranges.push(
    rangeStart === rangeEnd
      ? (WEEKDAY_LABELS[rangeStart] ?? "")
      : `${WEEKDAY_LABELS[rangeStart]}–${WEEKDAY_LABELS[rangeEnd]}`,
  );
  return ranges.join(", ");
}

/**
 * A dated window in the answer's zone.
 *
 * `Intl` shaped this in 1.4.0 (`formatLocalInterval`,
 * `src/ui/temporal-format.ts:526-537`): one date with its two clocks when both
 * ends are the same local day, and both date-times joined by an arrow when they
 * are not.
 */
function formatInterval(startMs: number, endMs: number, offsetAt: ZoneOffset): string {
  if (formatDateOnly(startMs, offsetAt) === formatDateOnly(endMs, offsetAt)) {
    return `${formatTimestampMinutes(startMs, offsetAt)}–${formatClock(endMs, offsetAt)}`;
  }
  return `${formatTimestampMinutes(startMs, offsetAt)} → ${formatTimestampMinutes(
    endMs,
    offsetAt,
  )}`;
}

/**
 * A holiday's dates, or its exact interval when it does not cover whole local
 * days (`src/ui/temporal-format.ts:558-568`).
 */
function formatHoliday(startMs: number, endMs: number, offsetAt: ZoneOffset): string {
  const midnight = (ms: number) => formatTimeOnly(ms, offsetAt) === "00:00:00";
  if (midnight(startMs) && midnight(endMs)) {
    const start = formatDateOnly(startMs, offsetAt);
    const last = formatDateOnly(endMs - 1, offsetAt);
    return start === last ? start : `${start}–${last}`;
  }
  return formatInterval(startMs, endMs, offsetAt);
}

/* The nodes ----------------------------------------------------------------- */

/**
 * The strip and its chips, or nothing.
 *
 * Drawn only where 1.4.0 drew it: the Quota route with a temporal answer, and
 * only while a chip is visible. The chips are one focus group — the contract's
 * roving Tab stop (`opencode.d.ts:1307-1311`) — and Escape closes the focus's
 * pinned detail, which is the key 1.4.0's popover took.
 */
export function temporalStripNode(surface: Surface, view: View): UiNode | null {
  const snapshot = surface.reads.quota.data();
  if (snapshot === undefined || snapshot.temporal === undefined) return null;
  const preferences = displayPreferencesFromValues(surface.reads.settings.data()?.values ?? {});
  const strip = temporalStripView(
    snapshot.temporal,
    preferences.temporalProviderOverrides,
    surface.zoneOf(snapshot.utcOffsets),
    surface.now(),
  );
  if (strip.groups.length === 0) return null;
  return ui.frame(
    {
      ...STRIP,
      key: "temporal-strip",
      role: "group",
      label: "Temporal pricing status",
      focusGroup: true,
      keys: ["Escape"],
      onKey: view.Handler(() => {
        surface.setTemporalOpen(undefined);
      }),
    },
    strip.groups.map((group) =>
      ui.row(
        { ...GROUP, key: `temporal-group-${group.phase}` },
        group.chips.map((chip) => chipNode(surface, view, chip)),
      ),
    ),
  );
}

/** One chip and the detail its press pins open. */
function chipNode(surface: Surface, view: View, chip: TemporalChipView): UiNode {
  const open = surface.state.temporalOpen === chip.providerId;
  return ui.tooltip(
    {
      key: `tip-${chip.key}`,
      side: "bottom",
      align: "start",
      open,
      // 1.4.0's own name for the opened detail (`temporal-status.tsx:437`).
      label: `Peak and off-peak details for ${chip.label}`,
    },
    [
      ui.row(
        CHIP,
        {
          key: chip.key,
          role: "button",
          // 1.4.0's chip was an `InteractivePopover` trigger, a `<button>` the
          // keyboard could reach (`74e8fcfd:src/ui/components/interactive-popover.tsx:201-209`,
          // `:215-221`; drawn at `src/ui/components/temporal-status.tsx:435-447`).
          // Focus is opt-in here (`opencode.d.ts:929-930`).
          focusable: true,
          label: chip.ariaLabel,
          // 1.4.0's press pinned the disclosure, and a second press closed it
          // (`src/ui/components/interactive-popover.tsx:161-181`).
          onPress: view.Handler(() => {
            surface.setTemporalOpen(open ? undefined : chip.providerId);
          }),
        },
        [ui.icon(chip.logoKey, MARK), ui.text(chip.phaseLabel, CHIP_TEXT)],
      ),
      detailNode(chip.detail),
    ],
  );
}

/** `TemporalPopoverBody`: the head, each policy, the holiday, the notes. */
function detailNode(detail: TemporalDetailView): UiNode {
  const children: (UiNode | null)[] = [
    ui.row(HEAD, [
      ui.icon(detail.logoKey, MARK),
      ui.text(detail.label, TITLE, { grow: 1, wrap: true }),
      ui.text(detail.phaseLabel, SUBTITLE),
    ]),
  ];
  if (!detail.discovered) {
    children.push(ui.text("No account discovered for this provider yet.", NOTE));
  }
  for (const [index, model] of detail.models.entries()) {
    children.push(ui.divider({ key: `temporal-model-rule-${index}` }));
    children.push(modelNode(model, index));
  }
  if (detail.holiday !== undefined) {
    children.push(ui.divider({ key: "temporal-holiday-rule" }));
    children.push(
      ui.col({ key: "temporal-holiday", gap: 2 }, [
        ui.text(detail.holiday.title, LABEL),
        ui.text(detail.holiday.value, NOTE),
      ]),
    );
  }
  if (detail.unresolved !== undefined) {
    children.push(ui.text(detail.unresolved, NOTE));
  }
  return ui.col(BODY, { key: "temporal-detail" }, children);
}

/** One policy group: its ids and phase, then its summary, reason and schedule. */
function modelNode(model: TemporalModelView, index: number): UiNode {
  const lines: (UiNode | null)[] = [
    ui.row(MODEL_LINE, { key: `temporal-ids-${index}` }, [
      ui.text(model.ids, MODEL_ID, { grow: 1 }),
      model.state === undefined ? null : ui.text(model.state, SUBTITLE),
    ]),
  ];
  if (model.summary !== undefined) {
    lines.push(ui.text(model.summary, NOTE));
  }
  if (model.reason !== undefined) {
    lines.push(ui.text(model.reason, NOTE));
  }
  if (model.schedule !== undefined) {
    lines.push(scheduleNode(model.schedule, index));
  }
  return ui.col(MODEL, { key: `temporal-model-${index}` }, lines);
}

/** The schedule's lines and, for a dated one, 1.4.0's clock-change note. */
function scheduleNode(schedule: TemporalScheduleView, index: number): UiNode {
  const lines: (UiNode | null)[] = [];
  if (schedule.allWeek !== undefined) {
    lines.push(ui.text(schedule.allWeek, NOTE));
  }
  for (const line of schedule.lines) {
    lines.push(
      ui.row(INTERVAL, { key: `temporal-${line.key}` }, [
        ui.text(line.text, NOTE, { grow: 1 }),
        line.effect === undefined ? null : ui.text(line.effect, NOTE),
      ]),
    );
  }
  if (schedule.clockChange !== undefined) {
    lines.push(ui.text(schedule.clockChange, NOTE));
  }
  return ui.col(SCHEDULE, { key: `temporal-schedule-${index}` }, lines);
}
