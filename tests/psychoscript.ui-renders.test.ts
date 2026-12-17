/**
 * The panel and the settings page, rendered without a DOM.
 *
 * A Psychoscript render is a tree of host nodes, so a render is testable with a
 * fake `@opencode/ui` standing in for the host: the modules take that library
 * once, through a bare `require`, which this file provides before importing
 * them. Nothing here mounts, measures or times anything.
 *
 * The regressions pinned. The panel memo rebuilds on the version string the
 * host compares, and the row a press opens is not part of any read: without the
 * view's own revision a click resolved to a subtree the host kept, so the click
 * was invisible. A write's failure is driven through `surface.patch` and the
 * read seam the way the window drives it, so the redraw the settle asks for is
 * what carries the sentence to a frame — assigning the write's state by hand
 * left that redraw untested. The settings page's search reveals a row: the host
 * scrolls to the `ui.settingsRow` whose id equals the entry's, so an entry no
 * row carries lands on nothing, and the panel's own rows carry ids of their own
 * so the same search cannot land on two of them. The tabs added after the
 * panel's first shape — Analytics, Models and the project › session › activity
 * drilldown — draw their own answers, walk their own levels, and follow the
 * topic that invalidates each of them. And the states a reader has to be able
 * to tell apart say what they are: one announcement of a read in flight, the
 * mark a failed strip draws opening its own session, and a provider list that
 * says whether it is empty or unreadable.
 */
import Module from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  AnalyticsGroupSnapshot,
  CostedTokens,
  HomeSnapshot,
  ProjectSnapshot,
  QuotaSnapshot,
  SessionSnapshot,
  SettingsSnapshot,
} from "../src/contracts/dashboard.js";
import type { UsageActivitySnapshot } from "../src/contracts/usage.js";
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
 * (`src/gui/sources.ts` — `cards: []`, `enabledProviders: []`) and the quota
 * read is the one that polls providers. A home fixture that carried cards made
 * the panel's old home-sourced Quota tab look right in a test and empty in the
 * window.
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

