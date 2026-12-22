/**
 * The composer pill and the settings page, rendered without a DOM.
 *
 * A Psychoscript render is a tree of host nodes, so a render is testable with a
 * fake `@opencode/ui` standing in for the host: the modules take that library
 * once, through a bare `require`, which this file provides before importing
 * them. Nothing here mounts, measures or times anything.
 *
 * The regressions pinned. The settings page's search reveals a row: the host
 * scrolls to the `ui.settingsRow` whose id equals the entry's, so an entry no
 * row carries lands on nothing, and no other surface draws those ids. And the
 * pill asks the host to call it again when the surface redraws: without
 * `Contribution.Refresh` the capsule keeps what it first drew.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { QuotaSnapshot, SettingsSnapshot } from "../src/contracts/dashboard.js";
import { createServerEpoch } from "../src/psychoscript/data/epoch.js";
import { createDataTokens } from "../src/psychoscript/data/tokens.js";
import { createSurface } from "../src/psychoscript/ui/surface.js";
import type { CacheObserverClassification } from "../src/shared/cache-observer.js";
import type {
  CacheObserverModelMismatch,
  CacheObserverRuntime,
} from "../src/shared/cache-observer-runtime.js";
import * as hostUi from "./helpers/psychoscript-ui-fixture.js";

/* The fake view ------------------------------------------------------------- */

/**
 * `View`, minus the drawing: `Memo` keeps one node per key and builds again only
 * when the version differs — the host's rule, and the one under test.
 */
function createFakeView() {
  const memos = new Map<string, { version: unknown; node: unknown; builds: number }>();
  return {
    dark: false,
    reducedMotion: false,
    Memo(key: string, version: unknown, build: () => unknown) {
      const previous = memos.get(key);
      if (previous !== undefined && previous.version === version) return previous.node;
      const node = build();
      memos.set(key, { version, node, builds: (previous?.builds ?? 0) + 1 });
      return node;
    },
    Handler(callback: unknown) {
      return callback;
    },
    versionOf: (key: string) => memos.get(key)?.version,
    buildCount: (key: string) => memos.get(key)?.builds ?? 0,
  };
}

/* Fixtures ------------------------------------------------------------------ */

/**
 * The cards a quota read carries: one provider with a window, one that failed.
 *
 * They are the quota answer's, not the home answer's, because that is where the
 * server puts them: the window's home read fills `providers` with the empty set
 * and the quota read is the one that polls providers.
 */
const QUOTA_CARDS: QuotaSnapshot["providers"]["cards"] = [
  {
    cardId: "github-copilot",
    providerId: "github-copilot",
    providerLabel: "GitHub Copilot",
    labelSource: "provider",
    rows: [
      {
        rowId: "monthly",
        label: "Monthly",
        kind: "percent",
        resultType: "allowance",
        percentRemaining: 62,
        percentUsed: 38,
        countdown: "12d",
        detailRows: [{ label: "Requests", value: "620 of 1000" }],
      },
    ],
    primaryQuotaWindows: [{ rowId: "monthly", slot: 0 }],
    errors: [],
  },
  {
    cardId: "openai",
    providerId: "openai",
    providerLabel: "OpenAI",
    labelSource: "provider",
    rows: [],
    errors: [{ label: "Quota", message: "The plan read timed out." }],
  },
];

/** `1_700_000_000_000` is 2023-11-14T22:13:20Z. */
const POLLED_AT_MS = 1_700_000_000_000;

/** The quota answer the settings page's visibility list counts. */
const QUOTA: QuotaSnapshot = {
  generatedAtMs: POLLED_AT_MS,
  stale: false,
  timeZone: "UTC",
  providers: {
    cards: QUOTA_CARDS,
    enabledProviders: "auto",
    polledAtMs: POLLED_AT_MS,
  },
};

