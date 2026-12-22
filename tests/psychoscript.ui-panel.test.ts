import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import type { GuiData } from "../src/psychoscript/data/index.js";
import { createDataTokens } from "../src/psychoscript/data/tokens.js";
import type { EmbedFailure, EmbedHostState } from "../src/psychoscript/embed/host.js";
import { createSurface, type Surface } from "../src/psychoscript/ui/surface.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/**
 * The panel's states and the surface's panel actions, drawn without a DOM.
 *
 * The panel is the one place the embedded dashboard's lifecycle becomes words,
 * so what is pinned is the exact notice each state and failure names, and that
 * the narrow notice offers no button the window cannot honour. The surface's
 * reveal is here too: it is the action the strip, the command and the settings
 * page share, and its fallback to the first listed session is what makes it work
 * on the home screen, where nothing is routed.
 */

const HOST_LIBRARY = "@opencode/ui";

/**
 * The host library fixture, plus the one element this file renders that the
 * shared fixture does not name yet: `ui.embed`.
 */
const library = {
  ...hostUi,
  embed: (props: unknown) => ({ kind: "embed", args: [props] }),
};

function installHostLibrary(): () => void {
  const loader = Module as unknown as {
    _load(request: string, parent: unknown, isMain: boolean): unknown;
  };
  const load = loader._load;
  loader._load = function loadOrFixture(request: string, parent: unknown, isMain: boolean) {
    if (request === HOST_LIBRARY) return library;
    return load.call(this, request, parent, isMain);
  };
  return () => {
    loader._load = load;
  };
}

let restoreHostLibrary: () => void;
let renderPanel: typeof import("../src/psychoscript/ui/panel.js").renderPanel;

beforeAll(async () => {
  restoreHostLibrary = installHostLibrary();
  ({ renderPanel } = await import("../src/psychoscript/ui/panel.js"));
});

afterAll(() => {
  restoreHostLibrary();
});

/* The rendered tree --------------------------------------------------------- */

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

/** Every text the tree draws, in order. */
function textsOf(node: unknown): string[] {
  return nodesOf(node, "text").map((text) => String(text.args[0]));
}

/** The label of the one loader in a tree. */
function loaderLabel(node: unknown): string | undefined {
  const loader = nodesOf(node, "loader")[0];
  return (loader?.args[0] as { label?: string } | undefined)?.label;
}

/** The button props in a tree. */
function buttonsOf(node: unknown): Array<{ text?: string; onPress?: () => void }> {
  return nodesOf(node, "button").map(
    (button) => button.args[0] as { text?: string; onPress?: () => void },
  );
}

/* Fakes --------------------------------------------------------------------- */

/** A host whose state the test moves between renders. */
function fakeHost(initial: {
  readonly state?: EmbedHostState;
  readonly failure?: EmbedFailure;
  readonly id?: string;
}) {
  const current = { state: initial.state ?? "loading", failure: initial.failure, id: initial.id };
  const retry = vi.fn();
  const navigate = vi.fn();
  const host = {
    state: () => current.state,
    failure: () => current.failure,
    id: () => current.id,
    retry,
    navigate,
    event: vi.fn(),
    connected: vi.fn(),
    pluginUpdated: vi.fn(),
    dispose: vi.fn(),
  } as unknown as EmbedHost;
  return { host, current, retry, navigate };
}

/** A surface with only what the panel reads. */
function panelSurface(options: {
  readonly embed?: EmbedHost;
  readonly narrow?: boolean;
  readonly openDashboardDialog?: (path?: string) => void;
}): Surface {
  return {
    layout: { Narrow: () => options.narrow ?? false },
    embed: options.embed,
    retry: vi.fn(),
    ...(options.openDashboardDialog === undefined
      ? {}
      : { openDashboardDialog: options.openDashboardDialog }),
  } as unknown as Surface;
}

const VIEW = {
  Handler: (callback: unknown) => callback,
  Memo: (_key: string, _version: unknown, build: () => unknown) => build(),
} as unknown as View;

const PANEL_PROPS = {
  sessionId: "ses_1",
  directory: "/workspace",
  active: true,
  placement: "side",
  width: 520,
  height: 720,
} as unknown as PanelProps;

/* The panel ---------------------------------------------------------------- */