const HOME: HomeSnapshot = {
  generatedAtMs: 1_700_000_000_000,
  range: "7d",
  stale: false,
  providers: {
    polledAtMs: 1_700_000_000_000,
    enabledProviders: [],
    cards: [],
  },
  usage: {
    range: "7d",
    window: { startMs: 1_699_000_000_000, endMs: 1_700_000_000_000 },
    bucketUnit: "day",
    timeZone: "UTC",
    buckets: [],
    totals: {
      total: 1000,
      input: 400,
      output: 600,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      apiEquivalentCostUsd: 0.25,
      unpricedTokens: 0,
      unknownTokens: 0,
    },
    stepCount: 2,
    sessionCount: 1,
    stale: false,
  },
  projects: [],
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

/** The row key the fake panel draws: `<cardId>|<rowId>`. */
const OPEN_ROW = "github-copilot|monthly";

/** What the surface says when a settings write the server refused comes back. */
const FAILED_WRITE = "The settings file did not accept the change.";

/** A recorded total, priced, with nothing excluded. */
function tokens(total: number, cost: number): CostedTokens {
  return {
    total,
    input: Math.round(total / 2),
    output: Math.round(total / 2),
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    apiEquivalentCostUsd: cost,
    unpricedTokens: 0,
    unknownTokens: 0,
  };
}

/** One grouped bucket boundary, shared by every row and series. */
const BOUNDARY = { startMs: 1_699_900_000_000, endMs: 1_700_000_000_000 };
/** One usage bucket: the same boundary with the tokens recorded inside it. */
const BUCKET = { ...BOUNDARY, tokens: tokens(1200, 0.2) };

/** The project the home answer lists, which the drilldown opens. */
const PROJECT_ACTIVITY = {
  projectId: "proj_1",
  name: "Quota GUI",
  tokens: tokens(1200, 0.2),
  rootSessionCount: 1,
  latestActivityAtMs: 1_699_900_000_000,
};

/** The provider grouping: two providers, each with the model billed to it. */
const GROUPS_PROVIDER: AnalyticsGroupSnapshot = {
  dimension: "provider",
  range: "7d",
  window: { sinceMs: 1_699_000_000_000, untilMs: 1_700_000_000_000 },
  bucketUnit: "day",
  timeZone: "UTC",
  buckets: [BOUNDARY],
  totals: tokens(3000, 0.5),
  sessionCount: 3,
  stepCount: 9,
  rows: [
    {
      identity: { kind: "known", id: "openai" },
      tokens: tokens(2000, 0.4),
      sessionCount: 2,
      stepCount: 6,
      children: [
        {
          identity: { kind: "known", id: "gpt-5" },
          tokens: tokens(2000, 0.4),
          sessionCount: 2,
          stepCount: 6,
          children: [],
        },
      ],
    },
    {
      identity: { kind: "known", id: "anthropic" },
      tokens: tokens(1000, 0.1),
      sessionCount: 1,
      stepCount: 3,
      children: [
        {
          identity: { kind: "known", id: "claude-sonnet" },
          tokens: tokens(1000, 0.1),
          sessionCount: 1,
          stepCount: 3,
          children: [],
        },
      ],
    },
  ],
  series: [],
  stale: false,
};

/** The model grouping: the same steps, ranked the other way round. */
const GROUPS_MODEL: AnalyticsGroupSnapshot = {
  ...GROUPS_PROVIDER,
  dimension: "model",
  rows: [
    {
      identity: { kind: "known", id: "claude-sonnet" },
      tokens: tokens(1000, 4),
      sessionCount: 1,
      stepCount: 3,
      children: [],
    },
    {
      identity: { kind: "known", id: "gpt-5" },
      tokens: tokens(2000, 0.4),
      sessionCount: 2,
      stepCount: 6,
      children: [],
    },
  ],
};

const PROJECT: ProjectSnapshot = {
  projectId: "proj_1",
  name: "Quota GUI",
  range: "7d",
  window: { sinceMs: 1_699_000_000_000, untilMs: 1_700_000_000_000 },
  roots: [
    {
      sessionId: "ses_root",
      title: "Root session",
      worktreeLabel: "main",
      tokens: tokens(1200, 0.2),
      latestActivityAtMs: 1_699_900_000_000,
    },
  ],
  totals: { ...tokens(1200, 0.2), sessionCount: 1 },
  usage: {
    range: "7d",
    window: { sinceMs: 1_699_000_000_000, untilMs: 1_700_000_000_000 },
    bucketUnit: "day",
    timeZone: "UTC",
    buckets: [BUCKET],
    totals: tokens(1200, 0.2),
    stepCount: 3,
    sessionCount: 1,
    stale: false,
  },
  stale: false,
};

const SESSION: SessionSnapshot = {
  focusSessionId: "ses_root",
  timeZone: "UTC",
  projectId: "proj_1",
  projectName: "Quota GUI",
  breadcrumbs: [{ sessionId: "ses_root", title: "Root session", isFocus: true }],
  nodes: [
    {
      sessionId: "ses_root",
      title: "Root session",
      agent: "build",
      depth: 0,
      childIds: [],
      ownTokens: tokens(1200, 0.2),
      subtreeTokens: tokens(1200, 0.2),
      stepCount: 3,
      subtreeNodeCount: 1,
      latestActivityAtMs: 1_699_900_000_000,
      models: [{ providerId: "openai", modelId: "gpt-5" }],
    },
  ],
  steps: [],
  compactionMarkers: [],
  ownSummary: { ...tokens(1200, 0.2), stepCount: 3 },
  treeTotals: tokens(1200, 0.2),
  stepSemantics: "One step is one completed assistant message.",
};

const ACTIVITY: UsageActivitySnapshot = {
  generatedAtMs: 1_700_000_000_000,
  range: "7d",
  timeZone: "UTC",
  span: { startMs: 1_699_000_000_000, endMs: 1_700_000_000_000 },
  accounts: [
    {
      accountKey: "openai",
      providerId: "openai",
      state: "recorded",
      scope: "account",
      sources: ["opencode"],
      tokens: tokens(800, 0.2),
      stepCount: 2,
      incomplete: false,
      models: [{ modelId: "gpt-5", providerId: "openai", tokens: tokens(800, 0.2), stepCount: 2 }],
      windows: [],
    },
  ],
  imports: [],
  importedActivity: [],
};

/** The quota answer the session header draws and the panel's tab lists. */
const QUOTA: QuotaSnapshot = {
  generatedAtMs: 1_700_000_000_000,
  stale: false,
  timeZone: "UTC",
  providers: {
    cards: QUOTA_CARDS,
    enabledProviders: "auto",
    polledAtMs: 1_700_000_000_000,
  },
  temporal: {
    generatedAtMs: 1_700_000_000_000,
    snapshot: { revision: "pinned-1", generatedAtMs: 1_700_000_000_000 },
    providers: [
      {
        providerId: "openai",
        providerLabel: "OpenAI",
        discovered: true,
        phase: "peak",
        models: [
          {
            modelId: "gpt-5",
            state: "peak",
            nextChangeAtMs: 1_700_003_600_000,
            intervals: [],
          },
        ],
        holidays: [],
      },
      {
        providerId: "zai",
        providerLabel: "Z.ai",
        discovered: true,
        phase: "offpeak",
        models: [{ modelId: "glm-4.6", state: "offpeak", intervals: [] }],
        holidays: [],
      },
    ],
  },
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
let panelVersion: typeof import("../src/psychoscript/ui/panel.js").panelVersion;
let registerContributions: typeof import("../src/psychoscript/ui/contributions.js").registerContributions;
let renderSessionHeader: typeof import("../src/psychoscript/ui/session-header.js").renderSessionHeader;
let renderSettingsPage: typeof import("../src/psychoscript/ui/settings-page.js").renderSettingsPage;
let settingsEntries: typeof import("../src/psychoscript/ui/settings-page.js").SETTINGS_ENTRIES;

beforeAll(async () => {
  // The renderers take the host library once, at module scope.
  restoreHostLibrary = installHostLibrary();
  ({ renderPanel, panelVersion } = await import("../src/psychoscript/ui/panel.js"));
  ({ registerContributions } = await import("../src/psychoscript/ui/contributions.js"));
  ({ renderSessionHeader } = await import("../src/psychoscript/ui/session-header.js"));
  ({ renderSettingsPage, SETTINGS_ENTRIES: settingsEntries } = await import(
    "../src/psychoscript/ui/settings-page.js"
  ));
});

afterAll(() => {
  restoreHostLibrary();
});

/**
 * One surface over a read seam that answers every read a render can make.
 *
 * `settle` awaits the promises the render's own `ensure` asked for, so the read
 * settles through its real path — no tick is guessed at. Each request is
 * recorded with its method and input, which is how a test says which answer a
 * topic invalidated and which one it left alone. `failing` names the methods
 * the server refuses, and `failingAfterFirstAnswer` the methods it refuses only
 * once they have answered — a refresh that did not land, whose first answer the
 * read keeps (`src/psychoscript/ui/state.ts:112-120`). Every `OpenPanel` the
 * surface asks for is recorded with the session it named.
 */
function createHarness(
  home: Partial<HomeSnapshot> = {},
  settings: Partial<SettingsSnapshot> = {},
  options: {
    readonly failing?: readonly string[];
    /** Refused from the second request on: the answer stays, the failure is set. */
    readonly failingAfterFirstAnswer?: readonly string[];
    readonly routed?: string;
    readonly session?: Partial<SessionSnapshot>;
    /** `System.UtcOffset`: the fallback a payload without a table falls back to. */
    readonly windowOffset?: number;
    readonly quota?: Partial<QuotaSnapshot>;
  } = {},
) {
  const tokens = createDataTokens();
  const epoch = createServerEpoch();
  const pending: Promise<unknown>[] = [];
  const calls: { method: string; input: unknown }[] = [];
  const refused = new Set(options.failing ?? []);
  const refusedAfterAnswer = new Set(options.failingAfterFirstAnswer ?? []);
  const answered = new Set<string>();
  const panels: { panelId: string; sessionId?: string }[] = [];
  const warnings: string[] = [];
  let redraws = 0;

  function answer(method: string, input: unknown): unknown {
    switch (method) {
      case "home":
        return { ...HOME, ...home };
      case "settings":
        return { ...SETTINGS, ...settings };
      case "quota":
        return { ...QUOTA, ...(options.quota ?? {}) };
      case "groups":
        return (input as { dimension?: string }).dimension === "model"
          ? GROUPS_MODEL
          : GROUPS_PROVIDER;
      case "project":
        return PROJECT;
      case "session":
        return { ...SESSION, ...(options.session ?? {}) };
      case "usageActivity":
        return ACTIVITY;
      default:
        return undefined;
    }
  }

  const reads = {
    read(method: string, input: unknown) {
      calls.push({ method, input });
      const refuse =
        refused.has(method) || (refusedAfterAnswer.has(method) && answered.has(method));
      if (!refuse) answered.add(method);
      const settled = Promise.resolve(
        refuse
          ? {
              ok: false as const,
              error: {
                kind: "rejected" as const,
                status: 500,
                message: "The server refused the request.",
              },
            }
          : { ok: true as const, data: answer(method, input) },
      );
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
      retry: () => {},
      dispose: () => {},
    } as unknown as Parameters<typeof createSurface>[0]["data"],
    layout: {
      OpenPanel: (panelId: string, panelOptions?: { sessionId?: string }) => {
        panels.push({
          panelId,
          ...(panelOptions?.sessionId === undefined ? {} : { sessionId: panelOptions.sessionId }),
        });
      },
      OpenSettings: () => {},
    },
    tabs: { Open: () => {} },
    sessions: {
      Get: () => null,
      List: () => [],
      Open: () => [],
      Routed: () => (options.routed === undefined ? null : { id: options.routed }),
    },
    // The zone seam: a fixture that carries no offset table is formatted with the
    // window's own offset, which is what `System.UtcOffset` supplies in production.
    windowOffset: () => options.windowOffset ?? 0,
    warn: (message: string) => {
      warnings.push(message);
    },
    signal: {
      Fire: () => {
        redraws += 1;
      },
    },
  } as unknown as Parameters<typeof createSurface>[0]);

  return {
    surface,
    view: createFakeView(),
    tokens,
    /** Waits for every read the render asked for, including one a settle starts. */
    async settleReads() {
      while (pending.length > 0) await Promise.all(pending.splice(0));
    },
    /** Every request made so far, as `method` or `method:input` strings. */
    requests(): string[] {
      return calls.map((call) =>
        call.input === undefined ? call.method : `${call.method}:${JSON.stringify(call.input)}`,
      );
    },
    /** How many requests this method took. */
    countOf(method: string): number {
      return calls.filter((call) => call.method === method).length;
    },
    forgetRequests(): void {
      calls.length = 0;
    },
    /** How many times the surface asked the window to draw again. */
    redraws(): number {
      return redraws;
    },
    forgetRedraws(): void {
      redraws = 0;
    },
    /** Every panel the surface opened, in order, with the session it named. */
    panels(): { panelId: string; sessionId?: string }[] {
      return [...panels];
    },
    /** Every line the surface asked the plugin console to record. */
    warnings(): string[] {
      return [...warnings];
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

/** Every `ui.text` string in a tree, in draw order. */
function textsOf(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, found);
    return found;
  }
  if (!isNode(node)) return found;
  if (node.kind === "text" && typeof node.args[0] === "string") found.push(node.args[0]);
  for (const arg of node.args) textsOf(arg, found);
  return found;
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

/** The pressable whose accessible name contains `text`. */
function pressableNamed(tree: unknown, text: string): FakeNode {
  const match = pressablesOf(tree).find((node) => {
    const label = (node.args[1] as { label?: string }).label ?? "";
    return label.includes(text);
  });
  if (match === undefined) throw new Error(`no pressable named "${text}" in the rendered tree`);
  return match;
}

function press(tree: unknown, text: string): void {
  const node = pressableNamed(tree, text);
  const props = node.args[1] as { onPress: () => void };
  props.onPress();
}

/** A tree's shape: what is drawn and in which order, with no props. */
function shapeOf(node: unknown, parts: string[] = []): string {
  if (Array.isArray(node)) {
    for (const child of node) shapeOf(child, parts);
    return parts.join("|");
  }
  if (!isNode(node)) return parts.join("|");
  parts.push(node.kind);
  if (node.kind === "text") parts.push(String(node.args[0]));
  for (const arg of node.args) shapeOf(arg, parts);
  return parts.join("|");
}

const PANEL_PROPS = {
  sessionId: "ses_1",
  directory: "/workspace",
  active: true,
  placement: "side",
  width: 520,
  height: 720,
};

/* The panel's loading state ------------------------------------------------- */

describe("the panel while the first read is in flight", () => {
  it("announces the read once, through the loader that already says so", () => {
    const harness = createHarness();
    // Nothing has settled: this is the frame the host draws while it waits.
    const loading = renderPanel(harness.surface, harness.view, PANEL_PROPS);

    expect(nodesOf(loading, "loader")).toHaveLength(1);
    // The status line adds no second copy of the sentence the loader carries.
    expect(textsOf(loading).filter((text) => text.includes("Reading quota"))).toEqual([]);
  });
});

/* The panel's memo ---------------------------------------------------------- */

describe("the panel's memo version", () => {
  it("changes when a row's detail opens, so the subtree draws it", async () => {
    const harness = createHarness();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);

    const versionBefore = harness.view.versionOf("panel-quota");
    const buildsBefore = harness.view.buildCount("panel-quota");
    expect(hostUi.lastVirtualList()?.rowVersions).toContain(`${OPEN_ROW}|false`);

    harness.surface.toggleDetail(OPEN_ROW);
    renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // The version moved, and with it the subtree the host had kept.
    expect(harness.view.versionOf("panel-quota")).not.toBe(versionBefore);
    expect(harness.view.buildCount("panel-quota")).toBe(buildsBefore + 1);
    // The rebuilt list is the one that carries the open state the detail draws.
    expect(hostUi.lastVirtualList()?.rowVersions).toContain(`${OPEN_ROW}|true`);
  });

  it("draws a write's failure once it lands, and asks for the redraw that shows it", async () => {
    // A settings write the server refuses: the one path a failed write takes.
    const harness = createHarness({}, {}, { failing: ["saveSettings"] });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    expect(textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS))).not.toContain(
      FAILED_WRITE,
    );

    harness.forgetRedraws();
    harness.surface.patch({ percentDisplayMode: "used" });
    // The write marks itself in flight before it starts, and says so to the window
    // and to the frame: the status is drawn, not only tracked.
    expect(harness.surface.state.write).toEqual({ status: "saving" });
    expect(harness.redraws()).toBe(1);
    expect(textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS))).toContain("Saving…");

    await harness.settleReads();
    // No read reports a write's outcome, so this redraw is the only thing that
    // makes the sentence below reach a frame.
    expect(harness.redraws()).toBe(2);
    expect(harness.surface.state.write).toEqual({ status: "failed", message: FAILED_WRITE });

    const drawn = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(drawn)).toContain(FAILED_WRITE);
  });

  it("replaces a drawn failure with the message of the write that failed after it", async () => {
    const harness = createHarness({}, {}, { failing: ["saveSettings"] });
    // The first frame asks for the settings answer; the press comes before it.
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    harness.surface.patch({ percentDisplayMode: "used" });
    expect(harness.surface.state.write).toEqual({
      status: "failed",
      message: "Settings are not loaded yet.",
    });

    await harness.settleReads();
    const first = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(textsOf(first)).toContain("Settings are not loaded yet.");
    const versionBefore = harness.view.versionOf("panel-quota");

    // The same status, a different reason: the version has to carry the words.
    harness.surface.patch({ percentDisplayMode: "used" });
    await harness.settleReads();
    const second = renderPanel(harness.surface, harness.view, PANEL_PROPS);

    expect(harness.view.versionOf("panel-quota")).not.toBe(versionBefore);
    expect(textsOf(second)).toContain(FAILED_WRITE);
    expect(textsOf(second)).not.toContain("Settings are not loaded yet.");
  });
});

