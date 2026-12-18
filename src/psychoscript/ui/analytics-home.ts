/**
 * The Analytics tab's home view: v1.4.0's stacked usage chart, then its projects.
 *
 * v1.4.0's `HomeView` (`74e8fcfd:src/ui/views/home.tsx:127-309`) drew one
 * section per range: the shared stacked usage chart with its two figures, its
 * legend and its per-bucket tooltip, and below it the range's projects with the
 * Activity|Tokens order control. A project row and the chart's hit columns were
 * two views of one selection: a row's pointer emphasised that project in the
 * plot, and the plot's own inspection kept the row emphasised, with a retained
 * id bridging the move between them (`:130-224`).
 *
 * The chart itself is not reimplemented here. `buildUsageStackedChartModel` and
 * `renderUsageStackedSvg` already draw it (`./charts/usage-stacked-chart.ts`),
 * and `createUsageStackedChartView` already owns its figure, its hit columns,
 * its legend and its tooltip (`./charts/usage-stacked-chart-view.ts`). This
 * module builds that chart's input from the home answer, and draws the list the
 * chart is read against.
 *
 * What contract 1.21 cannot carry is v1.4.0's focus half of the emphasis: a node
 * reports its presses and its pointer (`opencode.d.ts:929-940`) but no focus
 * event (`UiBoxProps`, `opencode.d.ts:767-999`), so the row's focus and the
 * chart's focus arms have no event to answer. The pointer arms and the retained
 * hand-off are exactly the ones carried here.
 */
import type {
  HomeSnapshot,
  ProjectActivityRow,
  TokenStack,
  Usage,
  UtcOffsetSpan,
} from "../../contracts/dashboard.js";
import type { ZoneOffset } from "../../shared/date-format.js";
import { formatExactCount } from "../../shared/number-format.js";
import { formatTokenCount, usageChartTitle } from "../../ui/format-no-intl.js";
import {
  createProjectChartComposition,
  type ProjectChartComposition,
} from "../../ui/project-composition.js";
import { SORT_MODES, type SortMode, sortProjectRows } from "../../ui/sorting.js";
import {
  buildUsageStackedChartModel,
  type UsageStackedChartModel,
  type UsageStackedChartPalette,
} from "./charts/usage-stacked-chart.js";
import {
  createUsageStackedChartView,
  type UsageStackedChartView,
} from "./charts/usage-stacked-chart-view.js";
import { HINT, LABEL, MESSAGE, NOTE, PRESSABLE, SECTION, TITLE, VALUE_LINE } from "./design.js";
import { highlightedProjectId, selectedProjectId, type ViewState } from "./state.js";
import type { Surface } from "./surface.js";

const ui: UiLibrary = require("@opencode/ui");

/** The home block: the chart's own rhythm, then the projects (`home.tsx:226-231`). */
const HOME: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 12 });
/** The Projects header: its title, then the order control (`home.tsx:255-261`). */
const PROJECTS_HEAD: UiBoxProps = Object.freeze<UiBoxProps>({
  gap: 8,
  align: "center",
  wrap: true,
});
/**
 * The list's frame: a hairline border, a 5 px corner and no background, which is
 * `.qg-list` (`74e8fcfd:src/ui/styles.css:1203-1210`). `clip` keeps the head's
 * fill inside the corner the way that rule's `overflow: hidden` did.
 */
const PROJECTS_LIST: UiBoxProps = Object.freeze<UiBoxProps>({
  key: "projects",
  gap: 0,
  border: "border-weak",
  radius: 5,
  clip: true,
});
/** The column labels' row: `.qg-list__head`, raised one step (`styles.css:1226-1239`). */
const PROJECTS_COLUMNS: UiBoxProps = Object.freeze<UiBoxProps>({
  key: "projects-columns",
  gap: 12,
  align: "center",
  px: 8,
  py: 4,
  fill: "surface-1",
});
/** One project row: `.qg-list__row`'s own line, full width (`styles.css:1219-1231`). */
const PROJECT_ROW: UiBoxProps = Object.freeze<UiBoxProps>({
  ...PRESSABLE,
  w: "full",
  radius: 0,
});
/** The column labels: 11 px muted figures (`styles.css:1226-1239`). */
const COLUMN_LABEL: UiTextProps = Object.freeze<UiTextProps>({ ...HINT, size: 11 });