const SETTINGS: SettingsSnapshot = {
  revision: "rev-1",
  pathLabel: "/workspace/settings.json",
  values: {},
  sources: {},
  writable: [],
  dashboard: { port: 0, url: "http://127.0.0.1:0/" },
  visibility: { hiddenCards: [], hiddenRows: [] },
  import: { available: false, issues: [] },
  issues: [],
};

/* The harness --------------------------------------------------------------- */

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

let restoreHostLibrary: () => void;
let renderPanel: typeof import("../src/psychoscript/ui/panel.js").renderPanel;
let registerContributions: typeof import("../src/psychoscript/ui/contributions.js").registerContributions;
let renderSettingsPage: typeof import("../src/psychoscript/ui/settings-page.js").renderSettingsPage;
let settingsEntries: typeof import("../src/psychoscript/ui/settings-page.js").SETTINGS_ENTRIES;

beforeAll(async () => {
  // The window's build literal, as the Psychoscript Vite build substitutes it.
  // It has to be in place before a module reads the contracts module.
  vi.stubGlobal("__OPENCODE_QUOTA_BUILD_IDENTITY__", { version: "1.5.0", build: "a1b2c3d4e5f6" });
  // The renderers take the host library once, at module scope.
  restoreHostLibrary = installHostLibrary();
  ({ renderPanel } = await import("../src/psychoscript/ui/panel.js"));
  ({ registerContributions } = await import("../src/psychoscript/ui/contributions.js"));
  ({ renderSettingsPage, SETTINGS_ENTRIES: settingsEntries } = await import(
    "../src/psychoscript/ui/settings-page.js"
  ));
});

afterAll(() => {
  restoreHostLibrary();
  vi.unstubAllGlobals();
});

/**
 * One surface over a read seam that answers every read a render can make.
 *
 * `settleReads` awaits the promises the render's own `ensure` asked for, so the
 * read settles through its real path — no tick is guessed at. `failing` names
 * the methods the server refuses. Every `OpenPanel` the surface asks for is
 * recorded with the session it named.
 */
function createHarness(
  options: {
    readonly settings?: Partial<SettingsSnapshot>;
    readonly quota?: Partial<QuotaSnapshot>;
    readonly failing?: readonly string[];
  } = {},
) {
  const tokens = createDataTokens();
  const epoch = createServerEpoch();
  const pending: Promise<unknown>[] = [];
  const calls: { method: string; input: unknown }[] = [];
  const refused = new Set(options.failing ?? []);
  const panels: { panelId: string; sessionId?: string }[] = [];
  const openedTabs: { sessionId: string; focus?: boolean }[] = [];

  function answer(method: string): unknown {
    switch (method) {
      case "settings":
        return { ...SETTINGS, ...(options.settings ?? {}) };
      case "quota":
        return { ...QUOTA, ...(options.quota ?? {}) };
      default:
        return undefined;
    }
  }

  const reads = {
    read(method: string, input: unknown) {
      calls.push({ method, input });
      const outcome = refused.has(method)
        ? {
            ok: false as const,
            error: {
              kind: "rejected" as const,
              status: 500,
              message: "The server refused the request.",
            },
          }
        : { ok: true as const, data: answer(method) };
      const settled = Promise.resolve(outcome);
      pending.push(settled);
      return settled;
    },
    watch: () => Promise.resolve({ ok: true as const, data: { active: true } }),
    failure: () => undefined,
  };
  const surface = createSurface({
    data: {
      tokens,
      epoch,
      reads,
      viewers: {},
      notifications: {},
      onCacheObserver: () => () => {},
      connected: () => true,
      reconnectEpoch: () => 0,
      retry: () => {},
      dispose: () => {},
    } as unknown as Parameters<typeof createSurface>[0]["data"],
    layout: {
      // The panel asks whether the window is too narrow to mount an embed
      // (`embeds/poll.rs:69`); this harness draws it at full width.
      Narrow: () => false,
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
      List: () => [],
      Open: () => [],
      Routed: () => null,
    },
    // The zone seam: a fixture that carries no offset table is formatted with the
    // window's own offset, which is what `System.UtcOffset` supplies in production.
    // It is a function of the instant, as `ZoneOffset` allows, because a wall time
    // asks for the offset at the moment it draws.
    windowOffset: () => 0,
    // The render-time clock: the fixture's own quota instant, so a countdown is
    // what the payload describes.
    clock: { now: () => QUOTA.generatedAtMs },
    warn: () => undefined,
    signal: { Fire: () => undefined },
  } as unknown as Parameters<typeof createSurface>[0]);

  return {
    surface,
    view: createFakeView(),
    /** Waits for every read the render asked for, including one a settle starts. */
    async settleReads() {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    },
    /** Every panel the surface opened, in order, with the session it named. */
    panels(): { panelId: string; sessionId?: string }[] {
      return [...panels];
    },
    /** Every tab the surface opened, in order, with its focus request. */
    openedTabs(): { sessionId: string; focus?: boolean }[] {
      return [...openedTabs];
    },
  };
}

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