describe("the panel's memo version and what it covers", () => {
  it("leaves the Quota body alone when only session activity moved", () => {
    const harness = createHarness();
    harness.surface.selectTab("quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    const quota = harness.view.versionOf("panel-quota");
    expect(quota).toBeTruthy();

    // `sessions.changed` bumps `analytics` and `drilldown`: the tab's own
    // answers — quota, usage and the settings the cards' visibility comes from
    // — have not moved, and nothing the Quota body draws has changed.
    harness.tokens.invalidate({ topic: "sessions.changed", at: 1 });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.view.versionOf("panel-quota")).toBe(quota);

    // The Analytics body follows the same event, so the version is not simply
    // blind to it: it covers what each tab draws, and nothing more.
    harness.surface.selectTab("analytics");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    const analytics = harness.view.versionOf("panel-analytics");
    harness.tokens.invalidate({ topic: "sessions.changed", at: 2 });
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.view.versionOf("panel-analytics")).not.toBe(analytics);
  });

  it("covers a session answer only while the drilldown shows it", () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    harness.surface.selectTab("quota");
    harness.surface.openProject("proj_1");
    harness.surface.openSession("ses_root");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // The drilldown stands on a session, and the Quota tab draws none of it, so
    // its answer is not in the version this body rebuilds on.
    const quota = panelVersion(harness.surface, false);
    expect(quota).not.toContain(harness.surface.reads.session("ses_root").version());
    expect(quota).not.toContain(harness.surface.reads.project("proj_1").version());
    expect(quota).not.toContain(harness.surface.reads.usageActivity.version());
    expect(quota).not.toContain(harness.surface.reads.groups("provider").version());

    // On the tab that draws it, the session's own answer is in it.
    harness.surface.selectTab("analytics");
    const analytics = panelVersion(harness.surface, false);
    expect(analytics).toContain(harness.surface.reads.session("ses_root").version());
    expect(analytics).toContain(harness.surface.reads.usageActivity.version());
  });
});