/**
 * How far a row the selection is not on recedes.
 *
 * `.qg-list__row[data-dimmed="true"] { opacity: 0.55 }`
 * (`74e8fcfd:src/ui/styles.css:1247-1249`): the active row keeps its ink and
 * every peer fades, so the list reads as one selection rather than a new list.
 */
const DIMMED_OPACITY = 0.55;

/** The order control's own name, as 1.4.0's `aria-label` read it (`sort-control.tsx:15`). */
const PROJECT_SORT_LABEL = "Sort projects";

/**
 * The two orders, with 1.4.0's own words (`74e8fcfd:src/ui/sorting.ts:14-17`).
 *
 * The host's segmented items carry an icon (`opencode.d.ts:2788-2797`) where
 * 1.4.0's control drew text alone; the marks are the panel's existing ones for
 * activity and tokens, so the control stays in the window's icon language.
 */
const PROJECT_SORT_ITEMS: UiSegmentedItem[] = SORT_MODES.map((mode) => ({
  id: mode.value,
  icon: mode.value === "activity" ? "waveform" : "archive",
  label: mode.label,
}));

/**
 * Activity is a timestamp, never a token quantity: zero tokens with activity
 * stays visible (R22, R50).
 *
 * This is v1.4.0's `usageHasActivity` (`74e8fcfd:src/ui/view-model.ts:270-273`),
 * ported rather than imported because that module builds the whole dashboard
 * view model and `src/ui/dashboard-client` comes with it — a module the window's
 * VM has neither `globalThis` nor `Intl` to run (see `./model.ts`, `:285-302`).
 */
function usageHasActivity(usage: Usage): boolean {
  return usage.stepCount > 0 || usage.sessionCount > 0;
}

/**
 * 1.4.0's sentence for a range with no plot (`74e8fcfd:src/ui/view-model.ts:275-280`):
 * recorded activity without tokens is not the same empty state as no activity at
 * all.
 */
function describeEmptyActivity(hasActivity: boolean): string {
  return hasActivity
    ? "No tokens were recorded in this range."
    : "No activity in this range. Widen the range to see earlier sessions.";
}

/** The project a selection names, when the answer still lists it. */
function projectOf(
  snapshot: HomeSnapshot,
  projectId: string | undefined,
): ProjectActivityRow | undefined {
  if (projectId === undefined) return undefined;
  return snapshot.projects.find((row) => row.projectId === projectId);
}

/**
 * One project's aligned share of the range, or nothing when this answer cannot
 * draw one.
 *
 * `createProjectChartComposition` is v1.4.0's own gate
 * (`74e8fcfd:src/ui/project-composition.ts:19-31`): an older payload omits the
 * per-project buckets, and a row whose array does not line up with the chart's
 * buckets keeps its aggregate-only behaviour rather than drawing a share of
 * another bucket.
 */
export function projectCompositionOf(
  snapshot: HomeSnapshot,
  projectId: string | undefined,
): ProjectChartComposition | undefined {
  const project = projectOf(snapshot, projectId);
  return project === undefined ? undefined : createProjectChartComposition(snapshot.usage, project);
}

export interface AnalyticsHomeModelInput {
  snapshot: HomeSnapshot;
  /** The zone the payload dates its buckets in: `offsetFromSpans(usage.utcOffsets)`. */
  zone: ZoneOffset;
  /** The payload's own offset table, when it has one: the exact zone source. */
  utcOffsets?: readonly UtcOffsetSpan[];
  /** The inks the figure is drawn with, resolved for the theme in use. */
  palette: UsageStackedChartPalette;
  /** The list's order, from the view's own state. */
  sort: SortMode;
  /** The project a live source or the hand-off selects, if any. */
  selectedProjectId?: string;
  /** The project a live source names, if any: the row drawn emphasised. */
  liveProjectId?: string;
}

/**
 * The home tab's data: the chart's model and the ordered projects.
 *
 * Pure — no `ui.*`, no clock — so a test can compare the list against 1.4.0's
 * own comparator and the chart against the Analytics builder.
 */
export interface AnalyticsHomeModel {
  /** The chart, or nothing when the range has no bucket to plot (`home.tsx:232-253`). */
  chart?: UsageStackedChartModel;
  /** The heading v1.4.0 drew instead of the chart when it had no bucket (`:235-242`). */
  emptyTitle?: string;
  /** That section's sentence, from `describeEmptyActivity`. */
  emptyMessage?: string;
  /** The range's projects, in the state's own order (`home.tsx:129`). */
  projects: readonly ProjectActivityRow[];
  /** The selected project's aligned share, when one is selected. */
  composition?: ProjectChartComposition;
  /** The project id a row is drawn emphasised for (`home.tsx:275`). */
  highlighted?: string;
}