describe("the dashboard panel", () => {
  it("draws the loader while the page is being fetched or built", () => {
    const { host } = fakeHost({ state: "loading" });
    expect(loaderLabel(renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS))).toBe(
      "Opening the dashboard…",
    );
  });

  it("keeps the loader while a retry is pending", () => {
    const { host } = fakeHost({ state: "waiting", failure: "server" });
    expect(loaderLabel(renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS))).toBe(
      "Opening the dashboard…",
    );
  });

  it("draws the page once the host has an id", () => {
    const { host } = fakeHost({ state: "ready", id: "embed-1" });
    const tree = renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS);
    const embed = nodesOf(tree, "embed")[0];
    expect((embed?.args[0] as { embed?: string }).embed).toBe("embed-1");
  });

  it("names the engine when the host has no embed support", () => {
    const { host } = fakeHost({ state: "failed", failure: "unavailable" });
    const texts = textsOf(renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS));
    expect(texts).toContain("Dashboard unavailable");
    expect(texts).toContain("OpenCode's browser engine is not available here.");
  });

  it("names the server when the document could not be read", () => {
    const { host } = fakeHost({ state: "failed", failure: "server" });
    const texts = textsOf(renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS));
    expect(texts).toContain("Dashboard could not be loaded");
    expect(texts).toContain("The plugin's server did not answer.");
  });

  it("asks for a restart when the page speaks another protocol", () => {
    const { host } = fakeHost({ state: "failed", failure: "protocol" });
    const texts = textsOf(renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS));
    expect(texts).toContain("Restart OpenCode");
    expect(texts).toContain("This window and the server run different versions of the plugin.");
  });

  it("retries through the host from the notice's button", () => {
    const { host, retry } = fakeHost({ state: "failed", failure: "server" });
    const button = buttonsOf(renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS))[0];
    expect(button?.text).toBe("Retry");
    button?.onPress?.();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("names the engine when the window has no Embeds service at all", () => {
    const texts = textsOf(renderPanel(panelSurface({}), VIEW, PANEL_PROPS));
    expect(texts).toContain("Dashboard unavailable");
  });

  it("draws the page with no padding around it, and a notice with the body's", () => {
    const { host } = fakeHost({ state: "ready", id: "embed-1" });
    const page = nodesOf(renderPanel(panelSurface({ embed: host }), VIEW, PANEL_PROPS), "col")[0];
    const pageFrame = page.args[0] as { pad?: number; gap?: number; scrollY?: boolean };
    // The page has its own layout: a padded, gapped or scrolling frame around
    // it is a visible gutter and a second padding.
    expect(pageFrame.pad).toBeUndefined();
    expect(pageFrame.gap).toBeUndefined();
    expect(pageFrame.scrollY).toBeUndefined();

    const { host: failed } = fakeHost({ state: "failed", failure: "server" });
    const noticeTree = renderPanel(panelSurface({ embed: failed }), VIEW, PANEL_PROPS);
    const noticeFrame = nodesOf(noticeTree, "col")[0].args[0] as { pad?: number };
    // The notice is text, so it keeps the body's padding.
    expect(noticeFrame.pad).toBe(10);
  });

  it("draws the narrow notice without a button when no dialog exists", () => {
    const { host } = fakeHost({ state: "ready", id: "embed-1" });
    const tree = renderPanel(panelSurface({ embed: host, narrow: true }), VIEW, PANEL_PROPS);
    expect(textsOf(tree)).toContain("Dashboard needs more room");
    expect(textsOf(tree)).toContain("Open it in a dialog, or widen the window.");
    expect(buttonsOf(tree)).toEqual([]);
    expect(nodesOf(tree, "embed")).toEqual([]);
  });

  it("opens the dialog from the narrow notice when the window provides one", () => {
    const open = vi.fn();
    const tree = renderPanel(
      panelSurface({ narrow: true, openDashboardDialog: open }),
      VIEW,
      PANEL_PROPS,
    );
    const button = buttonsOf(tree)[0];
    expect(button?.text).toBe("Open dashboard");
    button?.onPress?.();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

/* The surface's panel actions ----------------------------------------------- */

/** A real surface over fake data and recording host services. */
function createPanelSurface(options: {
  readonly routed?: { id: string } | null;
  readonly listed?: Array<{ id: string }>;
  readonly embed?: EmbedHost;
}) {
  const panels: { panelId: string; sessionId?: string }[] = [];
  const openedTabs: { sessionId: string; focus?: boolean }[] = [];
  const data = {
    tokens: createDataTokens(),
    epoch: createServerEpoch(),
    reads: { read: vi.fn() },
    viewers: {},
    notifications: {},
    onCacheObserver: () => () => {},
    connected: () => true,
    reconnectEpoch: () => 0,
    retry: () => {},
    dispose: () => {},
  } as unknown as GuiData;
  const surface = createSurface({
    data,
    layout: {
      OpenPanel: (panelId: string, panelOptions?: { sessionId?: string }) => {
        panels.push({
          panelId,
          ...(panelOptions?.sessionId === undefined ? {} : { sessionId: panelOptions.sessionId }),
        });
      },
      OpenSettings: () => undefined,
    },
    tabs: {
      Open: (tabOptions: { sessionId: string; focus?: boolean }) => {
        openedTabs.push(tabOptions);
      },
    },
    sessions: {
      Get: () => null,
      List: () => options.listed ?? [],
      Open: () => [],
      Routed: () => options.routed ?? null,
    } as unknown as SessionsService,
    windowOffset: 0,
    warn: () => undefined,
    signal: { Fire: () => undefined },
    ...(options.embed === undefined ? {} : { embed: options.embed }),
  });
  return { surface, panels, openedTabs };
}

describe("the surface's panel actions", () => {
  it("reveals the panel on the routed session", () => {
    const { surface, panels } = createPanelSurface({ routed: { id: "ses_routed" } });
    surface.revealPanel();
    expect(panels).toEqual([{ panelId: "dashboard", sessionId: "ses_routed" }]);
  });

  it("falls back to the first listed session when nothing is routed", () => {
    const { surface, panels } = createPanelSurface({
      routed: null,
      listed: [{ id: "ses_first" }, { id: "ses_second" }],
    });
    surface.revealPanel();
    expect(panels).toEqual([{ panelId: "dashboard", sessionId: "ses_first" }]);
  });

  it("opens a session's page in the panel and tells the page where to go", () => {
    const { host, navigate } = fakeHost({ state: "ready", id: "embed-1" });
    const { surface, panels, openedTabs } = createPanelSurface({ embed: host });

    surface.openSessionPanel("ses_other");

    expect(openedTabs).toEqual([{ sessionId: "ses_other", focus: true }]);
    expect(panels).toEqual([{ panelId: "dashboard", sessionId: "ses_other" }]);
    // The page's own canonical session path, so it parses back to that route.
    expect(navigate).toHaveBeenCalledWith("/session/ses_other");
  });
});
