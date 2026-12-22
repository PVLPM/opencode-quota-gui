import type { JSX } from "solid-js";
import { createMemo, For, Show } from "solid-js";
import type {
  UsageActivityIntervalTotals,
  UsageActivityWindowTotals,
  UsageRangeKey,
  UsageWindowSeries,
} from "../../contracts/usage";
import type { ChartSize } from "../chart-geometry";
import {
  createChartInspection,
  nextInspectionIndex,
  pointerPlotUnitsPerPixel,
  pointerPlotX,
} from "../chart-inspection";
import { createChartLayout, plotInsetStyle } from "../chart-layout";
import {
  formatClock,
  formatDay,
  formatExactCount,
  formatPercent,
  formatPercentExact,
} from "../format";
import { plotRect } from "../plot-rect";
import { quotaSeverity } from "../quota-semantics";
import { chartTooltipStyle, createChartTooltipLayout } from "../tooltip-layout";
import { boundaryEventText } from "../usage-boundary-text";
import { mergeUsageIntervalActivity } from "../usage-chart-activity";
import {
  buildUsageStepGeometry,
  type UsageBoundaryMarker,
  type UsageTimeStep,
} from "../usage-chart-geometry";
import { USAGE_MEASUREMENT_DOT_RADIUS } from "../usage-mark";
import {
  activityCostText,
  activityIntervalTokens,
  activityModelLines,
  activityTokenTotal,
  displayPercent,
  observedChangeText,
  percentModeLabel,
  type QuotaPercentMode,
  USAGE_MONITORED_LEGEND_ID,
  USAGE_MONITORED_LEGEND_TEXT,
  type UsageActivityCardState,
  usageActivityStateText,
  windowHeaderStats,
} from "../usage-model";
import { type UsageRunwayHint, usageRunwayProjection } from "../usage-runway";
import {
  buildUsageChartGrid,
  usageStepNoun,
  usageStepText,
  usageWindowStepRule,
} from "../usage-step-grid";
import { InlineBusy } from "./busy";

/**
 * One compact quota-window plot. The header carries the few numbers the view
 * needs; the chart keeps one continuous line per epoch, one dot per time step
 * that holds a reading, the boundaries and the runway projection. Caveat prose
 * lives in the view's single info popover.
 */
const WINDOW_CHART_SIZE: ChartSize = {
  width: 900,
  height: 132,
  padding: { top: 8, right: 16, bottom: 20, left: 34 },
};

const PERCENT_TICKS = [100, 50, 0] as const;
const AXIS_FRACTIONS = [0, 0.5, 1] as const;
const TIME_ONLY_SPAN_MS = 36 * 60 * 60 * 1_000;
/** A boundary line's hit area on either side, in CSS pixels. */
const MARKER_HIT_PX = 8;

function axisTickLabel(ms: number, span: number, timeZone: string): string {
  return span <= TIME_ONLY_SPAN_MS ? formatClock(ms, timeZone) : formatDay(ms, timeZone);
}

/**
 * The short reason a step carries; never a sentence. A step names the strongest
 * relation that reaches it — a boundary or a conflict ends the honest change it
 * can report, and a monitoring gap says the trajectory in between was not
 * observed — so one look at the tooltip explains why a number is missing.
 */
function stepStateText(step: UsageTimeStep): string | undefined {
  if (step.kind === "observed") return undefined;
  if (step.kind === "unobserved") return "Monitoring gap";
  switch (step.boundary) {
    case "reset":
      return step.boundaryAtMs === undefined ? "Reset time unknown" : "Reset";
    case "replenished":
      return "Replenished";
    case "identity-change":
      return "Identity change";
    default:
      return "Uncertain boundary";
  }
}