export function buildAnalyticsHomeModel(input: AnalyticsHomeModelInput): AnalyticsHomeModel {
  const usage = input.snapshot.usage;
  const projects = sortProjectRows([...input.snapshot.projects], input.sort);
  const composition = projectCompositionOf(input.snapshot, input.selectedProjectId);
  if (usage.buckets.length === 0) {
    return {
      emptyTitle: usageChartTitle(usage.bucketUnit),
      emptyMessage: describeEmptyActivity(usageHasActivity(usage)),
      projects,
    };
  }
  const chart = buildUsageStackedChartModel({
    usage,
    zone: input.zone,
    ...(input.utcOffsets === undefined ? {} : { utcOffsets: input.utcOffsets }),
    palette: input.palette,
    // v1.4.0's whole point of the selection: the project's share is drawn over
    // the stack, and its cell is reserved whether or not one is selected
    // (`74e8fcfd:src/ui/components/usage-chart.tsx:196-232`).
    compositionSlot: true,
    ...(composition === undefined ? {} : { composition }),
    key: "analytics-usage",
  });
  return {
    chart,
    projects,
    ...(composition === undefined ? {} : { composition }),
    // v1.4.0 answered no highlight while the composition did not exist, even if
    // the retained id still pointed at a project (`home.tsx:159-162`).
    ...(composition === undefined || input.liveProjectId === undefined
      ? {}
      : { highlighted: input.liveProjectId }),
  };
}

/** The list's own empty sentence, word for word 1.4.0's (`home.tsx:265`). */
const PROJECTS_EMPTY = "No activity in this range. Widen the range to see earlier projects.";

/**
 * The one chart placement the Analytics tab draws, from the window's chart host.
 *
 * The key is the placement (`./charts/chart-host.ts:18-23`): the tab asks for the
 * same view in every frame, and the sweep at a frame's end releases it when the
 * tab is left. The inspection callback is the chart's half of the row↔plot
 * selection (`74e8fcfd:src/ui/components/usage-chart.tsx:470-490`): a bucket's
 * arrival keeps the selected project, and the hit surface's departure releases
 * it.
 */
function analyticsChartView(surface: Surface): UsageStackedChartView | undefined {
  const charts = surface.charts;
  if (charts === undefined) return undefined;
  const host = charts.host<UsageStackedChartView>("usage-stacked", () =>
    createUsageStackedChartView({
      images: charts.images,
      // An inspection moves the tooltip and the composition's highlight, never
      // the image; it is recorded first so the panel's memo version covers it
      // (`./panel.ts`, `panelVersion`), then the frame that shows it is asked for.
      fire: () => {
        charts.noteInteraction();
        charts.fire();
      },
      onInspect: (index) => {
        // A bucket's arrival keeps the selected project (`:470-475`); the hit
        // surface's departure releases every source, as the view's own
        // `onCompositionPointerChange(undefined)` did (`:458-461`, `:201-205`).
        // Leaving one column for the next never reports that departure, so the
        // row and the composition stay drawn while the pointer walks the plot.
        // The chart's dispose lands here too, which is what makes leaving the
        // tab forget a selection the unmounted `HomeView` forgot with it
        // (`74e8fcfd:src/ui/views/home.tsx:133-150`).
        if (index === undefined) {
          surface.clearProjectEmphasis();
          return;
        }
        surface.emphasizeProject("chart", selectedProjectId(surface.state));
      },
    }),
  );
  return host.view("analytics");
}

/** The home tab's chart section, or v1.4.0's empty section when it has none. */
function chartNode(model: AnalyticsHomeModel, chart: UsageStackedChartView | undefined): UiNode {
  if (model.chart !== undefined && chart !== undefined) return chart.render(model.chart);
  if (model.chart === undefined) {
    // `Show when={usage.buckets.length > 0}`'s fallback (`home.tsx:232-243`):
    // a titled section, then the sentence the range's activity earns.
    return ui.col(
      SECTION,
      { key: "analytics-usage-empty", role: "region", label: model.emptyTitle },
      [
        ui.text(model.emptyTitle ?? "", TITLE, { key: "title", role: "heading" }),
        ui.text(model.emptyMessage ?? "", NOTE, { key: "message" }),
      ],
    );
  }
  // A host that exposes no Theme or no Images draws no chart (see `./surface.ts`);
  // the list below is still the answer's, and no figure is invented in its place.
  return ui.col({ key: "analytics-usage-unavailable", gap: 0 }, []);
}