/* The Quota tab's read states ------------------------------------------------ */

/**
 * The panel's Quota tab, once a refresh that did not land has settled.
 *
 * The first frame asks for the read and the settle draws the answer it got; the
 * retry is the one the tab's own button fires, which restarts the read, and this
 * time the server refuses it. The answer is kept and the failure is set — the
 * state `state.ts` reaches whenever a re-read fails
 * (`src/psychoscript/ui/state.ts:112-120`) — so this last frame is the one a
 * reader of a failed refresh sees.
 */
async function renderQuotaAfterFailedRefresh(harness: ReturnType<typeof createHarness>) {
  harness.surface.selectTab("quota");
  renderPanel(harness.surface, harness.view, PANEL_PROPS);
  await harness.settleReads();
  harness.surface.retry();
  renderPanel(harness.surface, harness.view, PANEL_PROPS);
  await harness.settleReads();
  return renderPanel(harness.surface, harness.view, PANEL_PROPS);
}

/** The `Stale` pills a tree draws: the card head's mark, one per listed card. */
function stalePillsOf(tree: unknown): FakeNode[] {
  return nodesOf(tree, "pill").filter(
    (pill) => (pill.args[0] as { text?: string }).text === "Stale",
  );
}

/** An answer that landed and reports no provider account at all. */
function noCardQuota(enabledProviders: string[] | "auto" = "auto"): Partial<QuotaSnapshot> {
  return {
    providers: {
      cards: [],
      enabledProviders,
      polledAtMs: QUOTA.providers.polledAtMs,
    },
  };
}

/**
 * v1.4.0's `describeNoProviders`, branch for branch
 * (`74e8fcfd:src/ui/view-model.ts:271-279`), and the one sentence it drew when
 * the cards existed but every eye toggle was off
 * (`74e8fcfd:src/ui/views/home.tsx:81-86`).
 */