/** Every pressable node of a tree, with the props it would fire. */
function pressablesOf(node: unknown, found: FakeNode[] = []): FakeNode[] {
  if (Array.isArray(node)) {
    for (const child of node) pressablesOf(child, found);
    return found;
  }
  if (!isNode(node)) return found;
  const props = node.args[1];
  if (
    typeof props === "object" &&
    props !== null &&
    (props as { role?: unknown }).role === "button" &&
    typeof (props as { onPress?: unknown }).onPress === "function"
  ) {
    found.push(node);
  }
  for (const arg of node.args) pressablesOf(arg, found);
  return found;
}

/** The props an `ui.embed` was drawn with. */
const PANEL_PROPS = {
  sessionId: "ses_1",
  directory: "/workspace",
  active: true,
  placement: "side",
  width: 520,
  height: 720,
};

/* The composer pill --------------------------------------------------------- */

/**
 * The window's cache observer, as the pill reads it.
 *
 * The pill is the one contribution that reads a runtime rather than a surface
 * read, so the test hands `registerContributions` this: one value the test sets,
 * the two subscriptions the pill takes, and the seams it asks for. Its readings
 * are the ones v1.4.0's pill drew from (`74e8fcfd:src/native/cache-pill*`).
 */
function createCacheObserverStub(
  state: {
    observed?: CacheObserverClassification;
    status?: "busy" | "idle" | "unknown";
    mismatch?: CacheObserverModelMismatch;
  } = {},
): CacheObserverRuntime {
  return {
    query: () => state.observed,
    subscribe: () => () => {},
    status: () => state.status ?? "idle",
    metadata: () => undefined,
    modelMismatch: () => state.mismatch ?? { status: "unknown" },
    transport: () => ({ rpc: "live", hostEvents: "observed" }),
    subscribeChildren: () => () => {},
    // A resolved history read with nothing in it: the pill says unknown.
    bootstrapHistory: () => Promise.resolve(),
  } as unknown as CacheObserverRuntime;
}

/** One completed call, as the observer classifies it, at `now`. */
function observedCall(now: number, ratio: number): CacheObserverClassification {
  return {
    color: "green",
    reason: "estimated-reuse-within-ttl",
    primaryCacheReadTelemetry: "available",
    primaryCacheReadRatio: { value: ratio, observedAtMs: now - 30_000 },
    ttlEstimate: {
      kind: "configured",
      ttlMs: 300_000,
      source: "Current host settings snapshot",
      reference: "test",
      assumption: "configured window",
      dispatchAtMs: now - 30_000,
      deadlineAtMs: now + 270_000,
    },
  };
}

/**
 * The window a contribution registers on.
 *
 * Every `Add*` returns the handle the host hands back, and the pill's records
 * what was asked of it: `Refresh` is the only way the host is told to call
 * `show` again for a contribution of this kind (`opencode.d.ts:402-403`), and
 * the popover's own body comes back through `renderMenu`.
 */
