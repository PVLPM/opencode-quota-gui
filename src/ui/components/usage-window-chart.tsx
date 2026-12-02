import type { JSX } from "solid-js";
import { createMemo, For, Show } from "solid-js";
import type {
  UsageActivityIntervalTotals,
  UsageActivityWindowTotals,
  UsageInterval,
  UsageLink,
  UsageRangeKey,
  UsageWindowSeries,
} from "../../contracts/usage";
import type { ChartSize } from "../chart-geometry";
import { createChartInspection, nextInspectionIndex, pointerPlotX } from "../chart-inspection";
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
import { buildUsageStepGeometry } from "../usage-chart-geometry";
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

/**
 * One compact quota-window plot. The header carries the few numbers the view
 * needs; the chart keeps one continuous line per epoch, a dot on every stored
 * reading, the boundaries and the runway projection. Caveat prose lives in the
 * view's single info popover.
 */
const WINDOW_CHART_SIZE: ChartSize = {
  width: 900,
  height: 132,
  padding: { top: 8, right: 16, bottom: 20, left: 34 },
};

const PERCENT_TICKS = [100, 50, 0] as const;
const AXIS_FRACTIONS = [0, 0.5, 1] as const;
const TIME_ONLY_SPAN_MS = 36 * 60 * 60 * 1_000;

/**
 * A stored reading's mark, in the same chart units as the plot. The inspected
 * point stays clearly larger (r 3.4) so the crosshair never reads as a reading.
 */
const MEASUREMENT_DOT_RADIUS = 2.2;

function axisTickLabel(ms: number, span: number, timeZone: string): string {
  return span <= TIME_ONLY_SPAN_MS ? formatClock(ms, timeZone) : formatDay(ms, timeZone);
}

function inspectionTimes(
  startMs: number,
  endMs: number,
  axisSpanMs: number,
  timeZone: string,
): string {
  const longAxis = axisSpanMs > TIME_ONLY_SPAN_MS;
  const startDay = formatDay(startMs, timeZone);
  const endDay = formatDay(endMs, timeZone);
  const sameClock = formatClock(startMs, timeZone) === formatClock(endMs, timeZone);
  const datePrefix = longAxis || startDay !== endDay;
  const start = `${datePrefix ? `${startDay} ` : ""}${formatClock(startMs, timeZone)}`;
  if (sameClock) return start;
  const end = `${startDay !== endDay ? `${endDay} ` : ""}${formatClock(endMs, timeZone)}`;
  return `${start}–${end}`;
}

/** The short reason a boundary or gap shows; never a sentence. */
function stateLabel(link: UsageLink | undefined): string | undefined {
  if (link?.kind === "unobserved") return "Monitoring gap";
  if (link?.kind !== "boundary") return undefined;
  switch (link.boundary) {
    case "reset":
      return link.atMs === undefined ? "Reset time unknown" : "Reset";
    case "replenished":
      return "Replenished";
    case "identity-change":
      return "Identity change";
    default:
      return "Uncertain boundary";
  }
}

/** The stored interval a pointer or key is inspecting; a measured point otherwise. */
interface ActiveView {
  startMs: number;
  endMs: number;
  remaining: number;
  burnPercentPoints: number | null;
  linkKind: UsageLink["kind"];
  /** Boundary link for this interval, when one exists. */
  link: UsageLink | undefined;
}