const NO_ACCOUNTS_AUTO =
  "No provider accounts are available for this workspace. Check the quota plugin configuration.";
const NO_PROVIDERS_ENABLED =
  "No providers are enabled. Turn at least one on under Settings → Advanced, or set providers to automatic.";
const NO_ACCOUNTS_REPORTED = "The enabled providers reported no accounts for this workspace.";
const EVERY_CARD_HIDDEN =
  "Every provider card is hidden. Use the eye toggles in Settings to bring one back.";

describe("the Quota tab's read states", () => {
  it("marks the kept answer stale when its refresh refused, as v1.4.0 did", async () => {
    const harness = createHarness({}, {}, { failingAfterFirstAnswer: ["quota"] });
    const tree = await renderQuotaAfterFailedRefresh(harness);

    // `home.tsx:98` drew `stale={props.stale || card.stale === true}`, and
    // `props.stale` was the failure's own presence (`view-model.ts:189`): a
    // refresh that did not land marked every card, not only an answer the
    // server had already flagged.
    expect(stalePillsOf(tree)).toHaveLength(QUOTA_CARDS.length);
    // The answer is kept, not replaced: the figures it carries still draw.
    expect(textsOf(tree)).toContain("Monthly");
    // v1.4.0 restated nothing above the list (`home.tsx:69-114`): the mark is
    // the card's own, and the topbar's separate one is not this tab.
    expect(textsOf(tree)).not.toContain("The server refused the request.");
  });

  it("says the quota data is unavailable, with its retry, when no card is left", async () => {
    const harness = createHarness(
      {},
      {},
      { failingAfterFirstAnswer: ["quota"], quota: noCardQuota() },
    );
    const tree = await renderQuotaAfterFailedRefresh(harness);

    // `home.tsx:73-79`: no card and a stale answer was `Quota data is
    // unavailable.` with the read's own retry, not the empty copy below it.
    expect(textsOf(tree)).toContain("Quota data is unavailable.");
    expect(textsOf(tree)).not.toContain(NO_ACCOUNTS_AUTO);

    // The retry is the read: pressing it asks the server once more.
    harness.forgetRequests();
    const retry = nodesOf(tree, "button").find(
      (node) => (node.args[0] as { text?: string }).text === "Retry",
    );
    expect(retry).toBeDefined();
    (retry?.args[0] as { onPress: () => void }).onPress();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    expect(harness.countOf("quota")).toBe(1);
  });

  it("words an empty answer as v1.4.0 did, one branch at a time", async () => {
    // The plugin picked its providers itself and found none, the settings file
    // enables none, and the providers it enables reported no account: three
    // empty answers, three different sentences
    // (`74e8fcfd:src/ui/view-model.ts:271-279`).
    const branches: readonly (readonly [string[] | "auto", string])[] = [
      ["auto", NO_ACCOUNTS_AUTO],
      [[], NO_PROVIDERS_ENABLED],
      [["anthropic"], NO_ACCOUNTS_REPORTED],
    ];
    for (const [enabledProviders, message] of branches) {
      const harness = createHarness({}, {}, { quota: noCardQuota(enabledProviders) });
      harness.surface.selectTab("quota");
      renderPanel(harness.surface, harness.view, PANEL_PROPS);
      await harness.settleReads();
      const tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);

      // An answer that landed and lists no card is empty, not unavailable, and
      // it has nothing to retry.
      expect(textsOf(tree)).toContain(message);
      expect(textsOf(tree)).not.toContain("Quota data is unavailable.");
      expect(
        nodesOf(tree, "button").filter(
          (node) => (node.args[0] as { text?: string }).text === "Retry",
        ),
      ).toEqual([]);
    }
  });

  it("says every card is hidden when the eye toggles hid them all", async () => {
    const harness = createHarness(
      {},
      // Both cards this answer carries are hidden, so the tab has nothing to
      // list although the answer is neither empty nor stale.
      { visibility: { hiddenCards: ["github-copilot", "openai"], hiddenRows: [] } },
    );
    harness.surface.selectTab("quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    const tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // `home.tsx:81-84` told the reader where the toggles are instead of claiming
    // no provider reports anything.
    expect(textsOf(tree)).toContain(EVERY_CARD_HIDDEN);
    expect(textsOf(tree)).not.toContain(NO_ACCOUNTS_AUTO);
    expect(textsOf(tree)).not.toContain("Quota data is unavailable.");
    // The answer's own footer still dates the poll it came from.
    expect(
      textsOf(tree).filter((text) => text.includes("automatic provider selection")),
    ).toHaveLength(1);
  });

  it("announces the read it is waiting for, before any answer lands", () => {
    const harness = createHarness();
    harness.surface.selectTab("quota");
    const tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);

    const loaders = nodesOf(tree, "loader");
    expect(loaders).toHaveLength(1);
    expect((loaders[0].args[0] as { label?: string }).label).toBe("Reading providers…");
    // Neither the body for data nor the body for a failure: this read has neither.
    expect(textsOf(tree)).not.toContain(NO_ACCOUNTS_AUTO);
    expect(textsOf(tree)).not.toContain("Quota data is unavailable.");
  });
});

/* The dates the panel and the strip draw ------------------------------------ */

/**
 * One offset table for the fixtures: the host zone runs an hour ahead of UTC for
 * the whole of their span, which is enough for a string to say which side of the
 * seam it came from.
 */
const AHEAD_ONE_HOUR = [{ fromMs: 0, offsetSeconds: 3600 }];

/** `1_700_000_000_000` is 2023-11-14T22:13:20Z. */
const POLLED_AT_MS = 1_700_000_000_000;

/** `usage` with a bucket, a window and the offset table the dates are read in. */
function usageWithTable(): HomeSnapshot["usage"] {
  return {
    ...HOME.usage,
    bucketUnit: "day",
    buckets: [{ startMs: POLLED_AT_MS, endMs: POLLED_AT_MS + 86_400_000, tokens: tokens(0, 0) }],
    utcOffsets: AHEAD_ONE_HOUR,
  };
}