/**
 * One project row.
 *
 * v1.4.0's row was one link: its name, then its compact token count, with the
 * exact count and the name in the link's own titles (`home.tsx:279-300`), and a
 * background plus a peer fade for the selected one
 * (`src/ui/styles.css:1243-1249`). A host row is a pressable box, so the action
 * is named in its accessible label and the pointer's arrival and departure are
 * what emphasise it (`opencode.d.ts:929-940`).
 */
function projectRow(
  surface: Surface,
  view: View,
  project: ProjectActivityRow,
  composable: boolean,
  highlighted: string | undefined,
): UiNode {
  const emphasised = highlighted === project.projectId;
  const dimmed = highlighted !== undefined && !emphasised;
  const tokens = formatTokenCount(project.tokens.total);
  return ui.box(
    {
      ...PROJECT_ROW,
      // `.qg-list__row[data-highlighted="true"]` kept the row's hover fill and
      // gave its peers `opacity: 0.55` (`74e8fcfd:src/ui/styles.css:1243-1249`).
      ...(emphasised ? { fill: "surface-hover" } : {}),
      ...(dimmed ? { opacity: DIMMED_OPACITY } : {}),
    },
    {
      key: project.projectId,
      role: "button",
      // 1.4.0's row was one `<a class="qg-list__row" href=...>`
      // (`74e8fcfd:src/ui/views/home.tsx:279-300`), so Tab reached it and Return
      // opened it. Focus is opt-in (`opencode.d.ts:929-930`); without it this
      // pressable row was skipped by Tab.
      focusable: true,
      label: `${project.name}: ${tokens} tokens. Open this project.`,
      onHover: view.Handler((event: UiEvent) => {
        if (event.entered === false) {
          surface.emphasizeProject("pointer", undefined);
          return;
        }
        // v1.4.0 activated only a project the chart could draw (`home.tsx:164-168,
        // :170-173`): a payload without aligned buckets keeps the row inert.
        if (composable) surface.emphasizeProject("pointer", project.projectId);
      }),
      onPress: view.Handler(() => {
        surface.router.open({ name: "project", projectId: project.projectId });
      }),
    },
    [
      ui.text(project.name, LABEL, {
        key: "name",
        grow: 1,
        truncate: true,
        // `title={project.name}` on the truncated span (`home.tsx:294`).
        help: project.name,
      }),
      ui.text(tokens, VALUE_LINE, {
        key: "tokens",
        // `title={formatExactCount(project.tokens.total)}` (`home.tsx:297`).
        help: formatExactCount(project.tokens.total),
      }),
    ],
  );
}

