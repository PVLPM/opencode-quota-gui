/**
 * The host's `@opencode/ui`, as a fixture for a DOM-less render test.
 *
 * `@opencode/ui` publishes no root export: the window's VM hands the library to
 * the entry it runs, and a contribution takes it through a bare `require`. A
 * test that renders one therefore cannot resolve the id, so a test replaces
 * Node's own loader for the length of its run — `Module._load` returns this
 * module for `@opencode/ui` — and this module records what a render asked the
 * host to draw. There is no bundler alias behind it: `vitest.config.ts` has none
 * for the id, because the entry's `require` never reaches a resolver.
 *
 * The record starts empty before every test, so a test reads what its own
 * renders drew and not what an earlier one left behind.
 *
 * `virtualList` draws every row it is given, the way the host's own list draws
 * the rows on screen, so a row's node and the `rowVersions` beside it are both
 * inspectable. `settingsRow` records its `id`, which is what settings search
 * matches. `switch` is exported under its keyword name because that is the
 * library's own member name.
 */
import { beforeEach } from "vitest";

/** One node a fake `ui.*` handed back: its kind and the arguments it took. */
export interface RenderedNode {
  readonly kind: string;
  readonly args: readonly unknown[];
}

const settingsRowIds: string[] = [];
const virtualLists: Array<{ readonly count: number; readonly rowVersions?: unknown[] }> = [];

const element =
  (kind: string) =>
  (...args: unknown[]): RenderedNode => ({ kind, args });

export const col = element("col");
export const row = element("row");
export const box = element("box");
export const frame = element("frame");
export const spacer = element("spacer");
export const divider = element("divider");
export const text = element("text");
export const icon = element("icon");
export const pill = element("pill");
export const button = element("button");
export const iconButton = element("iconButton");
export const loader = element("loader");
export const segmented = element("segmented");
export const tooltip = element("tooltip");
export const progressCircle = element("progressCircle");
export const surface = element("surface");
export const settingsList = element("settingsList");

export function settingsRow(props: { readonly id?: string }, control?: unknown): RenderedNode {
  if (typeof props?.id === "string") settingsRowIds.push(props.id);
  return { kind: "settingsRow", args: [props, control] };
}

const switchControl = element("switch");
export { switchControl as switch };

export function virtualList(props: {
  readonly count: number;
  readonly rowVersions?: unknown[];
  readonly renderRow: (index: number) => unknown;
}): RenderedNode {
  virtualLists.push({ count: props.count, rowVersions: props.rowVersions });
  const rows: unknown[] = [];
  for (let index = 0; index < props.count; index += 1) rows.push(props.renderRow(index));
  return { kind: "virtualList", args: [props, rows] };
}

/** Forgets everything a previous render recorded. */
export function resetRecorded(): void {
  settingsRowIds.length = 0;
  virtualLists.length = 0;
}

// A test's own renders are the only ones it reads: the record is emptied before
// each of them, whether or not the test asks for a reset itself.
beforeEach(resetRecorded);

/** Every `ui.settingsRow` id the render recorded, in draw order. */
export function recordedSettingsRowIds(): string[] {
  return [...settingsRowIds];
}

/** The last `ui.virtualList` the render built, with the row versions it was given. */
export function lastVirtualList(): (typeof virtualLists)[number] | undefined {
  return virtualLists[virtualLists.length - 1];
}