describe("the dates the panel draws", () => {
  it("closes the quota tab with v1.4.0's polled footer, in the payload's zone", async () => {
    // The tab is the quota answer: its poll time and its zone, not the usage
    // table's. `QuotaRoute` read `client.quota()` and `QuotaView` formatted
    // `snapshot.providers.polledAtMs` in `snapshot.timeZone`
    // (`74e8fcfd:src/ui/routes.tsx:355-440`, `src/ui/views/home.tsx:105-111`).
    const harness = createHarness(
      { usage: usageWithTable() },
      {},
      {
        quota: { utcOffsets: AHEAD_ONE_HOUR },
      },
    );
    harness.surface.selectTab("quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    const texts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));

    // `home.tsx:105-111`: `Polled {formatTimestampMinutes(polledAtMs, timeZone)} · …`.
    // 22:13:20Z reads 23:13 at the payload's +01:00.
    expect(texts).toContain("Polled 14/11/2023, 23:13 · automatic provider selection");
  });

  it("names the providers the read covered, pluralized like v1.4.0", async () => {
    const harness = createHarness(
      {},
      {},
      {
        quota: {
          providers: {
            cards: QUOTA_CARDS,
            enabledProviders: ["openai", "github-copilot"],
            polledAtMs: POLLED_AT_MS,
          },
          utcOffsets: AHEAD_ONE_HOUR,
        },
      },
    );
    harness.surface.selectTab("quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    const texts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));

    expect(texts).toContain("Polled 14/11/2023, 23:13 · 2 enabled providers");
  });

  it("labels a usage bucket as v1.4.0's chart did, in the payload's zone", async () => {
    const harness = createHarness({ usage: usageWithTable() });
    harness.surface.selectTab("usage");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    const texts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));

    // A daily bucket is its start's local date: 22:13:20Z is 23:13 at +01:00,
    // which is still 14 November.
    expect(texts).toContain("14 Nov");
    expect(texts).toContain("Buckets by day");
  });

  it("draws a banked reset's expiry in the row's detail, as v1.4.0's tooltip did", async () => {
    const harness = createHarness(
      {},
      {},
      {
        quota: {
          utcOffsets: AHEAD_ONE_HOUR,
          providers: {
            enabledProviders: "auto",
            polledAtMs: POLLED_AT_MS,
            cards: [
              {
                cardId: "openai",
                providerId: "openai",
                providerLabel: "OpenAI",
                labelSource: "provider",
                rows: [
                  {
                    rowId: "openai:resets",
                    label: "Resets",
                    kind: "value",
                    resultType: "status",
                    value: "1 available",
                    bankedResets: {
                      availableCount: 1,
                      credits: [
                        { expiresAtIso: new Date(POLLED_AT_MS + 86_400_000).toISOString() },
                      ],
                    },
                  },
                ],
                errors: [],
              },
            ],
          },
        },
      },
    );
    harness.surface.selectTab("quota");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();

    // Press the row to open its detail, as the panel's own rows work.
    const opened = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    press(opened, "Resets");
    const texts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));

    // 2023-11-15T22:13:20Z at +01:00, in v1.4.0's `Expires <timestamp>` form
    // (`quota-card.tsx:103-108`).
    expect(texts).toContain("Expires");
    expect(texts).toContain("15/11/2023, 23:13:20");
  });

  it("falls back to the window's own offset and says so once, not per frame", async () => {
    // No `utcOffsets`: a server older than the field. The window runs two hours
    // ahead, which is a date label neither UTC nor the payload's own zone gives.
    const harness = createHarness(
      { usage: { ...usageWithTable(), utcOffsets: undefined } },
      {},
      { windowOffset: 7200 },
    );
    harness.surface.selectTab("usage");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    // Three frames: one report, because a server that never sends a table is one fact.
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    const texts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));

    // 22:13:20Z two hours ahead is 00:13 on 15 November.
    expect(texts).toContain("15 Nov");
    expect(harness.warnings()).toHaveLength(1);
    expect(harness.warnings()[0]).toContain("no zone offsets");
  });

  it("dates the strip's phase change in the quota answer's own zone", async () => {
    // The strip's chip prints a transition, and it carries no clock of its own.
    const harness = createHarness({}, {}, { quota: { utcOffsets: AHEAD_ONE_HOUR } });
    renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_1" });
    await harness.settleReads();
    const texts = textsOf(
      renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_1" }),
    );

    // `nextChangeAtMs` is 2023-11-14T23:13:20Z; an hour ahead of it is 00:13.
    expect(texts).toContain("gpt-5 changes at 00:13");
  });
});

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
    AddMenuItem: () => handle("menu-item"),
  };
  return { ctx, pills, refreshes, disposals };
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
      icon: "archive",
      title: "TTL — · Cache · Loading…",
    });
    await harness.settleReads();
    expect(host.pills[0].show(pillProps())).toEqual({
      label: "TTL — · Cache unknown",
      icon: "archive",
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
      icon: "archive",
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
    harness.surface.reads.session("ses_root").ensure();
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
    const harness = createHarness(
      {},
      {},
      {
        quota: {
          providers: { cards: [], enabledProviders: "auto", polledAtMs: POLLED_AT_MS },
        },
      },
    );
    expectEveryEntryRevealed(await render(harness));
  });

  it("names the panel's own visibility rows apart from the settings entries", async () => {
    const harness = createHarness();
    harness.surface.selectTab("settings");
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    await harness.settleReads();
    renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // The ids the panel's Visibility tab carries, before the page draws any.
    const panelIds = hostUi.recordedSettingsRowIds();
    expect(panelIds.length).toBeGreaterThan(0);

    renderSettingsPage(harness.surface, harness.view);
    await harness.settleReads();
    renderSettingsPage(harness.surface, harness.view);

    // One id belongs to one surface: a search result scrolls to the page's row
    // and not to whichever of the two mounted first.
    const entryIds = new Set(settingsEntries.map((entry) => entry.id));
    expect(panelIds.filter((id) => entryIds.has(id))).toEqual([]);
  });

  it("says why the provider list is empty, failed and empty being different facts", async () => {
    /** Every `ui.settingsRow` description in a tree: what a row tells a reader. */
    const rowDescriptions = (tree: unknown): string[] =>
      nodesOf(tree, "settingsRow").map(
        (row) => (row.args[0] as { description?: string }).description ?? "",
      );

    const failed = createHarness({}, {}, { failing: ["quota"] });
    renderSettingsPage(failed.surface, failed.view);
    await failed.settleReads();
    // The quota read never answered: the list cannot know which cards exist.
    expect(rowDescriptions(renderSettingsPage(failed.surface, failed.view))).toContain(
      "The quota read failed, so no provider card can be listed.",
    );

    const empty = createHarness(
      {},
      {},
      {
        quota: {
          providers: { cards: [], enabledProviders: "auto", polledAtMs: POLLED_AT_MS },
        },
      },
    );
    renderSettingsPage(empty.surface, empty.view);
    await empty.settleReads();
    const descriptions = rowDescriptions(renderSettingsPage(empty.surface, empty.view));
    // A provider list that really is empty says so, and does not blame the read.
    expect(descriptions).toContain("No provider card to show or hide yet.");
    expect(descriptions).not.toContain("The quota read failed, so no provider card can be listed.");
  });
});