/** The list: its column labels, then the ordered rows (`home.tsx:268-305`). */
function projectsNode(
  surface: Surface,
  view: View,
  snapshot: HomeSnapshot,
  model: AnalyticsHomeModel,
): UiNode {
  const header = ui.row(PROJECTS_HEAD, { key: "projects-head" }, [
    ui.text("Projects", TITLE, { key: "title", role: "heading", grow: 1 }),
    ui.segmented({
      key: "projects-sort",
      label: PROJECT_SORT_LABEL,
      items: PROJECT_SORT_ITEMS,
      value: surface.state.projectSort,
      onChange: view.Handler((event: UiEvent) => {
        const sort = SORT_MODES.find((mode) => mode.value === event.value)?.value;
        if (sort !== undefined) surface.setProjectSort(sort);
      }),
    }),
  ]);
  if (model.projects.length === 0) {
    // 1.4.0 kept the header, its control included, and replaced only the list
    // (`74e8fcfd:src/ui/views/home.tsx:255-266`).
    return ui.col(SECTION, { key: "analytics-projects", role: "region", label: "Projects" }, [
      header,
      ui.col(MESSAGE, { key: "empty" }, [ui.text(PROJECTS_EMPTY, NOTE)]),
    ]);
  }
  // The rows a payload can draw a share for, decided once instead of once per
  // row: v1.4.0's row activation was a `createProjectChartComposition` call
  // (`74e8fcfd:src/ui/views/home.tsx:139-140`, `:164-168`), and the list asks it
  // in the frame, never in the pointer's.
  const composable = new Set(
    model.projects
      .filter((project) => projectCompositionOf(snapshot, project.projectId) !== undefined)
      .map((project) => project.projectId),
  );
  return ui.col(SECTION, { key: "analytics-projects", role: "region", label: "Projects" }, [
    header,
    ui.col(PROJECTS_LIST, [
      ui.row(PROJECTS_COLUMNS, [
        ui.text("Project", COLUMN_LABEL, { grow: 1 }),
        ui.text("Tokens", COLUMN_LABEL),
      ]),
      ui.virtualList({
        key: "project-list",
        count: model.projects.length,
        estimatedRowHeight: 26,
        // The list's own identity, not the panel's: the panel's version moves on
        // every inspected bucket, and a version the rows share would rebuild all
        // of them for a hover no row changed. The answer's version covers the
        // data the rows' activation depends on; the ids cover the order.
        version: `${surface.reads.home.version()}|${model.projects
          .map((project) => project.projectId)
          .join(",")}`,
        rowVersions: model.projects.map((project) => {
          const highlighted = model.highlighted;
          return `${project.projectId}|${highlighted === project.projectId}|${
            highlighted !== undefined && highlighted !== project.projectId
          }`;
        }),
        rowKey: (index) => model.projects[index].projectId,
        scrollY: false,
        renderRow: (index) => {
          const project = model.projects[index];
          return projectRow(
            surface,
            view,
            project,
            composable.has(project.projectId),
            model.highlighted,
          );
        },
      }),
    ]),
  ]);
}

export interface AnalyticsHomeInput {
  readonly surface: Surface;
  readonly view: View;
  /** The home answer the tab draws: its usage and its projects. */
  readonly snapshot: HomeSnapshot;
}

/**
 * The Analytics tab's home block: the chart, then the projects.
 *
 * It is `HomeView`'s two sections in 1.4.0's order (`74e8fcfd:src/ui/views/home.tsx:226-307`),
 * with the block's pointer departure clearing the selection the way the view's
 * root did (`:226-231`). v1.4.0 also cleared on focus leaving the block and kept
 * the selection while a pointer moved into the chart or a row; the host reports
 * no focus and no departure target (`opencode.d.ts:437-443`), so the block's own
 * pointer departure is the one boundary it has. The retained id bridges a row's
 * departure into the chart and is released by the chart's own departure or by
 * this block's (`./surface.ts`, `emphasizeProject`).
 */
export function analyticsHomeNode(input: AnalyticsHomeInput): UiNode {
  const { surface, view, snapshot } = input;
  const state: ViewState = surface.state;
  const chart = analyticsChartView(surface);
  const model = buildAnalyticsHomeModel({
    snapshot,
    zone: surface.zoneOf(snapshot.usage.utcOffsets),
    ...(snapshot.usage.utcOffsets === undefined ? {} : { utcOffsets: snapshot.usage.utcOffsets }),
    palette:
      surface.charts === undefined
        ? { categories: EMPTY_INKS, rate: "#00000000", grid: "#00000000", axisText: "#00000000" }
        : surface.charts.palette().usageStacked,
    sort: state.projectSort,
    ...(selectedProjectId(state) === undefined
      ? {}
      : { selectedProjectId: selectedProjectId(state) }),
    ...(highlightedProjectId(state) === undefined
      ? {}
      : { liveProjectId: highlightedProjectId(state) }),
  });
  return ui.col(
    {
      ...HOME,
      key: "analytics-home",
      // v1.4.0's root cleared both transient sources when the pointer left the
      // block (`74e8fcfd:src/ui/views/home.tsx:213-217`, `:226-231`).
      onHover: view.Handler((event: UiEvent) => {
        if (event.entered === false) surface.clearProjectEmphasis();
      }),
    },
    [chartNode(model, chart), projectsNode(surface, view, snapshot, model)],
  );
}

/**
 * The palette a chartless host's model is built with.
 *
 * A model is still worth building there because the projects and the list's
 * labels are the answer's; no figure is decoded (`chartNode` draws no surface
 * without a view). The transparent values are never painted.
 */
const EMPTY_INKS: Readonly<Record<keyof TokenStack, string>> = Object.freeze({
  input: "#00000000",
  cacheRead: "#00000000",
  cacheWrite: "#00000000",
  output: "#00000000",
  reasoning: "#00000000",
});