function createContributionHost() {
  const pills: {
    id: string;
    show: (props: { sessionId: string; directory: string }) => unknown;
    renderMenu?: (view: unknown, props: { sessionId: string; directory: string }) => unknown;
  }[] = [];
  const refreshes: string[] = [];
  const disposals: (() => void)[] = [];
  /** The `session.panel` rows, as the host would run them. */
  const menuItems: { menu: string; id: string; run: (target?: string) => void }[] = [];
  const handle = (kind: string) => ({
    Withdraw: () => undefined,
    Refresh: () => refreshes.push(kind),
  });
  const ctx = {
    /**
     * The host services the contribution reaches by name: the pill's reduced
     * motion preference is `App.ReducedMotion()` (`opencode.d.ts:10191-10194`).
     * The window here never asks for less motion.
     */
    GetService: () => ({ ReducedMotion: () => false }),
    /** The window's disposal edge, which the pill releases its interest on. */
    Disposing: {
      Connect(callback: () => void) {
        disposals.push(callback);
        return { Connected: true, Disconnect: () => undefined };
      },
    },
    AddComposerPill(spec: (typeof pills)[number]) {
      pills.push(spec);
      return handle("pill");
    },
    AddSlot: () => handle("slot"),
    AddPanel: () => handle("panel"),
    AddSettingsPage: () => handle("settings-page"),
    AddCommand: () => handle("command"),
    AddMenuItem(spec: (typeof menuItems)[number]) {
      menuItems.push(spec);
      return handle("menu-item");
    },
  };
  return { ctx, pills, refreshes, disposals, menuItems };
}

describe("the composer pill", () => {
  const pillProps = (sessionId = "ses_root") => ({ sessionId, directory: "/workspace" });

  it("draws v1.4.0's unknown state before any observation, never a placeholder number", async () => {
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(host.ctx as never, harness.surface, createCacheObserverStub());

    // Nothing has answered: the one history read is in flight, as v1.4.0 showed
    // it, and the pill is drawn the whole time (it has no hidden state).
    expect(host.pills[0].show(pillProps())).toEqual({
      label: "TTL — · Cache · Loading…",
      icon: "server",
      title: "TTL — · Cache · Loading…",
    });
    await harness.settleReads();
    expect(host.pills[0].show(pillProps())).toEqual({
      label: "TTL — · Cache unknown",
      icon: "server",
      title: "TTL — · Cache unknown",
    });
  });

  it("draws the observer's share, its reuse word and its tone", () => {
    const now = Date.now();
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(
      host.ctx as never,
      harness.surface,
      createCacheObserverStub({ observed: observedCall(now, 0.987) }),
    );

    expect(host.pills[0].show(pillProps())).toEqual({
      label: "TTL ~4:30 · Cache 98.70% · Hit",
      icon: "server",
      tone: "success",
      title: "TTL ~4:30 · Cache 98.70% · Hit",
    });
    host.pills[0]?.show?.(pillProps());
  });

  it("carries the model-mismatch tone and sentence from the runtime", () => {
    const now = Date.now();
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(
      host.ctx as never,
      harness.surface,
      createCacheObserverStub({
        observed: observedCall(now, 0.8),
        mismatch: {
          status: "mismatched",
          selectedModel: { providerID: "openai", id: "gpt-5" },
          cacheRoute: { providerID: "anthropic", id: "claude-sonnet" },
        },
      }),
    );

    expect(host.pills[0].show(pillProps())).toMatchObject({
      tone: "danger",
      title: "Selected model differs from the last observed route.",
    });
  });

  it("asks the host to call it again when the surface redraws", async () => {
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(host.ctx as never, harness.surface, createCacheObserverStub());
    expect(host.refreshes).toEqual([]);

    // A settle asks for a frame, and the redraw is the one signal the pill can
    // give the host: without `Contribution.Refresh` the capsule keeps what it
    // first drew.
    harness.surface.reads.quota.ensure();
    await harness.settleReads();
    expect(host.refreshes).toEqual(["pill"]);
  });

  it("opens the session a popover row is pressed on, in the panel", () => {
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(host.ctx as never, harness.surface, createCacheObserverStub());

    const menu = host.pills[0].renderMenu?.(harness.view, pillProps("ses_other"));
    const row = pressablesOf(menu).find(
      (node) => (node.args[1] as { key?: string }).key === "body-ses_other",
    );
    if (row === undefined) throw new Error("no session row in the popover");
    (row.args[1] as { onPress: () => void }).onPress();

    // The tab is opened first, with focus, then the panel
    // (`src/psychoscript/ui/surface.ts:355-363`).
    expect(harness.openedTabs()).toEqual([{ sessionId: "ses_other", focus: true }]);
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_other" }]);
  });
});