export function UsageWindowChart(props: {
  window: UsageWindowSeries;
  accountLabel: string;
  mode: QuotaPercentMode;
  timeZone: string;
  range: UsageRangeKey;
  nowMs: number;
  runway?: UsageRunwayHint;
  headingId: string;
  /** Recorded totals for this window's intervals; absent until the read lands. */
  activityWindow?: UsageActivityWindowTotals;
  activityState: UsageActivityCardState;
  /**
   * The card's own five-hour window, when it reports one. Its recorded sessions
   * are the steps of a longer plot, so a mark there is one session that happened;
   * absent means the fixed five-hour clock steps.
   */
  sessionSource?: UsageWindowSeries;
  /**
   * The card's own weekly window, when it reports one: a history too long for
   * session steps reads in its recorded weeks, else in calendar weeks.
   */
  weekSource?: UsageWindowSeries;
  /** The enrichment is revalidating this window's numbers; keep showing them. */
  activityRefreshing?: boolean;
  /**
   * The numbers on screen are the last known ones: the payload predates this
   * plot (a retained snapshot served at once) or this card's own read could not
   * certify it. They describe this window's last known recorded total, so they
   * stay — marked busy — instead of going blank while the read catches up.
   */
  activityRetained?: boolean;
  /**
   * A global sync that can still complete this card is running: the numbers
   * are in flight and the header marks them busy. A failed sync clears it.
   */
  activitySyncing?: boolean;
  /** The chart read is revalidating the latest balance; keep showing it. */
  percentRefreshing?: boolean;
}): JSX.Element {
  const inspection = createChartInspection();
  const active = inspection.active;
  // The compact height holds at every width: the narrow legacy layout doubled
  // it to 220px, which made the phone view taller than the desktop one.
  const { size, ref } = createChartLayout(WINDOW_CHART_SIZE, {
    narrowHeight: WINDOW_CHART_SIZE.height,
  });

  const latestPoint = () => props.window.points.at(-1);
  const projection = createMemo(() =>
    usageRunwayProjection({
      last: latestPoint(),
      hint: props.runway,
      axis: props.window.axis,
      range: props.range,
      nowMs: props.nowMs,
    }),
  );
  // Current extends its axis to include the projection; every other range draws
  // only one that already fits. History bands still stop at the requested axis
  // end, so future time is not shaded as missing history.
  const renderAxis = createMemo(() => {
    const axis = props.window.axis;
    const projected = projection();
    return projected !== undefined && projected.endMs > axis.endMs
      ? { startMs: axis.startMs, endMs: projected.endMs }
      : axis;
  });
  const axisSpanMs = () => renderAxis().endMs - renderAxis().startMs;

  /**
   * The steps this plot is read in, decided by the window itself: per stored
   * reading on a window of a day or less — the polls are the detail that plot
   * exists to show — then one five-hour session per step on a weekly window and
   * one week on a monthly one, taken from the card's own 5h and weekly windows so
   * the plots line up. Only a row that is not one quota window falls back on the
   * width-driven ladder.
   */
  const grid = createMemo(() =>
    buildUsageChartGrid({
      axis: renderAxis(),
      plotWidth: plotRect(size).width,
      timeZone: props.timeZone,
      rule: usageWindowStepRule(props.window),
      ...(props.sessionSource === undefined ? {} : { sessions: props.sessionSource }),
      ...(props.weekSource === undefined ? {} : { weeks: props.weekSource }),
    }),
  );
  const geometry = createMemo(() => {
    // The dashed line borrows the card's own endpoint: this chart never derives
    // a rate, so the two surfaces cannot disagree about where the burn lands.
    const projected = projection();
    return buildUsageStepGeometry({
      axis: renderAxis(),
      grid: grid(),
      plot: plotRect(size),
      mode: props.mode,
      timeZone: props.timeZone,
      points: props.window.points,
      links: props.window.links,
      intervals: props.window.intervals,
      ...(props.window.conflicts !== undefined ? { conflicts: props.window.conflicts } : {}),
      historyEndMs: props.window.axis.endMs,
      ...(projected === undefined
        ? {}
        : {
            projection: {
              fromMs: latestPoint()?.endMs ?? props.window.axis.startMs,
              fromRemainingPercent: latestPoint()?.remainingPercent ?? 100,
              toMs: projected.endMs,
              toRemainingPercent: projected.toRemainingPercent,
            },
          }),
    });
  });
  /** The window chip uses the Quota severity rule on the used share. */
  const severity = () => {
    const percent = latestPercent();
    if (percent === undefined) return "healthy";
    return quotaSeverity(props.mode === "remaining" ? 100 - percent : percent);
  };
  /**
   * This window only: recorded tokens and their API-equivalent cost summed over
   * the window's own elementary intervals, which never overlap. A card-wide
   * total would be wrong here. `undefined` means the enrichment read has not
   * answered for this window at all, which is not the same as a recorded zero.
   */
  const recordedTotals = createMemo(() => {
    const window = props.activityWindow;
    if (window === undefined) return undefined;
    // Only an interval that still describes the plotted one contributes: a
    // payload whose list shifted since the chart read is not this window's
    // numbers. The two reads carry their own clock, and a finite range clips
    // each interval to `[now - duration, now]`, so an interval at the axis edge
    // legitimately moves by the milliseconds between them: overlapping spans are
    // the same interval, an interval that does not overlap at all is another
    // read's. A dropped interval makes the total a lower bound, and dropping all
    // of them would print no number for a card that recorded plenty.
    //
    // A retained payload is a read from before this plot by definition, so its
    // own intervals are this window's last known totals even where the grid has
    // moved since: every one of them counts, including the whole window when
    // none lines up any more.
    const retained = props.activityRetained === true;
    let matched = 0;
    let tokens = 0;
    let unidentified = 0;
    let cost = 0;
    let priced = false;
    let incomplete = false;
    let upperBound = false;
    for (const entry of window.intervals) {
      const plotted = props.window.intervals[entry.index];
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
    // A payload whose intervals match none of the plotted ones describes another
    // read, not a recorded zero, so it contributes no number at all.
    if (!retained && window.intervals.length > 0 && matched === 0) return undefined;
    return {
      tokens,
      unidentified,
      incomplete: incomplete || (!retained && matched < props.window.intervals.length),
      ...(priced ? { cost } : {}),
      ...(upperBound ? { upperBound } : {}),
    };
  });
  /**
   * The header's right side, one number per entry. Monitored usage comes from
   * the quota history and never waits for enrichment; tokens and cost are
   * appended only once that read has answered for this window, and an absent
   * answer adds no number at all instead of a zero.
   */
  const windowStats = createMemo(() =>
    windowHeaderStats({
      observedBurnPercentPoints: props.window.totals.observedBurnPercentPoints,
      recorded: recordedTotals(),
    }),
  );
  /** The time step the pointer or the keyboard is inspecting. */
  const activeStep = (): UsageTimeStep | undefined => {
    const index = active();
    return index === undefined ? undefined : geometry().timeSteps[index];
  };
  /**
   * The boundary events of each inspection step, so one hover shows every event
   * at that spot: several links, or several source series merged into the same
   * window, all land in one tooltip instead of hiding each other.
   */
  const markersByStep = createMemo(() => {
    const byStep = new Map<number, UsageBoundaryMarker[]>();
    for (const marker of geometry().markers) {
      if (marker.stepIndex === undefined) continue;
      const list = byStep.get(marker.stepIndex);
      if (list === undefined) byStep.set(marker.stepIndex, [marker]);
      else list.push(marker);
    }
    return byStep;
  });
  const activeMarkers = (): readonly UsageBoundaryMarker[] => {
    const index = active();
    return index === undefined ? [] : (markersByStep().get(index) ?? []);
  };
  /**
   * The crosshair sits on the step's own mark. It is read inside the render
   * bindings, not once when the selection first appears: Solid runs a `Show`
   * child untracked, so a local `const x` would freeze at the first inspected
   * step while the pointer kept selecting others.
   */
  const activeX = (): number => {
    const step = activeStep();
    return step === undefined ? 0 : geometry().xForMs(step.anchorMs);
  };

  // Pinned to the plot's top: the readout grows with the events it names, and a
  // centred box would move every line as that height changed between steps.
  const tooltipLayout = createChartTooltipLayout(() => activeX() / size.width, undefined, {
    vertical: "top",
  });
  const tooltipStyle = (): JSX.CSSProperties =>
    chartTooltipStyle(tooltipLayout.position(), { minWidth: 150 });

  const axisTicks = createMemo(() => {
    const { startMs, endMs } = renderAxis();
    const span = endMs - startMs;
    return AXIS_FRACTIONS.map((fraction) => startMs + span * fraction);
  });

  /**
   * Recorded activity of the inspected step: its intervals' totals, summed.
   * Entries are matched by the plotted interval's own bounds first, because the
   * chart and the enrichment are two reads generated moments apart — a list that
   * shifted between them proves nothing about what this step recorded.
   */
  const activeStepActivity = (): UsageActivityIntervalTotals | undefined => {
    const step = activeStep();
    const index = active();
    const window = props.activityWindow;
    if (step === undefined || index === undefined || window === undefined) return undefined;
    const entries: UsageActivityIntervalTotals[] = [];
    for (const ordinal of step.intervalIndexes) {
      const totals = window.intervals.find((entry) => entry.index === ordinal);
      if (totals === undefined) continue;
      const plotted = props.window.intervals[ordinal];
      if (plotted === undefined) continue;
      if (plotted.startMs !== totals.startMs || plotted.endMs !== totals.endMs) continue;
      entries.push(totals);
    }
    return mergeUsageIntervalActivity({ entries, span: step, index });
  };
  const stepHasActivity = (totals: UsageActivityIntervalTotals): boolean =>
    totals.stepCount > 0 || activityTokenTotal(totals.tokens, totals.unidentifiedTokens) > 0;
  /**
   * What the tooltip says when this step matched no interval totals. A state of
   * the read is named; a payload that lists no totals for this window (its row
   * has no verified billing link) says nothing; a payload whose intervals do not
   * match this chart's own is never "no activity", because the mismatch proves
   * nothing about the step.
   */
  const stepActivityNote = (): string | undefined => {
    if (props.activityState !== "recorded") return usageActivityStateText(props.activityState);
    const window = props.activityWindow;
    if (window === undefined || window.intervals.length === 0) return undefined;
    return usageActivityStateText("unavailable");
  };

  const latestRemaining = () => latestPoint()?.remainingPercent;
  const latestPercent = () =>
    latestRemaining() === undefined
      ? undefined
      : displayPercent(latestRemaining() as number, props.mode);
  const latestText = () =>
    latestPercent() === undefined ? "No history" : formatPercent(latestPercent());

  const stateNote = (): string | undefined => {
    const step = activeStep();
    if (step === undefined) return undefined;
    // The named events below already say what ended this step.
    if (step.kind === "boundary" && activeMarkers().length > 0) return undefined;
    return stepStateText(step);
  };

  /** A session, week or month step names what it stands for, then its span. */
  const stepTime = (): string => {
    const step = activeStep();
    if (step === undefined) return "";
    return usageStepText(geometry().stepKind, step, props.timeZone, geometry().timeStepMs);
  };

  const ariaText = (): string => {
    const step = activeStep();
    if (step === undefined) return "No usage measurements in this range";
    const parts = [
      props.window.label,
      usageStepText(geometry().stepKind, step, props.timeZone, geometry().timeStepMs, "long"),
      `${percentModeLabel(props.mode)} ${formatPercentExact(
        displayPercent(step.remainingPercent, props.mode),
      )}`,
    ];
    if (step.burnPercentPoints !== null && step.burnPercentPoints > 0) {
      parts.push(
        `observed change ${observedChangeText(step.burnPercentPoints, props.mode)} of the allowance`,
      );
    }
    for (const marker of activeMarkers()) {
      const event = boundaryEventText(marker, props.timeZone);
      parts.push(
        `${event.title}, ${event.when}${event.detail === undefined ? "" : `, ${event.detail}`}`,
      );
    }
    const note = stateNote();
    if (note !== undefined) parts.push(note);
    else if (activeMarkers().length === 0) parts.push("Observed");
    return parts.join(", ");
  };

  const chartAriaLabel = (): string => {
    const axis = renderAxis();
    const estimate = projection() === undefined ? "" : " An amber dashed line projects runway.";
    const readings = geometry().timeSteps.length;
    const stepping =
      geometry().stepKind === "reading"
        ? `Each of its ${readings} stored ${readings === 1 ? "reading" : "readings"} is its own mark and its own inspection stop`
        : geometry().stepKind === "time"
          ? `The axis steps by ${usageStepNoun(geometry().stepKind, geometry().timeStepMs)}; one dot marks each step's latest stored measurement`
          : `One dot per ${usageStepNoun(geometry().stepKind, geometry().timeStepMs)} marks that step's latest stored measurement`;
    return `${props.accountLabel} ${props.window.label}: ${percentModeLabel(props.mode).toLowerCase()} percent from ${formatDay(axis.startMs, props.timeZone)} to ${formatDay(axis.endMs, props.timeZone)}. ${stepping}, and time outside the stored history stays empty.${estimate}`;
  };

  const pointerAt = (event: PointerEvent): void => {
    const x = pointerPlotX(event, geometry().plot);
    if (x === undefined) return;
    // A boundary line is a hit target of its own: within a few pixels of one,
    // the pointer inspects that event's step instead of the nearest step mark.
    const unitsPerPixel = pointerPlotUnitsPerPixel(event, geometry().plot) ?? 1;
    const markerStep = geometry().markerStepAtX(x, MARKER_HIT_PX * unitsPerPixel);
    inspection.inspectPointer(markerStep ?? geometry().stepAtX(x));
  };

  const keyAt = (event: KeyboardEvent): void => {
    const next = nextInspectionIndex(event, geometry().timeSteps.length, active() ?? 0);
    if (next === undefined) return;
    event.preventDefault();
    inspection.clearPointer();
    inspection.inspectFocus(next);
  };

  return (
    <section class="qg-usage-window" aria-labelledby={props.headingId}>
      <header class="qg-usage-window__head">
        <div class="qg-usage-window__ident">
          <h3 class="qg-usage-window__title" id={props.headingId}>
            {props.window.label}
            <Show when={props.window.measurement === "locally-estimated"}>
              <span
                class="qg-usage-window__estimate-tag"
                title="Locally estimated, not a provider measurement"
              >
                est.
              </span>
            </Show>
          </h3>
          <Show when={latestPercent() !== undefined}>
            {/* The Quota card chip as-is: same classes, same text, same severity colours. */}
            <span
              class="qg-row qg-usage-window__badge"
              data-kind="percent"
              data-severity={severity()}
            >
              <span class="qg-row__value qg-usage-window__value" title="Latest observed balance">
                {latestText()} {percentModeLabel(props.mode).toLowerCase()}
              </span>
              <Show when={props.percentRefreshing === true}>
                <InlineBusy
                  label="Updating the latest observed balance"
                  class="qg-usage-window__busy"
                />
              </Show>
            </span>
          </Show>
        </div>
        <Show when={windowStats()}>
          {(stats) => (
            <span class="qg-usage-window__stats" aria-describedby={USAGE_MONITORED_LEGEND_ID}>
              <For each={stats()}>
                {(part, index) => (
                  <>
                    <Show when={index() > 0}>{" · "}</Show>
                    {/* The first atom is the monitored burn by contract, so the
                        legend's own sentence is its tooltip; no marker glyph is
                        needed to carry a definition the header already names. */}
                    <span
                      class="qg-usage-window__stat"
                      title={index() === 0 ? USAGE_MONITORED_LEGEND_TEXT : undefined}
                    >
                      {part}
                    </span>
                  </>
                )}
              </For>
              <Show when={props.activityRefreshing === true || props.activitySyncing === true}>
                <InlineBusy
                  label="Updating recorded tokens and cost"
                  class="qg-usage-window__busy"
                />
              </Show>
            </span>
          )}
        </Show>
      </header>

      <div
        ref={(element) => {
          ref(element);
          tooltipLayout.chartRef(element);
        }}
        class="qg-chart qg-usage-chart"
        data-usage-latest-x={geometry().latest?.x}
        data-usage-step-ms={geometry().timeStepMs > 0 ? geometry().timeStepMs : undefined}
        data-usage-step-kind={geometry().stepKind}
      >
        <svg
          class="qg-usage-chart__plot"
          viewBox={`0 0 ${size.width} ${size.height}`}
          role="img"
          aria-label={chartAriaLabel()}
        >
          <rect
            class="qg-usage-chart__stage"
            x={geometry().plot.left}
            y={geometry().plot.top}
            width={geometry().plot.width}
            height={geometry().plot.height}
          />

          <For each={PERCENT_TICKS}>
            {(value) => {
              const y = () => geometry().yForPercent(props.mode === "used" ? 100 - value : value);
              return (
                <>
                  <line
                    class="qg-chart__grid-line"
                    x1={geometry().plot.left}
                    x2={geometry().plot.right}
                    y1={y()}
                    y2={y()}
                  />
                  <text
                    class="qg-chart__axis-label"
                    x={geometry().plot.left - 6}
                    y={y() + 3}
                    text-anchor="end"
                  >
                    {value}%
                  </text>
                </>
              );
            }}
          </For>

          <For each={axisTicks()}>
            {(ms) => (
              <text
                class="qg-chart__axis-label"
                x={geometry().xForMs(ms)}
                y={size.height - 6}
                text-anchor="middle"
              >
                {axisTickLabel(ms, axisSpanMs(), props.timeZone)}
              </text>
            )}
          </For>

          <For each={geometry().linePaths}>
            {(path) => <path class="qg-usage-chart__line" d={path} />}
          </For>

          <Show when={geometry().projectionPath}>
            {(path) => <path class="qg-usage-chart__projection" d={path()} />}
          </Show>

          <For each={geometry().markers}>
            {(marker) => (
              <g class="qg-usage-chart__boundary" data-boundary={marker.boundary}>
                <line
                  class="qg-usage-chart__boundary-line"
                  x1={marker.x}
                  x2={marker.x}
                  y1={geometry().plot.top}
                  y2={geometry().plot.bottom}
                />
                <rect
                  class="qg-usage-chart__boundary-mark"
                  x={marker.x - 3}
                  y={geometry().plot.top + 2}
                  width="6"
                  height="6"
                  transform={`rotate(45 ${marker.x} ${geometry().plot.top + 5})`}
                />
              </g>
            )}
          </For>

          {/* Every time step that holds a reading keeps one dot, so a mark says
              how much time it stands for — one reading's own instant on a short
              window, one session or one week on a long one. A reading whose dot
              would touch its neighbour loses only the dot: it stays a hover and
              keyboard stop, and a break keeps its marks even where they crowd.
              Drawn above the line and the projection, below the crosshair. */}
          <For each={geometry().measurementDots}>
            {(dot) => (
              <circle
                class="qg-usage-chart__dot"
                cx={dot.x}
                cy={dot.y}
                r={USAGE_MEASUREMENT_DOT_RADIUS}
              />
            )}
          </For>

          <Show when={activeStep()}>
            {(step) => (
              <>
                <line
                  class="qg-chart__cursor"
                  x1={activeX()}
                  x2={activeX()}
                  y1={geometry().plot.top}
                  y2={geometry().plot.bottom}
                />
                <circle
                  class="qg-usage-chart__active-point"
                  cx={activeX()}
                  cy={geometry().yForPercent(step().remainingPercent)}
                  r="3.4"
                />
              </>
            )}
          </Show>
        </svg>

        <Show when={props.window.points.length === 0}>
          <p class="qg-usage-chart__empty">No history in this range.</p>
        </Show>

        <div
          class="qg-chart__surface"
          role="slider"
          tabIndex={0}
          aria-label={`Inspect ${props.accountLabel} ${props.window.label} usage`}
          aria-orientation="horizontal"
          aria-valuemin={1}
          aria-valuemax={Math.max(1, geometry().timeSteps.length)}
          aria-valuenow={(active() ?? 0) + 1}
          aria-valuetext={ariaText()}
          style={plotInsetStyle(geometry().plot, size)}
          onPointerMove={pointerAt}
          onPointerLeave={inspection.clearPointer}
          onFocus={(event) => inspection.inspectFocus(active() ?? 0, event)}
          onBlur={inspection.clearFocus}
          onKeyDown={keyAt}
        />

        <Show when={activeStep()}>
          {(step) => (
            <output
              ref={tooltipLayout.tooltipRef}
              class="qg-tooltip qg-usage-chart__tooltip"
              style={tooltipStyle()}
            >
              <div class="qg-usage-tooltip__time">{stepTime()}</div>
              <div class="qg-usage-tooltip__row">
                <span>{percentModeLabel(props.mode)}</span>
                <span>
                  {formatPercentExact(displayPercent(step().remainingPercent, props.mode))}
                </span>
              </div>
              <Show when={step().burnPercentPoints !== null && (step().burnPercentPoints ?? 0) > 0}>
                <div class="qg-usage-tooltip__row">
                  <span>Change of allowance</span>
                  <span>{observedChangeText(step().burnPercentPoints as number, props.mode)}</span>
                </div>
              </Show>
              <Show
                when={activeStepActivity()}
                fallback={
                  <Show when={stepActivityNote()}>
                    {(note) => <p class="qg-usage-tooltip__note">{note()}</p>}
                  </Show>
                }
              >
                {(totals) => {
                  // One shape for the step's per-model lines: the heaviest
                  // models, then what the limit left out, then tokens whose
                  // model was never recorded.
                  const lines = () => activityModelLines(totals());
                  return (
                    <Show
                      when={stepHasActivity(totals())}
                      fallback={<p class="qg-usage-tooltip__note">No recorded activity</p>}
                    >
                      <div class="qg-usage-tooltip__row">
                        <span>Recorded tokens</span>
                        <span
                          title={formatExactCount(
                            activityTokenTotal(totals().tokens, totals().unidentifiedTokens),
                          )}
                        >
                          {activityIntervalTokens(totals())}
                        </span>
                      </div>
                      <div class="qg-usage-tooltip__row">
                        <span>API equivalent</span>
                        <span>{activityCostText(totals().tokens, totals().incomplete)}</span>
                      </div>
                      <Show when={lines().models.length > 0}>
                        <div class="qg-usage-tooltip__models">
                          <For each={lines().models}>
                            {(line) => <div class="qg-usage-tooltip__model">{line}</div>}
                          </For>
                        </div>
                      </Show>
                      <Show when={lines().more}>
                        {(more) => <p class="qg-usage-tooltip__note">{more()}</p>}
                      </Show>
                      <Show when={lines().unidentified}>
                        {(line) => <p class="qg-usage-tooltip__note">{line()}</p>}
                      </Show>
                      <Show when={lines().upperBound}>
                        {(note) => <p class="qg-usage-tooltip__note">{note()}</p>}
                      </Show>
                    </Show>
                  );
                }}
              </Show>
              {/* Every event at this spot, in one readout: several links or
                  several merged source series never hide each other. */}
              <Show when={activeMarkers().length > 0}>
                <div class="qg-usage-tooltip__events">
                  <For each={activeMarkers()}>
                    {(marker) => {
                      const text = () => boundaryEventText(marker, props.timeZone);
                      return (
                        <div class="qg-usage-tooltip__event" data-boundary={marker.boundary}>
                          <div class="qg-usage-tooltip__event-head">
                            <span class="qg-usage-tooltip__event-title">{text().title}</span>
                            <span class="qg-usage-tooltip__event-time">{text().when}</span>
                          </div>
                          <Show when={text().detail}>
                            {(detail) => <p class="qg-usage-tooltip__note">{detail()}</p>}
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
              <Show when={stateNote()}>
                {(note) => <p class="qg-usage-tooltip__note">{note()}</p>}
              </Show>
            </output>
          )}
        </Show>
      </div>
    </section>
  );
}
