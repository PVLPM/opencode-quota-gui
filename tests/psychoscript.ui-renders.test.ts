/**
 * The composer pill, rendered without a DOM.
 *
 * A Psychoscript render is a tree of host nodes, so a render is testable with a
 * fake `@opencode/ui` standing in for the host: the modules take that library
 * once, through a bare `require`, which this file provides before importing
 * them. Nothing here mounts, measures or times anything.
 *
 * The regression pinned: the pill asks the host to call it again when the
 * surface redraws: without `Contribution.Refresh` the capsule keeps what it
 * first drew. The settings page's own render lives in
 * `psychoscript.ui-settings.test.ts`.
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
let registerContributions: typeof import("../src/psychoscript/ui/contributions.js").registerContributions;

beforeAll(async () => {
  // The window's build literal, as the Psychoscript Vite build substitutes it.
  // It has to be in place before a module reads the contracts module.
  vi.stubGlobal("__OPENCODE_QUOTA_BUILD_IDENTITY__", { version: "1.5.0", build: "a1b2c3d4e5f6" });
  // The renderers take the host library once, at module scope.
  restoreHostLibrary = installHostLibrary();
  ({ registerContributions } = await import("../src/psychoscript/ui/contributions.js"));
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

/** The settings dialog's host, as the window entry hands it to the contributions. */
function createDashboardDialogStub(): Parameters<
  typeof import("../src/psychoscript/ui/contributions.js").registerContributions
>[3] {
  return { embed: () => undefined, close: () => undefined };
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
  /** The panels registered, with the launcher the host derives its + menu from. */
  const panels: { id: string; title: string; description?: string; launcher?: boolean }[] = [];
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
    AddPanel(spec: (typeof panels)[number]) {
      panels.push(spec);
      return handle("panel");
    },
    AddSettingsPage: () => handle("settings-page"),
    AddDialog: () => handle("dialog"),
    AddCommand: () => handle("command"),
    AddMenuItem(spec: (typeof menuItems)[number]) {
      menuItems.push(spec);
      return handle("menu-item");
    },
  };
  return { ctx, pills, refreshes, disposals, menuItems, panels };
}

describe("the composer pill", () => {
  const pillProps = (sessionId = "ses_root") => ({ sessionId, directory: "/workspace" });

  it("draws v1.4.0's unknown state before any observation, never a placeholder number", async () => {
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(
      host.ctx as never,
      harness.surface,
      createCacheObserverStub(),
      createDashboardDialogStub(),
    );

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
      createDashboardDialogStub(),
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
      createDashboardDialogStub(),
    );

    expect(host.pills[0].show(pillProps())).toMatchObject({
      tone: "danger",
      title: "Selected model differs from the last observed route.",
    });
  });

  it("asks the host to call it again when the surface redraws", async () => {
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(
      host.ctx as never,
      harness.surface,
      createCacheObserverStub(),
      createDashboardDialogStub(),
    );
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
    registerContributions(
      host.ctx as never,
      harness.surface,
      createCacheObserverStub(),
      createDashboardDialogStub(),
    );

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

/* The window's contributions ------------------------------------------------ */

describe("the window's contributions", () => {
  it("offers the panel once, through its own launcher, with no duplicate menu row", () => {
    const harness = createHarness();
    const host = createContributionHost();
    registerContributions(
      host.ctx as never,
      harness.surface,
      createCacheObserverStub(),
      createDashboardDialogStub(),
    );

    // `PanelSpec.launcher` defaults to true, which is the session panel's
    // + menu entry (`opencode.d.ts` PanelSpec.launcher: "Offered in the + menu
    // and the New tab view"). An `AddMenuItem` on `session.panel` drew the same
    // row a second time.
    expect(host.panels.map((panel) => panel.title)).toEqual(["Quota & Usage"]);
    expect(host.panels[0]?.launcher).not.toBe(false);
    expect(host.menuItems).toEqual([]);
  });
});