/* Analytics, Models and the drilldown -------------------------------------- */

/**
 * Renders until the frame asks for nothing new.
 *
 * A level can ask for its answer, then the answer's own second read once it
 * lands: the host redraws on that settle, so a test that renders once more than
 * the reads it started would draw a level's first pass forever. Nothing here
 * waits on time; a settle is an awaited promise and a frame is a call.
 */
async function renderPanelSettled(harness: ReturnType<typeof createHarness>) {
  const key = () => `panel-${harness.surface.state.tab}`;
  let tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
  for (let pass = 0; pass < 6; pass += 1) {
    const before = harness.view.versionOf(key());
    await harness.settleReads();
    tree = renderPanel(harness.surface, harness.view, PANEL_PROPS);
    // A frame whose version did not move is the one the host would keep: every
    // read it asked for has answered, and it asked for nothing new.
    if (harness.view.versionOf(key()) === before) return tree;
  }
  throw new Error("the panel kept asking for reads");
}

describe("the Analytics and Models tabs", () => {
  it("draws the grouped answer, and the tab switch changes the tree", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    const quotaTab = await renderPanelSettled(harness);
    expect(textsOf(quotaTab)).toContain("Monthly");

    harness.surface.selectTab("analytics");
    const analytics = await renderPanelSettled(harness);
    expect(shapeOf(analytics)).not.toBe(shapeOf(quotaTab));

    // The grouped answer the analytics topic owns, asked for the state's dimension.
    expect(harness.requests()).toContain('groups:{"range":"7d","dimension":"provider"}');
    const texts = textsOf(analytics);
    expect(texts).toContain("Grouped by provider");
    expect(texts).toContain("Processed tokens");
    // The projects the drilldown starts from come from the same home answer.
    expect(texts).toContain("Projects");
    expect(texts).toContain("Quota GUI");
    // A child is drawn only once its parent row is open.
    expect(texts).not.toContain("gpt-5");

    harness.surface.selectTab("models");
    const models = await renderPanelSettled(harness);
    expect(shapeOf(models)).not.toBe(shapeOf(analytics));
    expect(harness.requests()).toContain('groups:{"range":"7d","dimension":"model"}');
    expect(textsOf(models)).toContain("Ranked by cost");
  });

  it("orders the ranking by the state's own sort", async () => {
    const harness = createHarness();
    harness.surface.selectTab("models");
    const cost = await renderPanelSettled(harness);
    const byCost = textsOf(cost);
    // claude-sonnet costs $4 against gpt-5's $0.40, so cost ranks it first.
    expect(byCost.indexOf("claude-sonnet")).toBeLessThan(byCost.indexOf("gpt-5"));

    harness.surface.setSort("tokens");
    const tokens = await renderPanelSettled(harness);
    const byTokens = textsOf(tokens);
    // The same answer, the other figure: 2000 tokens against 1000.
    expect(byTokens.indexOf("gpt-5")).toBeLessThan(byTokens.indexOf("claude-sonnet"));
  });

  it("draws a grouped row's children only while it is open, and the version says so", async () => {
    const harness = createHarness();
    harness.surface.selectTab("analytics");
    const closed = await renderPanelSettled(harness);
    const closedVersion = harness.view.versionOf("panel-analytics");
    const closedBuilds = harness.view.buildCount("panel-analytics");
    expect(textsOf(closed)).not.toContain("gpt-5");

    press(closed, "Show 1 row");
    const opened = renderPanel(harness.surface, harness.view, PANEL_PROPS);

    // The row's open state is not part of any read, so only the version can
    // make the host draw the children the press revealed.
    expect(harness.view.versionOf("panel-analytics")).not.toBe(closedVersion);
    expect(harness.view.buildCount("panel-analytics")).toBe(closedBuilds + 1);
    expect(textsOf(opened)).toContain("gpt-5");
    // The list tells the host which row changed, so the others keep their nodes.
    expect(
      hostUi.lastVirtualList()?.rowVersions?.some((version) => String(version).endsWith("|true")),
    ).toBe(true);
  });
});

