/**
 * The Settings › Quota & Analytics page, rendered without a DOM.
 *
 * One row, as 1.4.0 had one search entry: the entry's id has to be the id the
 * row carries, because settings search scrolls to the `ui.settingsRow` whose id
 * it matches, and the row's button is the only way to the full settings view.
 * That view is the embedded dashboard at `/settings`, so what the button asks
 * for is the dialog at that path.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Surface } from "../src/psychoscript/ui/surface.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

const HOST_LIBRARY = "@opencode/ui";

/**
 * Stands the fixture in for the host library while this file runs.
 *
 * A contribution takes `@opencode/ui` through a bare `require`, which the
 * module runner hands to Node, and the package publishes no root export: the
 * host's VM injects the library into the entry it runs. So the one seam a test
 * can use is Node's own loader.
 */
function installHostLibrary(): () => void {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === HOST_LIBRARY) return hostUi;
    return load.call(this, request, parent, isMain);
  };
  return () => {
    loader._load = load;
  };
}

interface FakeNode {
  readonly kind: string;
  readonly args: readonly unknown[];
}

function isNode(value: unknown): value is FakeNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { kind?: unknown }).kind === "string" &&
    Array.isArray((value as { args?: unknown }).args)
  );
}

/** Every node of one kind in a tree, in draw order. */
function nodesOf(node: unknown, kind: string, found: FakeNode[] = []): FakeNode[] {
  if (Array.isArray(node)) {
    for (const child of node) nodesOf(child, kind, found);
    return found;
  }
  if (!isNode(node)) return found;
  if (node.kind === kind) found.push(node);
  for (const arg of node.args) nodesOf(arg, kind, found);
  return found;
}

/** A `View` with no drawing: handlers stay the callbacks they wrap. */
const VIEW = {
  Handler: (callback: unknown) => callback,
} as unknown as View;

let restoreHostLibrary: () => void;
let renderSettingsPage: typeof import("../src/psychoscript/ui/settings-page.js").renderSettingsPage;
let settingsEntries: typeof import("../src/psychoscript/ui/settings-page.js").SETTINGS_ENTRIES;

beforeAll(async () => {
  restoreHostLibrary = installHostLibrary();
  ({ renderSettingsPage, SETTINGS_ENTRIES: settingsEntries } = await import(
    "../src/psychoscript/ui/settings-page.js"
  ));
});

afterAll(() => {
  restoreHostLibrary();
});

/** A surface with only what the settings page reads: the dialog it can open. */
function settingsSurface(open?: (path?: string) => void): Surface {
  return {
    ...(open === undefined ? {} : { openDashboardDialog: open }),
  } as unknown as Surface;
}

describe("the settings page", () => {
  it("gives its one entry an id the drawn row carries", () => {
    expect(settingsEntries).toHaveLength(1);
    renderSettingsPage(settingsSurface(), VIEW);
    const rows = hostUi.recordedSettingsRowIds();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toBe(settingsEntries[0].id);
    expect(rows[0]).toBe("opencode-quota-gui");
  });

  it("hands the host the list itself, with no scroller or growing box around it", () => {
    // Inside the page the host scrolls, such a box has no height and hides the row.
    const page = renderSettingsPage(
      settingsSurface(() => undefined),
      VIEW,
    );
    expect((page as unknown as FakeNode).kind).toBe("settingsList");
  });

  it("keeps the entry's title, description and full keyword set, as 1.4.0's one entry had", () => {
    expect(settingsEntries[0]).toMatchObject({
      title: "Quota & Analytics",
      description: "Shared product settings for quota cards, analytics and the web dashboard",
      keywords:
        "quota providers analytics visibility order temporal pricing web dashboard enabled port",
    });
  });

  it("opens the settings dialog at /settings from its button", () => {
    const open = vi.fn();
    const tree = renderSettingsPage(settingsSurface(open), VIEW);
    const button = nodesOf(tree, "button")[0];
    const props = button?.args[0] as { text?: string; onPress?: () => void };
    expect(props.text).toBe("Open settings");
    props.onPress?.();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("/settings");
  });

  it("offers no button when the window cannot open a dialog", () => {
    const tree = renderSettingsPage(settingsSurface(), VIEW);
    expect(nodesOf(tree, "button")).toEqual([]);
  });
});