function viewFromInterval(interval: UsageInterval, link: UsageLink | undefined): ActiveView {
  return {
    startMs: interval.startMs,
    endMs: interval.endMs,
    remaining: interval.currentRemainingPercent,
    burnPercentPoints: interval.burnPercentPoints,
    linkKind: interval.link,
    link,
  };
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

  const geometry = createMemo(() =>
    buildUsageStepGeometry({
      axis: renderAxis(),
      plot: plotRect(size),
      mode: props.mode,
      points: props.window.points,
      links: props.window.links,
      intervals: props.window.intervals,
      ...(props.window.conflicts !== undefined ? { conflicts: props.window.conflicts } : {}),
      historyEndMs: props.window.axis.endMs,
      ...(projection() === undefined
        ? {}
        : {
            projection: {
              fromMs: latestPoint()?.endMs ?? props.window.axis.startMs,
              fromRemainingPercent: latestPoint()?.remainingPercent ?? 100,
              toMs: projection()?.endMs ?? props.window.axis.endMs,
              ...(projection()?.toRemainingPercent === undefined
                ? {}
                : { toRemainingPercent: projection()?.toRemainingPercent }),
            },
          }),
    }),
  );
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
    // numbers. That is the rule the per-interval tooltip already applies, and a
    // dropped interval makes the total a lower bound rather than a complete sum.
    let matched = 0;
    let tokens = 0;
    let unidentified = 0;
    let cost = 0;
    let priced = false;
    let incomplete = false;
    for (const entry of window.intervals) {
      const plotted = props.window.intervals[entry.index];
      if (plotted !== undefined) {
        if (plotted.startMs !== entry.startMs || plotted.endMs !== entry.endMs) continue;
        matched += 1;
      }
      tokens += entry.tokens.total;
      unidentified += entry.unidentifiedTokens ?? 0;
      incomplete ||= entry.incomplete;
      const usd = entry.tokens.apiEquivalentCostUsd;
      if (typeof usd === "number" && Number.isFinite(usd)) {
        cost += usd;
        priced = true;
      }
    }
    // A payload whose intervals match none of the plotted ones describes another
    // read, not a recorded zero, so it contributes no number at all.
    if (window.intervals.length > 0 && matched === 0) return undefined;
    return {
      tokens,
      unidentified,
      incomplete: incomplete || matched < props.window.intervals.length,
      ...(priced ? { cost } : {}),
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
  const activeUnit = () => {
    const index = active();
    return index === undefined ? undefined : geometry().units[index];
  };
  /**
   * The crosshair sits on the selected unit's measured instant. It is read
   * inside the render bindings, not once when the selection first appears:
   * Solid runs a `Show` child untracked, so a local `const x` would freeze at
   * the first inspected observation while the pointer kept selecting others.
   */
  const activeX = (): number => {
    const unit = activeUnit();
    return unit === undefined ? 0 : geometry().xForMs(unit.anchorMs);
  };

  const activeView = (): ActiveView | undefined => {
    const unit = activeUnit();
    if (unit === undefined) return undefined;
    const interval = props.window.intervals[unit.intervalIndex];
    if (interval !== undefined) {
      return viewFromInterval(interval, props.window.links[interval.fromPoint]);
    }
    const point = props.window.points[unit.intervalIndex];
    if (point !== undefined) {
      return {
        startMs: point.startMs,
        endMs: point.endMs,
        remaining: point.remainingPercent,
        burnPercentPoints: 0,
        linkKind: "observed",
        link: undefined,
      };
    }
    const linkIndex = unit.intervalIndex - props.window.points.length;
    const link = props.window.links[linkIndex];
    const from = props.window.points[linkIndex];
    const to = props.window.points[linkIndex + 1];
    if (link === undefined || from === undefined || to === undefined) return undefined;
    return {
      startMs: Math.max(from.endMs, props.window.axis.startMs),
      endMs: Math.min(to.startMs, props.window.axis.endMs),
      remaining: to.remainingPercent,
      burnPercentPoints:
        link.kind === "boundary" ? null : Math.max(0, from.remainingPercent - to.remainingPercent),
      linkKind: link.kind,
      link,
    };
  };

  const tooltipLayout = createChartTooltipLayout(
    () => {
      const unit = activeUnit();
      if (unit === undefined) return 0;
      return geometry().xForMs(unit.anchorMs) / size.width;
    },
    undefined,
    () => {
      const view = activeView();
      return view === undefined ? 0 : geometry().yForPercent(view.remaining);
    },
  );
  const tooltipStyle = (): JSX.CSSProperties =>
    chartTooltipStyle(tooltipLayout.position(), { minWidth: 150 });

  const axisTicks = createMemo(() => {
    const { startMs, endMs } = renderAxis();
    const span = endMs - startMs;
    return AXIS_FRACTIONS.map((fraction) => startMs + span * fraction);
  });

  /**
   * Recorded tokens for the inspected interval, read from the separate
   * enrichment payload by ordinal. The boundaries must match this chart's own
   * interval: a list that shifted between the two reads is never presented as
   * this interval's tokens.
   */
  const activeIntervalActivity = (): UsageActivityIntervalTotals | undefined => {
    const unit = activeUnit();
    const view = activeView();
    const window = props.activityWindow;
    if (unit === undefined || view === undefined || window === undefined) return undefined;
    const totals = window.intervals.find((entry) => entry.index === unit.intervalIndex);
    if (totals === undefined) return undefined;
    return totals.startMs === view.startMs && totals.endMs === view.endMs ? totals : undefined;
  };
  const activeIntervalHasActivity = (totals: UsageActivityIntervalTotals): boolean =>
    totals.stepCount > 0 || activityTokenTotal(totals.tokens, totals.unidentifiedTokens) > 0;
  /**
   * What the tooltip says when it has no matching interval totals. A state of
   * the read is named; a payload that lists no totals for this window (its row
   * has no verified billing link) says nothing; a payload whose interval does
   * not match this chart's own is never "no activity", because the mismatch
   * proves nothing about the interval.
   */
  const activityNote = (): string | undefined => {
    if (props.activityState !== "recorded") return usageActivityStateText(props.activityState);
    return props.activityWindow === undefined ? undefined : usageActivityStateText("unavailable");
  };

  const latestRemaining = () => latestPoint()?.remainingPercent;
  const latestPercent = () =>
    latestRemaining() === undefined
      ? undefined
      : displayPercent(latestRemaining() as number, props.mode);
  const latestText = () =>
    latestPercent() === undefined ? "No history" : formatPercent(latestPercent());

  const stateNote = (): string | undefined => {
    const view = activeView();
    if (view === undefined || view.linkKind === "observed") return undefined;
    return stateLabel(view.link);
  };

  const intervalTime = (): string => {
    const view = activeView();
    return view === undefined
      ? ""
      : inspectionTimes(view.startMs, view.endMs, axisSpanMs(), props.timeZone);
  };

  const ariaText = (): string => {
    const view = activeView();
    const unit = activeUnit();
    if (view === undefined || unit === undefined) return "No usage intervals in this range";
    const parts = [
      props.window.label,
      inspectionTimes(view.startMs, view.endMs, axisSpanMs(), props.timeZone),
      `${percentModeLabel(props.mode)} ${formatPercentExact(displayPercent(view.remaining, props.mode))}`,
    ];
    if (view.burnPercentPoints !== null && view.burnPercentPoints > 0) {
      parts.push(
        `observed change ${observedChangeText(view.burnPercentPoints, props.mode)} of the allowance`,
      );
    }
    const note = stateNote();
    parts.push(note ?? "Observed");
    return parts.join(", ");
  };

  const chartAriaLabel = (): string => {
    const axis = renderAxis();
    const estimate = projection() === undefined ? "" : " An amber dashed line projects runway.";
    return `${props.accountLabel} ${props.window.label}: ${percentModeLabel(props.mode).toLowerCase()} percent from ${formatDay(axis.startMs, props.timeZone)} to ${formatDay(axis.endMs, props.timeZone)}. Dots mark each stored measurement; time outside the stored history stays empty.${estimate}`;
  };

  const pointerAt = (event: PointerEvent): void => {
    const x = pointerPlotX(event, geometry().plot);
    if (x === undefined) return;
    inspection.inspectPointer(geometry().unitAtX(x));
  };

  const keyAt = (event: KeyboardEvent): void => {
    const next = nextInspectionIndex(event, geometry().units.length, active() ?? 0);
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

          {/* Every stored reading keeps a dot, so the curve never implies a
              measurement it does not have. Drawn above the line and the
              projection, below the crosshair. */}
          <For each={geometry().measurementDots}>
            {(dot) => (
              <circle
                class="qg-usage-chart__dot"
                cx={dot.x}
                cy={dot.y}
                r={MEASUREMENT_DOT_RADIUS}
              />
            )}
          </For>

          <Show when={activeView()}>
            {(view) => (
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
                  cy={geometry().yForPercent(view().remaining)}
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
          aria-valuemax={Math.max(1, geometry().units.length)}
          aria-valuenow={(active() ?? 0) + 1}
          aria-valuetext={ariaText()}
          style={plotInsetStyle(geometry().plot, size)}
          onPointerMove={pointerAt}
          onPointerLeave={inspection.clearPointer}
          onFocus={() => inspection.inspectFocus(active() ?? 0)}
          onBlur={inspection.clearFocus}
          onKeyDown={keyAt}
        />

        <Show when={activeView()}>
          {(view) => (
            <output
              ref={tooltipLayout.tooltipRef}
              class="qg-tooltip qg-usage-chart__tooltip"
              style={tooltipStyle()}
            >
              <div class="qg-usage-tooltip__time">{intervalTime()}</div>
              <div class="qg-usage-tooltip__row">
                <span>{percentModeLabel(props.mode)}</span>
                <span>{formatPercentExact(displayPercent(view().remaining, props.mode))}</span>
              </div>
              <Show when={view().burnPercentPoints !== null && (view().burnPercentPoints ?? 0) > 0}>
                <div class="qg-usage-tooltip__row">
                  <span>Change of allowance</span>
                  <span>{observedChangeText(view().burnPercentPoints as number, props.mode)}</span>
                </div>
              </Show>
              <Show
                when={activeIntervalActivity()}
                fallback={
                  <Show when={activityNote()}>
                    {(note) => <p class="qg-usage-tooltip__note">{note()}</p>}
                  </Show>
                }
              >
                {(totals) => {
                  // One shape for the interval's per-model lines: the heaviest
                  // models, then what the limit left out, then tokens whose
                  // model was never recorded.
                  const lines = () => activityModelLines(totals());
                  return (
                    <Show
                      when={activeIntervalHasActivity(totals())}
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
                    </Show>
                  );
                }}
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