describe("the project › session › activity drilldown", () => {
  it("walks the levels, reads what each one draws, and the back path restores it", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    harness.surface.selectTab("analytics");
    const overview = await renderPanelSettled(harness);
    expect(harness.surface.state.drilldown.level).toBe("projects");

    press(overview, "Open this project");
    expect(harness.surface.state.drilldown).toEqual({ level: "project", projectId: "proj_1" });
    const project = await renderPanelSettled(harness);
    expect(harness.requests()).toContain('project:{"projectId":"proj_1","range":"7d"}');
    const projectTexts = textsOf(project);
    expect(projectTexts).toContain("Quota GUI");
    expect(projectTexts).toContain("Root session");
    expect(projectTexts).not.toContain("Usage activity");

    press(project, "Open this session");
    expect(harness.surface.state.drilldown).toEqual({
      level: "session",
      projectId: "proj_1",
      sessionId: "ses_root",
    });
    const session = await renderPanelSettled(harness);
    expect(harness.requests()).toContain('session:{"sessionId":"ses_root"}');
    expect(harness.requests()).toContain('usageActivity:{"range":"7d"}');
    const sessionTexts = textsOf(session);
    expect(sessionTexts).toContain("Usage activity");
    expect(sessionTexts).toContain("Root session");
    // The recorded activity is the account's, named as such.
    expect(sessionTexts).toContain("Recorded for this card, over the range.");

    harness.surface.drilldownBack();
    expect(harness.surface.state.drilldown).toEqual({ level: "project", projectId: "proj_1" });
    const backTexts = textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS));
    expect(backTexts).toContain("Root session");
    expect(backTexts).not.toContain("Usage activity");
    // The cached project answer is the one drawn, so going back re-reads nothing.
    expect(harness.countOf("project")).toBe(1);

    harness.surface.drilldownBack();
    expect(harness.surface.state.drilldown).toEqual({ level: "projects" });
    expect(textsOf(renderPanel(harness.surface, harness.view, PANEL_PROPS))).toContain("Projects");
  });

  it("re-reads each level's answer when the range changes", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    harness.surface.selectTab("analytics");
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.surface.setRange("30d");
    await renderPanelSettled(harness);
    expect(harness.requests()).toContain('groups:{"range":"30d","dimension":"provider"}');

    harness.surface.openProject("proj_1");
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.surface.setRange("7d");
    await renderPanelSettled(harness);
    expect(harness.requests()).toContain('project:{"projectId":"proj_1","range":"7d"}');

    harness.surface.openSession("ses_root");
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.surface.setRange("24h");
    await renderPanelSettled(harness);
    expect(harness.requests()).toContain('usageActivity:{"range":"24h"}');
  });
});

describe("the new reads' topics", () => {
  it("refreshes a grouped, project or activity answer only on activity", async () => {
    const harness = createHarness({ projects: [PROJECT_ACTIVITY] });
    harness.surface.selectTab("analytics");
    await renderPanelSettled(harness);
    expect(harness.countOf("groups")).toBe(1);

    // A settings write and a quota change are not activity: no grouped answer.
    harness.tokens.invalidate({ topic: "settings.changed", at: 1 });
    harness.forgetRequests();
    await renderPanelSettled(harness);
    expect(harness.countOf("groups")).toBe(0);

    harness.tokens.invalidate({ topic: "quota.changed", at: 2 });
    harness.forgetRequests();
    await renderPanelSettled(harness);
    expect(harness.countOf("groups")).toBe(0);

    // Session activity invalidates it.
    harness.tokens.invalidate({ topic: "sessions.changed", at: 3 });
    harness.forgetRequests();
    await renderPanelSettled(harness);
    expect(harness.countOf("groups")).toBe(1);

    // The project level's answer follows the same rule on its own read.
    harness.surface.openProject("proj_1");
    await renderPanelSettled(harness);
    harness.forgetRequests();
    await renderPanelSettled(harness);
    expect(harness.countOf("project")).toBe(0);
    harness.tokens.invalidate({ topic: "sessions.changed", at: 4 });
    await renderPanelSettled(harness);
    expect(harness.countOf("project")).toBe(1);

    // And so does the recorded activity the session level ends with.
    harness.surface.openSession("ses_root");
    await renderPanelSettled(harness);
    harness.forgetRequests();
    harness.tokens.invalidate({ topic: "settings.changed", at: 5 });
    await renderPanelSettled(harness);
    expect(harness.countOf("usageActivity")).toBe(0);
    harness.tokens.invalidate({ topic: "sessions.changed", at: 6 });
    await renderPanelSettled(harness);
    expect(harness.countOf("usageActivity")).toBe(1);
  });
});

/* The session header's peak strip ------------------------------------------ */

describe("the session header's peak/off-peak strip", () => {
  it("draws each discovered provider's phase and the payload's own transitions", async () => {
    const harness = createHarness();
    renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_1" });
    await harness.settleReads();
    const tree = renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_1" });
    const texts = textsOf(tree);

    expect(texts).toContain("Peak");
    expect(texts).toContain("Off-peak");
    // The tooltip carries the model and the clock time the payload names for its
    // change: 2023-11-14T23:13:20Z at the window's own offset, which is the one
    // these fixtures format with because they carry no offset table.
    expect(texts).toContain("gpt-5");
    expect(texts).toContain("gpt-5 changes at 23:13");
    // It is the same quota answer the marks come from: no request of its own.
    expect(harness.countOf("quota")).toBe(1);
    expect(harness.countOf("usageActivity")).toBe(0);
  });

  it("honours the visibility override the settings file carries", async () => {
    const harness = createHarness(
      {},
      { values: { "dashboard.temporalProviderOverrides": { openai: false } } },
    );
    renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_1" });
    await harness.settleReads();
    const texts = textsOf(
      renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_1" }),
    );

    // OpenAI is overridden off; the provider that is still discovered keeps its chip.
    expect(texts).not.toContain("Peak");
    expect(texts).toContain("Off-peak");
  });

  it("opens the failed mark's own session, not the routed one", async () => {
    // A strip drawn on a tab that is not the routed one: the mark stands for the
    // session this header was given, so its press has to carry that session.
    const harness = createHarness({}, {}, { failing: ["quota"], routed: "ses_routed" });
    renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_other" });
    await harness.settleReads();
    const tree = renderSessionHeader(harness.surface, harness.view, { sessionId: "ses_other" });
    expect(textsOf(tree)).toContain("Quota unavailable");

    press(tree, "Quota unavailable");
    expect(harness.panels()).toEqual([{ panelId: "dashboard", sessionId: "ses_other" }]);
  });
});