/* Settings search ----------------------------------------------------------- */

describe("the settings page's search entries", () => {
  /** Renders the page twice: once to ask for the reads, once with the answers. */
  async function render(harness: ReturnType<typeof createHarness>) {
    renderSettingsPage(harness.surface, harness.view);
    await harness.settleReads();
    renderSettingsPage(harness.surface, harness.view);
    return new Set(hostUi.recordedSettingsRowIds());
  }

  function expectEveryEntryRevealed(rendered: Set<string>) {
    for (const entry of settingsEntries) {
      expect(rendered, `settings search entry "${entry.title}" (${entry.id})`).toContain(entry.id);
    }
  }

  it("gives every entry an id some settingsRow carries", async () => {
    expectEveryEntryRevealed(await render(createHarness()));
  });

  it("still carries the visibility entry when no provider card is listed", async () => {
    const harness = createHarness({
      quota: {
        providers: { cards: [], enabledProviders: "auto", polledAtMs: POLLED_AT_MS },
      },
    });
    expectEveryEntryRevealed(await render(harness));
  });

  it("draws none of those rows itself, so the page owns every id", async () => {
    // Visibility and display lived on the settings page and nowhere else in
    // 1.4.0 (`74e8fcfd:src/ui/views/settings.tsx:361-410`); the panel draws the
    // embedded dashboard now, and none of its rows carries a settings id.
    const harness = createHarness();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(hostUi.recordedSettingsRowIds()).toEqual([]);

    // The page draws every entry's row, and no row is drawn twice.
    const rendered = new Set<string>();
    renderSettingsPage(harness.surface, harness.view);
    await harness.settleReads();
    renderSettingsPage(harness.surface, harness.view);
    for (const id of hostUi.recordedSettingsRowIds()) {
      expect(rendered.has(id), `row ${id} drawn twice`).toBe(false);
      rendered.add(id);
    }
    expectEveryEntryRevealed(rendered);
  });

  it("says why the provider list is empty, failed and empty being different facts", async () => {
    /** Every `ui.settingsRow` description in a tree: what a row tells a reader. */
    const rowDescriptions = (tree: unknown): string[] =>
      nodesOf(tree, "settingsRow").map(
        (row) => (row.args[0] as { description?: string }).description ?? "",
      );

    const failed = createHarness({ failing: ["quota"] });
    renderSettingsPage(failed.surface, failed.view);
    await failed.settleReads();
    // The quota read never answered: the list cannot know which cards exist.
    expect(rowDescriptions(renderSettingsPage(failed.surface, failed.view))).toContain(
      "The quota read failed, so no provider card can be listed.",
    );

    const empty = createHarness({
      quota: {
        providers: { cards: [], enabledProviders: "auto", polledAtMs: POLLED_AT_MS },
      },
    });
    renderSettingsPage(empty.surface, empty.view);
    await empty.settleReads();
    const descriptions = rowDescriptions(renderSettingsPage(empty.surface, empty.view));
    // A provider list that really is empty says so, and does not blame the read.
    expect(descriptions).toContain("No provider card to show or hide yet.");
    expect(descriptions).not.toContain("The quota read failed, so no provider card can be listed.");
  });
});
