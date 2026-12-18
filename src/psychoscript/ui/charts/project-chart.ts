/**
 * The project page's chart: the same stacked usage bars under the project's own
 * head, with the session count added to its figures.
 *
 * v1.4.0's Project page (`74e8fcfd:src/ui/views/project.tsx`) drew one header —
 * the project's name, and the worktree label when every root agrees on it
 * (`project.tsx:30-36`) — then the shared `UsageChart` over that project's own
 * `usage`, with a three-figure strip: total tokens, the API-equivalent estimate
 * and the session count (`project.tsx:38-56`). Its roots table below the chart
 * is a list, not a plot, so it stays the panel's own row list.
 *
 * The chart is the Analytics one, so this module reuses
 * `buildUsageStackedChartModel` and `renderUsageStackedChart`: only the page head
 * and the extra figure are new. The worktree rule is copied from the 1.4.0 view
 * because it is a presentation decision that lived in that file, not in a shared
 * helper that outlived it.
 */
import type { ProjectSnapshot, UtcOffsetSpan } from "../../../contracts/dashboard.js";
import type { ZoneOffset } from "../../../shared/date-format.js";
import { formatExactCount } from "../../../shared/number-format.js";
import { HINT, TITLE } from "../design.js";
import {
  buildUsageStackedChartModel,
  type UsageStackedChartModel,
  type UsageStackedChartPalette,
} from "./usage-stacked-chart.js";
import type { UsageStackedChartView } from "./usage-stacked-chart-view.js";

const ui: UiLibrary = require("@opencode/ui");

const PAGE: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6 });
const HEAD: UiBoxProps = Object.freeze<UiBoxProps>({ gap: 6, align: "center", minW: 0 });
const META: UiTextProps = Object.freeze<UiTextProps>({
  size: 11,
  color: "text-weak",
  noWrap: true,
});
const META_LABEL: UiTextProps = Object.freeze<UiTextProps>({ ...HINT, noWrap: true });

export interface ProjectChartModel {
  key: string;
  projectId: string;
  /** The project's own name, as the page head carried it. */
  name: string;
  /** The worktree every root agrees on, when they all agree. */
  worktree?: string;
  /** The stacked usage chart, with the project's session count in its figures. */
  chart: UsageStackedChartModel;
}

export interface ProjectChartInput {
  snapshot: ProjectSnapshot;
  /** The zone the payload dates its buckets in: `offsetFromSpans(snapshot.usage.utcOffsets)`. */
  zone: ZoneOffset;
  /** The payload's own offset table, when it has one: the exact zone source. */
  utcOffsets?: readonly UtcOffsetSpan[];
  /** The inks the figure is drawn with, resolved for the theme in use. */
  palette: UsageStackedChartPalette;
}

/**
 * The worktree label every root agrees on.
 *
 * v1.4.0 showed it only when all roots named the same one
 * (`74e8fcfd:src/ui/views/project.tsx:30-36`); a disagreement names none rather
 * than picking one.
 */
function sharedWorktree(snapshot: ProjectSnapshot): string | undefined {
  const labels = snapshot.roots
    .map((root) => root.worktreeLabel)
    .filter((label): label is string => label !== undefined && label.length > 0);
  if (labels.length === 0) return undefined;
  const [first] = labels;
  return labels.every((label) => label === first) ? first : undefined;
}

/** The project page's data. Pure: the chart is the Analytics builder's answer. */
export function buildProjectChartModel(input: ProjectChartInput): ProjectChartModel {
  const snapshot = input.snapshot;
  const worktree = sharedWorktree(snapshot);
  return {
    key: "project-chart",
    projectId: snapshot.projectId,
    name: snapshot.name,
    ...(worktree === undefined ? {} : { worktree }),
    chart: buildUsageStackedChartModel({
      usage: snapshot.usage,
      zone: input.zone,
      ...(input.utcOffsets === undefined ? {} : { utcOffsets: input.utcOffsets }),
      palette: input.palette,
      key: "project-chart-usage",
      figures: [
        {
          key: "sessions",
          label: "Sessions",
          value: formatExactCount(snapshot.totals.sessionCount),
        },
      ],
      empty: "No activity in this range.",
    }),
  };
}

/**
 * The project page's chart: its head, then the Analytics chart.
 *
 * The head is one row — the name, then the worktree label under its own word —
 * so the two read as one heading on a narrow panel and as a labelled pair on a
 * wide one. The chart is one image per payload, so it is drawn through the view
 * that holds it (`./usage-stacked-chart-view.ts`).
 */
export function renderProjectChart(model: ProjectChartModel, view: UsageStackedChartView): UiNode {
  const head: (UiNode | null)[] = [
    ui.text(model.name, TITLE, { key: "name", role: "heading", grow: 1, truncate: true }),
  ];
  if (model.worktree !== undefined) {
    head.push(ui.text("Worktree", META_LABEL, { key: "worktree-label" }));
    head.push(ui.text(model.worktree, META, { key: "worktree" }));
  }
  return ui.col(PAGE, { key: model.key }, [
    ui.row(HEAD, { key: `${model.key}-head` }, head),
    view.render(model.chart),
  ]);
}
